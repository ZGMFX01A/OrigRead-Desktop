import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncBlobUploadReservation } from '../../shared/sync-protocol'
import { requireBlobReservation, saveBlobReservation } from './sync-blob-upload-reservation'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { SyncLocalLanePolicy } from './sync-local-lane-policy'
import { LanFailure } from './lan-http'

/** 业务引用尚未到达时，限制单件暂存声明大小。 */
const MAX_UNREFERENCED_BLOB_BYTES = 256 * 1024 * 1024
/** 每个空间内单设备暂存配额。 */
const MAX_STAGED_BLOB_BYTES_PER_PEER = 512 * 1024 * 1024
/** 同一文件仓库跨空间共享暂存配额。 */
const MAX_STAGED_BLOB_BYTES_TOTAL = 1024 * 1024 * 1024
/** 未被业务引用的暂存文件保留一天。 */
const STAGED_BLOB_TTL_MS = 24 * 60 * 60 * 1000

export interface BlobTarget {
  readonly syncSpaceId: string
  readonly remoteDeviceId: string
  readonly hash: string
}

interface Marker {
  readonly peerDeviceId: string
  readonly syncSpaceId: string
  readonly totalBytes: number
  readonly createdAt: number
}

/** 预约与正式引用相互独立；只有同空间有效引用可以授权下载。 */
export class LanBlobStaging {
  private readonly root: string

  constructor(private readonly db: DatabaseSync, private readonly policy: SyncLocalLanePolicy,
    private readonly store: DesktopSyncLocalBlobStore) {
    this.root = store.getRoot()
  }

  /** 按当前策略和签名身份登记预约，不把未落地的引用提前写入业务库。 */
  reserve(target: BlobTarget, value: SyncBlobUploadReservation): void {
    if (value.manifest?.hash !== target.hash) throw new Error('INVALID_BLOB_RESERVATION')
    const { syncSpaceId: space, remoteDeviceId: peer } = target
    const { totalBytes } = value.manifest
    const now = Date.now()
    this.requireBudget(target, totalBytes, now)
    saveBlobReservation({ root: this.root, space, peer, value, policy: this.policy.read(space) })
    this.createMarker(target, totalBytes, now)
  }

  /** 只让本空间已启用的引用提供正式清单长度；null 表示仅凭上传预约授权。 */
  authorize(target: BlobTarget, mode: 'status' | 'upload' | 'download', totalBytes?: number): number | null {
    const { syncSpaceId: space, hash, remoteDeviceId: peer } = target
    const policy = this.policy.read(space)
    const rows = this.db.prepare(`SELECT DISTINCT r.replication_lane_id, m.total_bytes FROM sync_blob_reference r
      LEFT JOIN sync_blob_manifest m ON m.hash=r.hash WHERE r.sync_space_id=? AND r.hash=?`)
      .all(space, hash) as Array<{ replication_lane_id: string; total_bytes: number | null }>
    if (!rows.length) {
      if (mode === 'download') throw new Error(`AUTH_FORBIDDEN: Blob ${hash} does not belong to space ${space}`)
      requireBlobReservation({ root: this.root, space, peer, hash, totalBytes, policy })
      return null
    }
    const allowed = rows.find(row => (policy[row.replication_lane_id] ?? 'ENABLED') === 'ENABLED')
    if (!allowed) throw new Error('AUTH_FORBIDDEN: Blob belongs exclusively to paused or purged lanes')
    if (allowed.total_bytes === null) {
      throw new LanFailure(409, 'BLOB_STAGE_CORRUPTED', 'Referenced Blob manifest is missing')
    }
    if (totalBytes !== undefined && allowed.total_bytes !== totalBytes) {
      throw new LanFailure(409, 'BLOB_STAGE_CONFLICT', 'Blob upload size differs from the referenced manifest')
    }
    return allowed.total_bytes
  }

  /** 未引用对象的断点只能由原暂存方查看。 */
  statusTotal(target: BlobTarget): number {
    const referencedTotal = this.authorize(target, 'status')
    if (referencedTotal !== null) return referencedTotal
    const path = join(this.root, `${target.hash}.stage`)
    if (!existsSync(path)) {
      throw new LanFailure(403, 'AUTH_FORBIDDEN', 'Unreferenced Blob status is only available to its staging peer')
    }
    const marker = readMarker(path)
    if (marker.peerDeviceId !== target.remoteDeviceId || marker.syncSpaceId !== target.syncSpaceId) {
      throw new LanFailure(403, 'AUTH_FORBIDDEN', 'Unreferenced Blob staging belongs to another peer')
    }
    return marker.totalBytes
  }

  /** 续写必须沿用原暂存空间、设备和声明长度；损坏的标记只能从零重新开始。 */
  begin(target: BlobTarget, chunk: { totalBytes: number; offset: number }, now: number): void {
    const { hash, syncSpaceId, remoteDeviceId } = target
    const path = join(this.root, `${hash}.stage`)
    // 正式上传不能按全局 hash 撤销另一空间的预约，凭据只由所属空间的生命周期释放。
    if (this.authorize(target, 'upload', chunk.totalBytes) !== null) return
    if (existsSync(path)) {
      const marker = this.uploadMarker(hash, path, chunk.offset)
      if (marker && (marker.peerDeviceId !== remoteDeviceId || marker.syncSpaceId !== syncSpaceId || marker.totalBytes !== chunk.totalBytes)) {
        throw new LanFailure(409, 'BLOB_STAGE_CONFLICT', 'Blob staging reservation belongs to another peer, space, or declared size')
      }
    }
    this.requireBudget(target, chunk.totalBytes, now)
    this.createMarker(target, chunk.totalBytes, now)
  }

  /** 首次预约决定 TTL，重复预约或写块不能无限续期。 */
  private createMarker(target: BlobTarget, totalBytes: number, createdAt: number): void {
    const path = join(this.root, `${target.hash}.stage`)
    if (!existsSync(path)) writeFileSync(path, JSON.stringify({
      peerDeviceId: target.remoteDeviceId, syncSpaceId: target.syncSpaceId, totalBytes, createdAt
    }))
  }

  /** 只有明确从零重传时才允许替换损坏标记；I/O 故障不能作为文件损坏处理。 */
  private uploadMarker(hash: string, path: string, offset: number): Marker | undefined {
    try {
      return readMarker(path)
    } catch (error) {
      // 非零偏移保留现场并报告冲突，避免误把旧分块归到新上传。
      if (!(error instanceof LanFailure) || offset !== 0) throw error
      rmSync(path, { force: true })
      rmSync(join(this.root, `${hash}.part`), { force: true })
      rmSync(join(this.root, `${hash}.meta`), { force: true })
    }
  }

  /** 按声明总量计费，同一空间续传只占一份配额。 */
  private requireBudget(target: BlobTarget, totalBytes: number, now: number): void {
    if (totalBytes > MAX_UNREFERENCED_BLOB_BYTES) {
      throw new LanFailure(507, 'BLOB_STAGING_LIMIT', 'Unreferenced Blob exceeds the staging size limit')
    }
    let total = totalBytes
    let peer = totalBytes
    for (const file of readdirSync(this.root)) {
      if (!file.endsWith('.stage')) continue
      const hash = file.slice(0, -'.stage'.length)
      const marker = this.liveMarker(hash, now)
      if (!marker) continue
      const sameSpace = marker.syncSpaceId === target.syncSpaceId
      if (sameSpace && hash === target.hash) continue
      total += marker.totalBytes
      if (sameSpace && marker.peerDeviceId === target.remoteDeviceId) peer += marker.totalBytes
    }
    checkQuota(total, peer)
  }

  /** 只按原预约空间判断凭据是否仍有效，其他空间的引用不能提前终止这份预约。 */
  private liveMarker(hash: string, now: number): Marker | undefined {
    const path = join(this.root, `${hash}.stage`)
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      rmSync(path, { force: true })
      return
    }
    let marker: Marker
    try {
      marker = readMarker(path)
    } catch (error) {
      // 配额扫描只剔除确实损坏的标记，读盘失败必须对外报告。
      if (!(error instanceof LanFailure)) throw error
      console.error('Discarding corrupted LAN Blob staging marker:', hash, error)
      rmSync(path, { force: true })
      return
    }
    const referenced = this.db.prepare('SELECT 1 FROM sync_blob_reference WHERE sync_space_id=? AND hash=? LIMIT 1')
      .get(marker.syncSpaceId, hash)
    if (!referenced && now - marker.createdAt <= STAGED_BLOB_TTL_MS) return marker
    if (!referenced) this.expireUnmanagedBlob(hash)
    rmSync(join(this.root, `${hash}.reservation`), { force: true })
    rmSync(path, { force: true })
  }

  /** 仓库按 hash 跨空间共享。正式清单由稳定 GC 核对全局引用、最后保管责任并同步可用状态。 */
  private expireUnmanagedBlob(hash: string): void {
    const managed = this.db.prepare(`SELECT 1 FROM sync_blob_manifest WHERE hash=?
      UNION ALL SELECT 1 FROM sync_blob_reference WHERE hash=? LIMIT 1`).get(hash, hash)
    if (managed) return
    this.store.remove(hash)
    rmSync(join(this.root, `${hash}.part`), { force: true })
    rmSync(join(this.root, `${hash}.meta`), { force: true })
  }
}

/** 跨空间总预算与本空间单设备预算独立执行。 */
function checkQuota(total: number, peer: number): void {
  if (total > MAX_STAGED_BLOB_BYTES_TOTAL) {
    throw new LanFailure(507, 'BLOB_STAGING_LIMIT', 'Total unreferenced Blob staging quota is exhausted')
  }
  if (peer > MAX_STAGED_BLOB_BYTES_PER_PEER) {
    throw new LanFailure(507, 'BLOB_STAGING_LIMIT', 'Peer unreferenced Blob staging quota is exhausted')
  }
}

/** 标记来自持久化目录；不能用损坏的大小或时间参与配额计算。 */
function readMarker(path: string): Marker {
  const raw = readFileSync(path, 'utf8')
  let marker: Marker
  try {
    marker = JSON.parse(raw)
  } catch {
    // 解析错误需由当前请求按查询、续写或重新上传分别处理。
    throw new LanFailure(409, 'BLOB_STAGE_CORRUPTED', 'Blob staging metadata is corrupted; restart from offset 0')
  }
  if (!marker?.syncSpaceId || !marker.peerDeviceId || !Number.isSafeInteger(marker.totalBytes) ||
      marker.totalBytes < 0 || !Number.isSafeInteger(marker.createdAt) || marker.createdAt <= 0) {
    throw new LanFailure(409, 'BLOB_STAGE_CORRUPTED')
  }
  return marker
}
