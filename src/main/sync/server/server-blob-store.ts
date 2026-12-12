import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, renameSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncBlobChunk, SyncBlobPersistedAck, SyncBlobStatus } from '../../../shared/sync-protocol'
import { SYNC_PROTOCOL_VERSION } from '../../../shared/sync-protocol'
import { sha256Hex } from '../sync-operation-canonicalizer'
import { type BlobIntegrity, prefixDigest, type BlobAccess, type BlobRange } from './server-blob-integrity'
import { SyncServerError } from './server-error'

interface Manifest { expected_bytes: number; received_bytes: number; complete: number; updated_at: number }

/** 目录项在 Linux 上单独落盘。Windows 开发机只验证文件同步与重启，不承诺断电语义。 */
function syncDirectory(path: string): void {
  if (process.platform === 'win32') return
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** 不允许单块越过声明长度，重启上传也不得改变同一哈希的总长度。 */
function validateChunk(chunk: SyncBlobChunk): void {
  if (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0 || !Number.isSafeInteger(chunk.totalBytes) ||
      chunk.totalBytes < 0 || chunk.bytes.byteLength > chunk.totalBytes - chunk.offset) {
    throw new SyncServerError(400, 'BLOB_SIZE', 'Invalid Blob size or offset')
  }
  if (chunk.restart && chunk.offset !== 0) throw new SyncServerError(400, 'BLOB_OFFSET', 'Blob restart must begin at 0')
}

interface BlobLocation {
  readonly key: string
  readonly directory: string
  readonly path: string
  readonly manifest?: Manifest
}

/** 文件同步后再登记前缀。验签失效或整件摘要不符时，恢复上一个承诺边界。 */
async function append(path: string, chunk: SyncBlobChunk, access?: BlobAccess): Promise<number> {
  // Windows 的追加句柄不允许 ftruncate；续传必须按已承诺偏移定位写，并可原地回滚。
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT)
  try {
    const end = chunk.offset + chunk.bytes.byteLength
    if (writeSync(fd, chunk.bytes, 0, chunk.bytes.byteLength, chunk.offset) !== chunk.bytes.byteLength) {
      throw new SyncServerError(500, 'BLOB_WRITE', 'Incomplete Blob write')
    }
    if (chunk.isFinal && (end !== chunk.totalBytes || await prefixDigest({ path, size: end }, access) !== chunk.hash)) {
      throw new SyncServerError(400, 'BLOB_HASH', 'Blob content hash mismatch')
    }
    access?.authorize()
    fsyncSync(fd)
    return end
  } catch (error) {
    // 未提交的尾部不能变为下一次续传的起点。
    try {
      ftruncateSync(fd, chunk.offset)
      fsyncSync(fd)
    } catch (rollbackError) {
      // 无法恢复前缀是服务故障，不可把它降为客户端摘要不匹配。
      throw new AggregateError([error, rollbackError], 'Failed to restore Blob prefix')
    }
    throw error
  } finally { closeSync(fd) }
}

/** SQLite 拥有已承诺前缀。仅可变暂存文件按空间和摘要串行，正式文件可并发读取。 */
export class ServerBlobStore {
  private readonly pending = new Map<string, Promise<void>>()

  constructor(private readonly database: DatabaseSync, private readonly blobDirectory: string,
    private readonly replica: { id: string; integrity: BlobIntegrity }) {}

  /** 队列信号只代表所有权已释放，读写错误直接传回各自调用方。 */
  private async access<T>(space: string, hash: string, action: (location: BlobLocation) => Promise<T>): Promise<T> {
    if (!space.trim() || !/^[a-f0-9]{64}$/.test(hash)) throw new SyncServerError(400, 'BLOB_MISSING', 'Invalid Blob scope or hash')
    const namespace = sha256Hex(space)
    const key = namespace + ':' + hash
    const directory = join(this.blobDirectory, namespace)
    const path = join(directory, hash)
    const previous = this.pending.get(key)
    let release!: () => void
    const turn = new Promise<void>(resolve => { release = resolve })
    this.pending.set(key, turn)
    if (previous) await previous
    try {
      const manifest = this.database.prepare('SELECT * FROM sync_server_blob_manifest WHERE hash=?').get(key) as unknown as Manifest | undefined
      const result = action({ key, directory, path, manifest })
      // 已发布版本不会再写入，可立刻交出队列位置，与其他请求共享校验。
      if (manifest?.complete) return result
      return await result
    } finally {
      if (this.pending.get(key) === turn) this.pending.delete(key)
      release()
    }
  }

  /** 临时文件与正式文件始终在同卷。等待其他请求后、正式发布前都需持有原授权。 */
  async putBlob(space: string, chunk: SyncBlobChunk, access?: BlobAccess): Promise<SyncBlobPersistedAck | null> {
    validateChunk(chunk)
    return this.access(space, chunk.hash, async location => {
      access?.authorize()
      const { directory, key, path, manifest } = location
      if (manifest && manifest.expected_bytes !== chunk.totalBytes) throw new SyncServerError(409, 'BLOB_SIZE', 'Blob size changed')
      if (manifest?.complete) return this.retry({ space, path, manifest, access }, chunk)
      if (mkdirSync(directory, { recursive: true })) syncDirectory(this.blobDirectory)
      this.preparePrefix(location, chunk)
      const end = await append(path + '.part', chunk, access)
      if (chunk.isFinal) renameSync(path + '.part', path)
      syncDirectory(directory)
      const persistedAt = Date.now()
      this.database.prepare(`INSERT INTO sync_server_blob_manifest(hash,expected_bytes,received_bytes,complete,updated_at)
        VALUES(?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET received_bytes=excluded.received_bytes,
        complete=excluded.complete,updated_at=excluded.updated_at`).run(key, chunk.totalBytes, end, Number(chunk.isFinal), persistedAt)
      if (!chunk.isFinal) return null
      return { protocolVersion: SYNC_PROTOCOL_VERSION, syncSpaceId: space, hash: chunk.hash, replicaId: this.replica.id,
        totalBytes: end, persistedAt }
    })
  }

  /** 显式重传或原子整件替换须先撤回旧前缀，再截断暂存文件。 */
  private preparePrefix({ key, path, manifest }: BlobLocation, chunk: SyncBlobChunk): void {
    const restart = chunk.restart || (chunk.offset === 0 && chunk.isFinal && chunk.bytes.byteLength === chunk.totalBytes)
    const prefix = restart ? 0 : manifest?.received_bytes ?? 0
    if (prefix !== chunk.offset) throw new SyncServerError(409, 'BLOB_OFFSET', 'Expected offset ' + prefix)
    if (restart && manifest) this.database.prepare('UPDATE sync_server_blob_manifest SET received_bytes=0 WHERE hash=?').run(key)
    this.resume(path, prefix)
  }

  /** 兼容旧前缀文件，以及上一次 rename 后尚未提交 manifest 的中断点。 */
  private resume(path: string, prefix: number): void {
    const stage = path + '.part'
    if (existsSync(path)) renameSync(path, stage)
    const size = existsSync(stage) ? statSync(stage).size : 0
    if (size < prefix) throw new SyncServerError(409, 'BLOB_SIZE', 'Missing committed prefix')
    if (size === prefix) return
    const fd = openSync(stage, 'r+')
    try { ftruncateSync(fd, prefix); fsyncSync(fd) } finally { closeSync(fd) }
  }

  /** 重试只能确认同一份完整内容，不能仅凭旧 manifest 重发回执。 */
  private async retry(saved: { space: string; path: string; manifest: Manifest; access?: BlobAccess },
    chunk: SyncBlobChunk): Promise<SyncBlobPersistedAck> {
    const complete = chunk.offset === 0 && chunk.bytes.byteLength === chunk.totalBytes &&
      createHash('sha256').update(chunk.bytes).digest('hex') === chunk.hash
    if (!chunk.isFinal || (!complete && chunk.offset !== chunk.totalBytes)) {
      throw new SyncServerError(409, 'BLOB_OFFSET', 'Blob is already durable')
    }
    const file = this.readFile(saved.path, saved.manifest)
    await this.replica.integrity.confirm(file, chunk.hash, saved.access)
    return { protocolVersion: SYNC_PROTOCOL_VERSION, syncSpaceId: saved.space, hash: chunk.hash,
      replicaId: this.replica.id, totalBytes: chunk.totalBytes, persistedAt: saved.manifest.updated_at }
  }

  /** 重启后先清掉未提交的尾部；完整副本绝不从暂存区读取。 */
  private readFile(path: string, manifest: Manifest) {
    const size = manifest.received_bytes
    if (manifest.complete) {
      if (size !== manifest.expected_bytes) throw new SyncServerError(409, 'BLOB_SIZE', 'Invalid durable length')
      return { path, size }
    }
    this.resume(path, size)
    return { path: path + '.part', size }
  }

  /** 暂存前缀现场计算摘要；完整副本和 Range 共用相同的版本校验。 */
  blobStatus(space: string, hash: string, access?: BlobAccess): Promise<SyncBlobStatus | null> {
    return this.access(space, hash, async ({ path, manifest }) => {
      if (!manifest) return null
      const file = this.readFile(path, manifest)
      const complete = manifest.complete === 1
      if (complete) {
        // status 按原 v1 约定报告已承诺长度缺失，不能和 Range 的缺件或等长损坏混淆。
        const stored = statSync(path, { throwIfNoEntry: false })
        if (stored?.size !== file.size) throw new SyncServerError(409, 'BLOB_SIZE', 'Blob durable prefix does not match its manifest')
        await this.replica.integrity.confirm(file, hash, access)
      }
      return {
        hash, totalBytes: manifest.expected_bytes, receivedBytes: file.size, complete,
        receivedPrefixSha256: complete ? hash : await prefixDigest(file, access),
        replicaId: complete ? this.replica.id : null,
        persistedAt: complete ? manifest.updated_at : null
      }
    })
  }

  /** 部分上传只允许读到已持久化的连续前缀。 */
  async getBlob(space: string, hash: string, range: BlobRange): Promise<SyncBlobChunk> {
    const { offset, length } = range
    if (!Number.isSafeInteger(offset) || offset < 0) throw new SyncServerError(400, 'BLOB_MISSING', 'Invalid Blob offset')
    if (length != null && (!Number.isSafeInteger(length) || length < 0)) throw new SyncServerError(400, 'BLOB_SIZE', 'Invalid Blob range')
    return this.access(space, hash, async ({ path, manifest }) => {
      if (!manifest) throw new SyncServerError(404, 'BLOB_MISSING', 'Blob is not available')
      const file = this.readFile(path, manifest)
      const bytes = await this.replica.integrity.read(file, manifest.complete ? hash : null, range)
      return { hash, offset, totalBytes: manifest.expected_bytes, bytes,
        isFinal: manifest.complete === 1 && offset + bytes.byteLength === file.size }
    })
  }
}
