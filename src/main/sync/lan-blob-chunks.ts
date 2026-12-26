import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingHttpHeaders } from 'node:http'
import { join } from 'node:path'
import { SYNC_PROTOCOL_VERSION } from '../../shared/sync-protocol'
import { sha256Hex } from './sync-http-auth'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { SyncStateRepository } from './sync-state-repository'
import { parseSyncJson } from './sync-strict-json'
import type { BlobTarget, LanBlobStaging } from './lan-blob-staging'
import { LanFailure, type LanReply } from './lan-http'

export interface BlobReplica extends BlobTarget { readonly localDeviceId: string }
interface Chunk {
  readonly offset: number
  readonly totalBytes: number
  readonly final: boolean
  readonly bytes: Buffer
}

/** 以声明的总长约束每一块，不能把本块长度误当成已传前缀。 */
function readChunk(headers: IncomingHttpHeaders, bytes: Buffer): Chunk {
  const offset = Number(headers['x-sync-offset'] ?? 0)
  const totalBytes = Number(headers['x-sync-total-bytes'] ?? bytes.length)
  const final = String(headers['x-sync-final'] ?? 'false') === 'true'
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(totalBytes) ||
      totalBytes < 0 || offset + bytes.length > totalBytes) {
    throw new LanFailure(400, 'INVALID_CHUNK', 'Invalid Blob chunk bounds')
  }
  return { offset, totalBytes, final, bytes }
}

/** 旧版本可能没有 .meta；只允许 ENOENT 走旧路径。读取错误或损坏绝不能伪造断点。 */
function resumeTotal(path: string, target: BlobTarget, prefix: { size: number; expected: number }): number {
  if (prefix.size > prefix.expected) {
    throw new LanFailure(409, 'BLOB_STAGE_CORRUPTED', 'Blob prefix exceeds the authorized total size')
  }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    // 历史分块缺少 .meta 时仍有已授权的正式清单或原预约，前缀本身不能证明总长。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return prefix.expected
    throw error
  }
  const meta = parseMetadata(raw)
  if (meta?.totalBytes !== prefix.expected || (meta.hash !== undefined && meta.hash !== target.hash)) {
    throw new LanFailure(409, 'BLOB_STAGE_CORRUPTED', 'Blob resume metadata conflicts with the staged upload')
  }
  return meta.totalBytes
}

/** 分块文件与元数据分开写入，残缺或重复字段不能用于恢复。 */
function parseMetadata(raw: string): { totalBytes: number; hash?: string } {
  try {
    return parseSyncJson(raw)
  } catch {
    // 明确的语法损坏应保留已有分块，供发送方从零重传。
    throw new LanFailure(409, 'BLOB_STAGE_CORRUPTED', 'Invalid Blob resume metadata; restart from offset 0')
  }
}

/** 接收文件的生命周期：授权的暂存、续传、整件校验、持久发布，最后才生成 ACK。 */
export class LanBlobChunks {
  constructor(private readonly store: DesktopSyncLocalBlobStore, private readonly state: SyncStateRepository,
    private readonly staging: LanBlobStaging) {}

  /** 已发布文件须重新验证；未发布文件只报告实际存在且可复核的前缀。 */
  status(target: BlobReplica): LanReply {
    const expected = this.staging.statusTotal(target)
    const { hash, localDeviceId: replicaId } = target
    const path = this.store.getBlobPath(hash)
    if (path) {
      const { size, mtimeMs } = statSync(path)
      const verified = this.store.verifyFile(hash, path, true)
      return { status: 200, body: {
        hash, totalBytes: size, receivedBytes: verified ? size : 0, receivedPrefixSha256: verified ? hash : '',
        complete: verified, ...(!verified && { corrupted: true }), replicaId, persistedAt: Math.floor(mtimeMs)
      } }
    }
    const part = join(this.store.getRoot(), `${hash}.part`)
    if (!existsSync(part)) return { status: 200, body: null }
    const { size, mtimeMs } = statSync(part)
    const totalBytes = resumeTotal(join(this.store.getRoot(), `${hash}.meta`), target, { size, expected })
    return { status: 200, body: {
      hash, totalBytes, receivedBytes: size, receivedPrefixSha256: this.store.hashFile(part),
      complete: false, replicaId, persistedAt: Math.floor(mtimeMs)
    } }
  }

  /** 单块与多块共用一条持久回执路径；非最终块仅返回 204。 */
  push(target: BlobReplica, headers: IncomingHttpHeaders, bytes: Buffer): LanReply {
    const chunk = readChunk(headers, bytes)
    const persistedAt = Date.now()
    this.staging.begin(target, chunk, persistedAt)
    const { hash, syncSpaceId, localDeviceId: replicaId } = target
    const part = join(this.store.getRoot(), `${hash}.part`)
    const meta = join(this.store.getRoot(), `${hash}.meta`)
    let totalBytes: number
    if (chunk.final && chunk.offset === 0) {
      totalBytes = this.publishSingle(hash, chunk)
      rmSync(part, { force: true })
    } else {
      this.stageChunk(target, chunk, { part, meta, persistedAt })
      if (!chunk.final) return { status: 204, body: null }
      totalBytes = this.publishParts(hash, chunk.totalBytes, { part, meta })
    }
    rmSync(meta, { force: true })
    const ack = { syncSpaceId, hash, replicaId, totalBytes, persistedAt,
      storageGeneration: this.store.storageGeneration, custodyState: 'HOLDING' }
    this.state.recordPersistedAck(ack)
    return { status: 200, body: { ...ack, complete: true, durable: true, protocolVersion: SYNC_PROTOCOL_VERSION } }
  }

  /** 从零上传的最终块必须覆盖完整声明，交由文件仓库执行持久化屏障。 */
  private publishSingle(hash: string, { totalBytes, bytes }: Chunk): number {
    if (bytes.length !== totalBytes) {
      throw new LanFailure(400, 'INVALID_CHUNK', 'Final Blob chunk does not cover the declared total size')
    }
    if (sha256Hex(bytes) !== hash) throw new LanFailure(400, 'CHECKSUM_MISMATCH', 'Payload hash does not match')
    this.store.putVerified(hash, bytes)
    return totalBytes
  }

  /** 仅零偏移允许重新建立断点，续传在写入前重新校验现有长度与元数据。 */
  private stageChunk(target: BlobTarget, chunk: Chunk, files: { part: string; meta: string; persistedAt: number }): void {
    const { part, meta, persistedAt } = files
    const { totalBytes, bytes, offset } = chunk
    if (offset === 0) {
      writeFileSync(part, bytes)
      writeFileSync(meta, JSON.stringify({ totalBytes, hash: target.hash, peerId: target.remoteDeviceId, createdAt: persistedAt }))
      return
    }
    if (!existsSync(part)) throw new LanFailure(409, 'CHUNK_ORDER_MISMATCH', 'Missing initial chunk')
    const size = statSync(part).size
    if (size !== offset) {
      throw new LanFailure(409, 'CHUNK_ORDER_MISMATCH', `Chunk offset ${offset} does not match current size ${size}`)
    }
    resumeTotal(meta, target, { size, expected: totalBytes })
    appendFileSync(part, bytes)
  }

  /** 合并摘要不匹配时清除不可用前缀，不能生成持久回执。 */
  private publishParts(hash: string, totalBytes: number, { part, meta }: { part: string; meta: string }): number {
    const size = statSync(part).size
    if (size !== totalBytes) {
      throw new LanFailure(400, 'INVALID_CHUNK', `Final Blob size ${size} does not match declared total ${totalBytes}`)
    }
    if (this.store.hashFile(part) !== hash) {
      rmSync(part, { force: true })
      rmSync(meta, { force: true })
      throw new LanFailure(400, 'CHECKSUM_MISMATCH', 'Combined hash does not match')
    }
    return this.store.installVerifiedFile(hash, part)
  }
}
