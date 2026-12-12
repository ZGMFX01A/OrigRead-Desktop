import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readSync, renameSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncBlobChunk, SyncBlobPersistedAck, SyncBlobStatus } from '../../../shared/sync-protocol'
import { SYNC_PROTOCOL_VERSION } from '../../../shared/sync-protocol'
import { sha256Hex } from '../sync-operation-canonicalizer'
import { SyncServerError } from './server-error'

interface Manifest { expected_bytes: number; received_bytes: number; complete: number; updated_at: number }

/** 目录项在 Linux 上单独落盘。Windows 开发机只验证文件同步与重启，不承诺断电语义。 */
function syncDirectory(path: string): void {
  if (process.platform === 'win32') return
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** 不允许单块越过声明长度，重启上传也不得改变同一哈希的总长度。 */
function validateChunk(space: string, chunk: SyncBlobChunk): void {
  if (!space.trim() || !/^[a-f0-9]{64}$/.test(chunk.hash)) throw new SyncServerError(400, 'BLOB_MISSING', 'Invalid Blob scope or hash')
  if (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0 || !Number.isSafeInteger(chunk.totalBytes) ||
      chunk.totalBytes < 0 || chunk.bytes.byteLength > chunk.totalBytes - chunk.offset) {
    throw new SyncServerError(400, 'BLOB_SIZE', 'Invalid Blob size or offset')
  }
  if (chunk.restart && chunk.offset !== 0) throw new SyncServerError(400, 'BLOB_OFFSET', 'Blob restart must begin at 0')
}

/** 文件同步后再登记前缀；校验失败保留前一段可恢复内容。 */
function append(path: string, chunk: SyncBlobChunk): number {
  const fd = openSync(path, existsSync(path) ? 'r+' : 'w+')
  try {
    const end = chunk.offset + chunk.bytes.byteLength
    const written = writeSync(fd, chunk.bytes, 0, chunk.bytes.byteLength, chunk.offset)
    if (written !== chunk.bytes.byteLength) throw new SyncServerError(500, 'BLOB_WRITE', 'Incomplete Blob write')
    if (chunk.isFinal && (end !== chunk.totalBytes || sha256FileHex(path) !== chunk.hash)) {
      ftruncateSync(fd, chunk.offset)
      fsyncSync(fd)
      throw new SyncServerError(400, 'BLOB_HASH', 'Blob content hash mismatch')
    }
    fsyncSync(fd)
    return end
  } finally { closeSync(fd) }
}

/** 元数据只在落盘后发布；跨空间不能凭哈希复用回执。 */
export class ServerBlobStore {
  constructor(private readonly database: DatabaseSync, private readonly blobDirectory: string,
    private readonly serverReplicaId: string) {}

  /** 临时文件与正式文件始终在同卷。崩溃留下的未提交尾部以 SQLite 中的前缀为准。 */
  putBlob(syncSpaceId: string, chunk: SyncBlobChunk): SyncBlobPersistedAck | null {
    validateChunk(syncSpaceId, chunk)
    const namespace = sha256Hex(syncSpaceId)
    const key = namespace + ':' + chunk.hash
    const directory = join(this.blobDirectory, namespace)
    const path = join(directory, chunk.hash)
    const manifest = this.database.prepare('SELECT * FROM sync_server_blob_manifest WHERE hash=?').get(key) as unknown as Manifest | undefined
    if (manifest && manifest.expected_bytes !== chunk.totalBytes) throw new SyncServerError(409, 'BLOB_SIZE', 'Blob size changed')
    if (manifest?.complete) return this.retry(syncSpaceId, chunk, manifest)
    if (mkdirSync(directory, { recursive: true })) syncDirectory(this.blobDirectory)
    const restart = chunk.restart || (chunk.offset === 0 && chunk.isFinal && chunk.bytes.byteLength === chunk.totalBytes)
    const prefix = restart ? 0 : manifest?.received_bytes ?? 0
    if (prefix !== chunk.offset) throw new SyncServerError(409, 'BLOB_OFFSET', 'Expected offset ' + prefix)
    if (restart && manifest) this.database.prepare('UPDATE sync_server_blob_manifest SET received_bytes=0 WHERE hash=?').run(key)
    this.resume(path, prefix)
    const end = append(path + '.part', chunk)
    if (chunk.isFinal) renameSync(path + '.part', path)
    syncDirectory(directory)
    const persistedAt = Date.now()
    this.database.prepare(`INSERT INTO sync_server_blob_manifest(hash,expected_bytes,received_bytes,complete,updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET received_bytes=excluded.received_bytes,
      complete=excluded.complete,updated_at=excluded.updated_at`).run(key, chunk.totalBytes, end, Number(chunk.isFinal), persistedAt)
    if (!chunk.isFinal) return null
    return { protocolVersion: SYNC_PROTOCOL_VERSION, syncSpaceId, hash: chunk.hash, replicaId: this.serverReplicaId,
      totalBytes: end, persistedAt }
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
  private retry(space: string, chunk: SyncBlobChunk, manifest: Manifest): SyncBlobPersistedAck {
    const complete = chunk.offset === 0 && chunk.bytes.byteLength === chunk.totalBytes &&
      createHash('sha256').update(chunk.bytes).digest('hex') === chunk.hash
    if (!chunk.isFinal || (!complete && chunk.offset !== chunk.totalBytes)) {
      throw new SyncServerError(409, 'BLOB_OFFSET', 'Blob is already durable')
    }
    this.getBlob(space, chunk.hash, { offset: 0, length: 0 })
    return { protocolVersion: SYNC_PROTOCOL_VERSION, syncSpaceId: space, hash: chunk.hash,
      replicaId: this.serverReplicaId, totalBytes: chunk.totalBytes, persistedAt: manifest.updated_at }
  }

  /** 进程可能在文件同步后、提交元数据前退出。只恢复已确认的前缀，完整副本绝不从暂存区读取。 */
  private readPath(namespace: string, hash: string, manifest: Manifest): string {
    const path = join(this.blobDirectory, namespace, hash)
    if (manifest.complete) return path
    this.resume(path, manifest.received_bytes)
    return path + '.part'
  }

  /** 回执与磁盘内容一致才报告完整副本。 */
  blobStatus(syncSpaceId: string, hash: string): SyncBlobStatus | null {
    if (!/^[a-f0-9]{64}$/.test(hash) || !syncSpaceId.trim()) {
      throw new SyncServerError(400, 'BLOB_MISSING', 'Invalid Blob scope or hash')
    }
    const namespace = sha256Hex(syncSpaceId)
    const blobKey = `${namespace}:${hash}`
    const manifest = this.database.prepare(
      'SELECT expected_bytes,received_bytes,complete,updated_at FROM sync_server_blob_manifest WHERE hash=? LIMIT 1'
    ).get(blobKey) as unknown as Manifest | undefined
    if (!manifest) return null
    const path = this.readPath(namespace, hash, manifest)
    const durableBytes = existsSync(path) ? statSync(path).size : 0
    if (durableBytes !== Number(manifest.received_bytes)) {
      throw new SyncServerError(409, 'BLOB_SIZE', 'Blob durable prefix does not match its manifest')
    }
    const prefixHash = sha256FileHex(path, durableBytes)
    if (manifest.complete === 1 && (durableBytes !== manifest.expected_bytes || prefixHash !== hash)) {
      throw new SyncServerError(409, 'BLOB_HASH', 'Durable blob is missing or corrupt')
    }
    return {
      hash,
      totalBytes: Number(manifest.expected_bytes),
      receivedBytes: durableBytes,
      receivedPrefixSha256: prefixHash,
      complete: manifest.complete === 1,
      replicaId: manifest.complete === 1 ? this.serverReplicaId : null,
      persistedAt: manifest.complete === 1 ? Number(manifest.updated_at) : null
    }
  }

  /** 部分上传只允许读到已持久化的连续前缀。 */
  getBlob(syncSpaceId: string, hash: string, range: { offset: number; length?: number }): SyncBlobChunk {
    const { offset, length } = range
    if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(offset) || offset < 0) throw new SyncServerError(400, 'BLOB_MISSING', 'Invalid Blob hash or offset')
    if (!syncSpaceId.trim() || (length != null && (!Number.isSafeInteger(length) || length < 0))) throw new SyncServerError(400, 'BLOB_SIZE', 'Invalid Blob scope or range')
    const namespace = sha256Hex(syncSpaceId)
    const manifest = this.database.prepare('SELECT * FROM sync_server_blob_manifest WHERE hash=? LIMIT 1').get(`${namespace}:${hash}`) as unknown as Manifest | undefined
    if (!manifest) throw new SyncServerError(404, 'BLOB_MISSING', 'Blob is not available')
    const path = this.readPath(namespace, hash, manifest)
    if (!existsSync(path)) throw new SyncServerError(404, 'BLOB_MISSING', 'Missing Blob file')
    const durableBytes = statSync(path).size
    if (manifest.complete === 1 && (durableBytes !== Number(manifest.expected_bytes) || sha256FileHex(path) !== hash)) {
      throw new SyncServerError(409, 'BLOB_HASH', 'Durable blob is missing or corrupt')
    }
    const totalBytes = Number(manifest.expected_bytes)
    if (offset > durableBytes) throw new SyncServerError(416, 'BLOB_OFFSET', `Blob offset ${offset} is beyond the durable prefix ${durableBytes}`)
    const end = length == null ? durableBytes : Math.min(durableBytes, offset + Math.max(0, length))
    const selected = Buffer.allocUnsafe(Math.max(0, end - offset))
    if (selected.byteLength > 0) {
      const fd = openSync(path, 'r')
      try {
        const read = readSync(fd, selected, 0, selected.byteLength, offset)
        if (read !== selected.byteLength) throw new SyncServerError(500, 'BLOB_READ', 'Blob range read was incomplete')
      } finally {
        closeSync(fd)
      }
    }
    return { hash, offset, totalBytes, bytes: selected, isFinal: manifest.complete === 1 && end >= totalBytes }
  }
}

/** 按固定缓冲验证持久对象或续传前缀，内存不随附件长度增长。 */
export function sha256FileHex(path: string, limit = statSync(path).size): string {
  if (!existsSync(path)) {
    if (limit === 0) return createHash('sha256').digest('hex')
    throw new SyncServerError(500, 'BLOB_READ', 'Blob durable file is missing')
  }
  const total = statSync(path).size
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > total) {
    throw new SyncServerError(500, 'BLOB_HASH', 'Blob hash prefix is outside the durable file')
  }
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let offset = 0
    while (offset < limit) {
      const size = Math.min(buffer.byteLength, limit - offset)
      const read = readSync(fd, buffer, 0, size, offset)
      if (read <= 0) throw new SyncServerError(500, 'BLOB_READ', 'Blob file ended before the requested hash prefix')
      hash.update(buffer.subarray(0, read))
      offset += read
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}
