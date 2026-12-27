import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import {
  SYNC_PROTOCOL_VERSION,
  type SyncBlobChunk,
  type SyncBlobManifest,
  type SyncBlobPersistedAck,
  type SyncBlobStatus,
  type SyncEndpointSession,
  type SyncPolicyByLane
} from '../../shared/sync-protocol'
import { BlobDownload } from './sync-blob-download'
import type { DesktopSyncBlobStateService } from './sync-blob-state'
import { SyncKeyedWork } from './sync-keyed-work'

/** 小附件允许在内存拼装；大正文必须走文件路径。 */
const MAX_IN_MEMORY_BLOB_BYTES = 16 * 1024 * 1024
/** 会话未指定分块大小时沿用 1 MiB 的传输粒度。 */
const DEFAULT_CHUNK_BYTES = 1024 * 1024
/** 文件摘要分段读取，不为大正文分配等长缓冲区。 */
const HASH_BUFFER_BYTES = 64 * 1024

interface BlobTransfer {
  readonly syncSpaceId: string
  readonly manifest: SyncBlobManifest
  readonly session: SyncEndpointSession
  readonly policyByLane: SyncPolicyByLane
  readonly chunkBytes?: number
  readonly now?: number
  readonly onChunk?: (bytes: number) => Promise<void> | void
}

type ActiveTransfer = BlobTransfer & { readonly chunkBytes: number; readonly now: number }
type UploadSource = Uint8Array | string
interface UploadStart { readonly offset: number; readonly restart: boolean }

/** 传输时间在入队前确定，状态流转与同一轮进度使用相同的时间基准。 */
function beginTransfer(input: BlobTransfer): ActiveTransfer {
  const { chunkBytes = DEFAULT_CHUNK_BYTES, now = Date.now() } = input
  return { ...input, chunkBytes, now }
}

/** 上传和文件续传都依赖分块大小推进偏移。 */
function requireChunkSize(size: number): void {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Blob chunk size must be positive')
}

/** 文件与小附件共享同一套续传和回执规则，下载完成以业务持久化为准。 */
export class DesktopSyncBlobTransferCoordinator {
  private readonly downloads = new SyncKeyedWork()
  constructor(private readonly blobState: DesktopSyncBlobStateService) {}

  /** 小附件在登记本地可用前核对大小和完整摘要。 */
  async upload(input: BlobTransfer, bytes: Uint8Array): Promise<SyncBlobPersistedAck | null> {
    const transfer = beginTransfer(input)
    requireChunkSize(transfer.chunkBytes)
    if (transfer.manifest.totalBytes > MAX_IN_MEMORY_BLOB_BYTES) {
      throw new Error('Blob exceeds the in-memory upload limit; use uploadFile')
    }
    if (bytes.byteLength !== transfer.manifest.totalBytes) throw new Error('Blob size does not match manifest')
    if (sha256Hex(bytes) !== transfer.manifest.hash) throw new Error('Blob content hash does not match manifest')
    return this.uploadVerified(transfer, bytes)
  }

  /** 大正文先流式校验整个文件，再根据远端持久前缀按需读取。 */
  async uploadFile(input: BlobTransfer, path: string): Promise<SyncBlobPersistedAck | null> {
    const transfer = beginTransfer(input)
    requireChunkSize(transfer.chunkBytes)
    if (statSync(path).size !== transfer.manifest.totalBytes) throw new Error('Blob size does not match manifest')
    if (sha256FileHex(path) !== transfer.manifest.hash) throw new Error('Blob content hash does not match manifest')
    return this.uploadVerified(transfer, path)
  }

  /** 本地已校验的文件不受远端发送结果影响，持久副本回执则只在核对身份后记录。 */
  private async uploadVerified(input: ActiveTransfer, source: UploadSource): Promise<SyncBlobPersistedAck | null> {
    const { syncSpaceId, manifest, session, now } = input
    this.blobState.registerManifest(manifest, 'READY', now)
    this.blobState.markReadyVerified(manifest.hash, manifest.totalBytes, now)
    this.requireTransferAllowed(input)
    if (!session.pushBlob) throw new Error('Remote endpoint does not support Blob upload')

    // 旧端未实现状态查询时从零发送；查询失败不能当作远端缺件。
    const status = session.getBlobStatus ? await session.getBlobStatus(manifest.hash) : null
    const start = uploadStart(input, source, status)
    const ack = 'offset' in start ? await sendChunks(input, source, start) : start
    if (manifest.durability === 'SYNC_DURABLE' && !ack) {
      throw new Error('SYNC_DURABLE Blob requires a durable replica acknowledgement')
    }
    if (!ack) return ack
    if (ack.syncSpaceId !== syncSpaceId || ack.hash !== manifest.hash) {
      throw new Error('BlobPersistedAck identity does not match upload')
    }
    this.blobState.recordPersistedAck(ack)
    return ack
  }

  /** 小附件必须收到完整末块并校验摘要，空对象只校验空摘要，不发起网络请求。 */
  async fetch(input: BlobTransfer, persistVerified: (bytes: Uint8Array) => Promise<void> | void): Promise<Uint8Array> {
    const transfer = beginTransfer(input)
    const { manifest, now } = transfer
    if (manifest.totalBytes > MAX_IN_MEMORY_BLOB_BYTES) {
      throw new Error('Blob exceeds the in-memory fetch limit; use fetchToFile')
    }
    this.beginDownload(transfer)
    try {
      const bytes = manifest.totalBytes === 0 ? new Uint8Array() : await receiveBytes(transfer)
      if (sha256Hex(bytes) !== manifest.hash) {
        throw new Error(manifest.totalBytes === 0 ? 'Fetched empty Blob hash mismatch' : 'Fetched Blob content hash mismatch')
      }
      await persistVerified(bytes)
      this.blobState.markReadyVerified(manifest.hash, manifest.totalBytes, now)
      return bytes
    } catch (error) {
      // 网络、摘要或业务写入失败均保留原始错误，不提前置为 READY。
      return this.failDownload(transfer, error)
    }
  }

  /** 同一空间的同一摘要串行使用暂存文件，释放描述符后才能原子安装。 */
  async fetchToFile(
    input: BlobTransfer,
    stagedPath: string,
    persistVerified: (path: string) => Promise<void> | void
  ): Promise<void> {
    const transfer = beginTransfer(input)
    const { syncSpaceId, manifest, now } = transfer
    return this.downloads.run(`${syncSpaceId}:${manifest.hash}`, async () => {
      requireChunkSize(transfer.chunkBytes)
      this.beginDownload(transfer)
      let download: BlobDownload | undefined
      try {
        download = new BlobDownload({ staging: stagedPath, space: syncSpaceId, manifest })
        await receiveDownload(transfer, download)
        download.verify()
      } catch (error) {
        // 网络中断或取消保留持久前缀，损坏输入由下载任务清理。
        return this.failDownload(transfer, error)
      } finally {
        download?.close()
      }
      try {
        await persistVerified(download.path)
        this.blobState.markReadyVerified(manifest.hash, manifest.totalBytes, now)
        download.complete()
      } catch (error) {
        // 安装或元数据提交失败保留恢复任务，不解除源端责任。
        return this.failDownload(transfer, error)
      }
    })
  }

  /** 上传和下载均以当前空间对该内容的实际引用判定策略。 */
  private requireTransferAllowed({ syncSpaceId, manifest, policyByLane }: BlobTransfer): void {
    if (!this.blobState.transferAllowed(syncSpaceId, manifest.hash, policyByLane)) {
      throw new Error('Blob transfer is blocked by replication lane policy')
    }
  }

  /** 策略拒绝时只保留清单，不进入下载中状态。 */
  private beginDownload(input: ActiveTransfer): void {
    const { manifest, now } = input
    this.blobState.registerManifest(manifest, 'BLOB_MISSING', now)
    this.requireTransferAllowed(input)
    this.blobState.markFetching(manifest.hash, now)
  }

  /** 保留补件诊断，同时向调用者传播原始异常类型。 */
  private failDownload({ manifest, now }: ActiveTransfer, error: unknown): never {
    this.blobState.markFailed(manifest.hash, error instanceof Error ? error.message : String(error), now)
    throw error
  }
}

/** 远端完整副本直接复用；部分前缀必须与本地同长内容匹配，否则首块显式重启。 */
function uploadStart(input: BlobTransfer, source: UploadSource, status: SyncBlobStatus | null): UploadStart | SyncBlobPersistedAck {
  if (!status) return { offset: 0, restart: false }
  const { manifest, syncSpaceId } = input
  const { hash, totalBytes, receivedBytes } = status
  if (hash !== manifest.hash || totalBytes !== manifest.totalBytes) {
    throw new Error('Remote Blob status does not match manifest')
  }
  if (!Number.isSafeInteger(receivedBytes) || receivedBytes < 0 || receivedBytes > totalBytes) {
    throw new Error('Remote Blob status has an invalid durable prefix')
  }
  if (status.complete) return completedAck(syncSpaceId, status)
  const localPrefix = typeof source === 'string' ? sha256FileHex(source, receivedBytes) : sha256Hex(source.slice(0, receivedBytes))
  return localPrefix === status.receivedPrefixSha256
    ? { offset: receivedBytes, restart: false }
    : { offset: 0, restart: true }
}

/** 状态查询仅能证明已有完整副本，不能据此构造额外的保管责任。 */
function completedAck(syncSpaceId: string, status: SyncBlobStatus): SyncBlobPersistedAck {
  const { hash, totalBytes, replicaId, persistedAt } = status
  if (status.receivedBytes !== totalBytes || status.receivedPrefixSha256 !== hash || !replicaId || persistedAt == null) {
    throw new Error('Remote completed Blob status is inconsistent')
  }
  return { protocolVersion: SYNC_PROTOCOL_VERSION, syncSpaceId, hash, replicaId, totalBytes, persistedAt }
}

/** 空对象和已收齐但尚未确认的前缀也要发一次末块；进度仅统计本次发送量。 */
async function sendChunks(input: ActiveTransfer, source: UploadSource, start: UploadStart): Promise<SyncBlobPersistedAck | null> {
  const { manifest: { hash, totalBytes }, chunkBytes, session, onChunk } = input
  const reader = typeof source === 'string' ? openSync(source, 'r') : source
  let offset = start.offset
  try {
    while (true) {
      const end = Math.min(totalBytes, offset + chunkBytes)
      const bytes = readChunk(reader, offset, end)
      const isFinal = end === totalBytes
      // 上传入口已检查端点能力；每块都等待远端成功后再上报流量。
      const ack = await session.pushBlob!({ hash, offset, totalBytes, bytes, isFinal, restart: start.restart && offset === 0 })
      await onChunk?.(end - offset)
      if (isFinal) return ack
      if (ack) throw new Error('BlobPersistedAck arrived before the final chunk')
      offset = end
    }
  } finally {
    if (typeof reader === 'number') closeSync(reader)
  }
}

/** 文件只读取当前区间，发生截断时禁止发送不完整块。 */
function readChunk(reader: Uint8Array | number, offset: number, end: number): Uint8Array {
  if (typeof reader !== 'number') return reader.slice(offset, end)
  const size = end - offset
  const bytes = new Uint8Array(size)
  if (size > 0 && readSync(reader, bytes, 0, size, offset) !== size) {
    throw new Error('Local Blob file ended before expected chunk boundary')
  }
  return bytes
}

/** 逐块比对请求身份；保留内存路径的分项错误，便于定位对端响应异常。 */
function validateMemoryChunk(chunk: SyncBlobChunk, manifest: SyncBlobManifest, offset: number): void {
  if (chunk.hash !== manifest.hash) throw new Error('Fetched Blob hash identity mismatch')
  if (chunk.offset !== offset) throw new Error('Fetched Blob offset is not contiguous')
  if (chunk.totalBytes !== manifest.totalBytes) throw new Error('Fetched Blob size does not match manifest')
  if (chunk.bytes.byteLength === 0 && !chunk.isFinal) throw new Error('Blob fetch made no progress')
}

/** 按清单大小一次分配内存，仍要求偏移连续且末块确认完整长度。 */
async function receiveBytes(input: ActiveTransfer): Promise<Uint8Array> {
  const { manifest, session, chunkBytes, onChunk } = input
  const bytes = new Uint8Array(manifest.totalBytes)
  let offset = 0
  while (true) {
    const chunk = await session.fetchBlob(manifest.hash, { offset, length: chunkBytes })
    validateMemoryChunk(chunk, manifest, offset)
    await onChunk?.(chunk.bytes.byteLength)
    const end = offset + chunk.bytes.byteLength
    if (end > manifest.totalBytes) throw new Error('Fetched Blob exceeds manifest size')
    bytes.set(chunk.bytes, offset)
    offset = end
    if (chunk.isFinal) break
  }
  if (offset !== manifest.totalBytes) throw new Error('Final Blob chunk is incomplete')
  return bytes
}

/** 先恢复已落盘前缀，再只请求缺失尾部；每块都必须匹配固定清单。 */
async function receiveDownload(input: ActiveTransfer, download: BlobDownload): Promise<void> {
  const { manifest, session, chunkBytes, onChunk } = input
  while (download.offset < manifest.totalBytes) {
    const offset = download.offset
    const chunk = await session.fetchBlob(manifest.hash, { offset, length: chunkBytes })
    if (chunk.hash !== manifest.hash || chunk.offset !== offset || chunk.totalBytes !== manifest.totalBytes) {
      throw new Error('Fetched Blob chunk identity differs from download manifest')
    }
    if (!chunk.bytes.byteLength && !chunk.isFinal) throw new Error('Blob fetch made no progress')
    download.append(chunk.bytes)
    await onChunk?.(chunk.bytes.byteLength)
    if (chunk.isFinal && download.offset !== manifest.totalBytes) throw new Error('Final Blob chunk is incomplete')
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 完整校验或只计算指定长度的续传前缀。 */
function sha256FileHex(path: string, limit = statSync(path).size): string {
  const total = statSync(path).size
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > total) throw new Error('Blob hash prefix is outside the file')
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES)
    let offset = 0
    while (offset < limit) {
      const size = Math.min(buffer.length, limit - offset)
      const read = readSync(fd, buffer, 0, size, offset)
      if (read <= 0) throw new Error('Blob file ended before requested hash prefix')
      hash.update(buffer.subarray(0, read))
      offset += read
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}
