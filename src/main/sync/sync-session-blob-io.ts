import type { SyncBlobManifest, SyncBlobUploadReservation, SyncEndpointSession, SyncPeerCapabilities } from '../../shared/sync-protocol'
import type { BusinessBlobs } from './sync-business-blobs'
import type { DesktopSyncBlobTransferCoordinator } from './sync-blob-transfer-coordinator'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { DesktopSyncBlobStateService, SyncBlobReferenceRecord } from './sync-blob-state'
import { SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND } from './sync-blob-payload'
import { RemoteBlobMissingError } from './sync-remote-blob-missing'
import type { RoundProgress } from './sync-session-progress'
import { laneIsEnabled, type SessionScope } from './sync-session-scope'

export interface BlobSources {
  store?: DesktopSyncLocalBlobStore
  transfer?: DesktopSyncBlobTransferCoordinator
  business?: Pick<BusinessBlobs, 'shouldFetchBlob' | 'shouldRefillReferencedBlob' | 'canApplyWithoutBlob' |
    'materializeArticleBlobOwnersFromLocal' | 'persist'>
  state: DesktopSyncBlobStateService
}

interface BlobPeer {
  space: string
  now: number
  chunkBytes: number
  session: SyncEndpointSession
  capabilities: Pick<SyncPeerCapabilities, 'blobTransfer' | 'blobUploadReservations'>
  scope: Pick<SessionScope, 'policy'>
  progress: Pick<RoundProgress, 'received' | 'sent' | 'stage' | 'diagnose'>
  authorize(lanes: string[]): void
  write(work: () => void): void
}

/** 操作和快照共同使用的内容边界；传输器负责字节校验，这里决定何时可缺件、如何回填。 */
export class SessionBlobIO {
  constructor(private readonly local: BlobSources, private readonly peer: BlobPeer) {}

  /** 操作本身承诺的引用必须可上传，正文未落盘时不能继续提交日志。 */
  async uploadOperation(item: SyncBlobUploadReservation): Promise<void> {
    this.authorize(item)
    if (!this.available()) throw new Error('Remote endpoint or local runtime does not support required Blob transfer')
    const path = this.verifiedPath(item.manifest.hash)
    if (!path) throw new Error('Local operation references an unavailable Blob')
    await this.reserve(item)
    this.authorize(item)
    await this.upload(item.manifest, path)
  }

  /** 快照允许远端已有持久副本；仅可再生内容可在本地无字节时跳过上传。 */
  async uploadSnapshot(item: SyncBlobUploadReservation): Promise<void> {
    if (!item.references.length) return
    this.authorize(item)
    await this.reserve(item)
    const { manifest } = item
    if (await this.remoteHasReplica(manifest)) return
    this.authorize(item)
    const path = this.verifiedPath(manifest.hash)
    if (path && this.available() && this.peer.session.pushBlob) return this.upload(manifest, path)
    if (manifest.durability !== 'SYNC_DURABLE') return
    if (!path) throw new Error('REBASE_UNSAFE: durable Snapshot Blob ' + manifest.hash + ' has no recoverable replica')
    throw new Error('REBASE_UNSAFE: endpoint cannot persist durable Snapshot Blob ' + manifest.hash)
  }

  /** 跟随延迟队列出场的引用需按真实 owner 复核当前域，不能借同 hash 的其他授权。 */
  private authorize(item: SyncBlobUploadReservation): void {
    this.peer.authorize(item.references.map(ref => ref.replicationLaneId))
  }

  /** 所有实际 owner 均需登记，只有字节可以按 hash 共享。 */
  private async reserve(item: SyncBlobUploadReservation): Promise<void> {
    const { session, capabilities } = this.peer
    if (!capabilities.blobUploadReservations) return
    if (!session.reserveBlobUpload) throw new Error('Blob reservation transport is not configured')
    await session.reserveBlobUpload(item)
  }

  /** 查询已落盘的完整副本；部分前缀不能代替持久回执。 */
  private async remoteHasReplica(manifest: SyncBlobManifest): Promise<boolean> {
    const { session, capabilities } = this.peer
    if (!capabilities.blobTransfer || !session.getBlobStatus) return false
    const status = await session.getBlobStatus(manifest.hash)
    if (!status || !status.complete) return false
    return status.hash === manifest.hash && status.totalBytes === manifest.totalBytes &&
      status.receivedBytes === manifest.totalBytes && status.receivedPrefixSha256 === manifest.hash &&
      Boolean(status.replicaId) && status.persistedAt != null
  }

  /** 分块传输按实际发送量记账，不能将已存在的远端前缀计为本次流量。 */
  private async upload(manifest: SyncBlobManifest, path: string): Promise<void> {
    const { space, session, scope, progress, chunkBytes, now } = this.peer
    await this.local.transfer!.uploadFile({
      syncSpaceId: space, manifest, session, policyByLane: scope.policy, chunkBytes, now, onChunk: progress.sent
    }, path)
    await progress.stage('SYNCING_BLOBS')
  }

  /** 业务投影前只允许可延后引用缺失，取消、校验或本地写入错误不能降级。 */
  async fetch(item: SyncBlobUploadReservation, optional: boolean, unavailable: string): Promise<void> {
    this.authorize(item)
    if (this.verifiedPath(item.manifest.hash)) return
    if (!this.available()) {
      if (optional) return
      throw new Error(unavailable)
    }
    try {
      await this.download(item, false)
    } catch (error) {
      // 远端明确缺件时，允许可独立投影的元数据先行。
      if (optional && error instanceof RemoteBlobMissingError) return
      throw error
    }
    await this.peer.progress.stage('SYNCING_BLOBS')
  }

  /** 安装后按实际引用收口，明细页只有一个 owner，但同一文件可能对应多篇文章。 */
  async article(manifest: SyncBlobManifest): Promise<void> {
    const { business, state } = this.local
    const { space, progress } = this.peer
    if (!business) throw new Error('Snapshot article materializer is not configured')
    const references = state.articleOwners(space, manifest.hash)
    if (!references.length) return
    const item = { manifest, references }
    this.authorize(item)
    if (this.refillLocal(item)) return
    if (!this.available()) throw new Error('REBASE_UNSAFE: required Snapshot Blob transfer is unavailable')
    await this.download(item, true)
    await progress.stage('SYNCING_BLOBS')
  }

  /** 文件校验不占用写锁；真正填入业务列时重新检查成员和本地政策。 */
  private materialize(manifest: SyncBlobManifest): void {
    this.local.business!.materializeArticleBlobOwnersFromLocal(this.peer.space, manifest, work => {
      this.peer.write(() => {
        this.peer.authorize(['ARTICLE_STATE'])
        work()
      })
    })
  }

  /** 已应用元数据只回填仍有效的引用；同一内容的所有有效 owner 一并更新。 */
  async refill(limit: number): Promise<void> {
    const { business, state } = this.local
    if (!business) return
    const { space, scope, now, progress } = this.peer
    for (const item of state.listRetryableReferencedBlobs(space, limit)) {
      const references = item.references.filter(owner => laneIsEnabled(scope.policy, owner.replicationLaneId) &&
        business.shouldRefillReferencedBlob(space, owner))
      if (!references.length) continue
      const current = { manifest: item.manifest, references }
      this.authorize(current)
      if (this.refillLocal(current) || !this.available()) continue
      try {
        await this.download(current, true)
      } catch (error) {
        // 缺件仍留在持久待取表；其余错误原样终止。
        if (!(error instanceof RemoteBlobMissingError)) throw error
        progress.diagnose({ code: 'BLOB_TRANSFER_PENDING', message: error.message, retryable: true, at: now })
        continue
      }
      await progress.stage('SYNCING_BLOBS')
    }
  }

  /** 已有文件也必须完成业务回填；失败标记可补取，不能留下误导性的 READY。 */
  private refillLocal(item: SyncBlobUploadReservation): boolean {
    const { manifest } = item
    const { now } = this.peer
    if (useFile(item, true)) {
      if (!this.verifiedPath(manifest.hash)) return false
      try {
        this.materialize(manifest)
      } catch (error) {
        // 物化失败保留原始错误，网络路径的相同状态由分块器负责。
        this.local.state.markFailed(manifest.hash, String(error), now)
        throw error
      }
    } else {
      const bytes = this.local.store?.readVerified(manifest.hash)
      if (!bytes || bytes.byteLength !== manifest.totalBytes) return false
      this.persist(item, bytes, true)
    }
    this.local.state.markReadyVerified(manifest.hash, manifest.totalBytes, now)
    return true
  }

  /** 正文走暂存文件，其他类型按领域落库，只有持久化回调成功才算传输完成。 */
  private async download(item: SyncBlobUploadReservation, refill: boolean): Promise<void> {
    const { manifest } = item
    const { space, session, scope, progress, chunkBytes, now } = this.peer
    const store = this.local.store!
    const transfer = this.local.transfer!
    const request = { syncSpaceId: space, manifest, session, policyByLane: scope.policy, chunkBytes, now, onChunk: progress.received }
    if (useFile(item, refill)) {
      await transfer.fetchToFile(request, store.createStagingPath(manifest.hash), path => {
        this.authorize(item)
        store.installVerifiedFile(manifest.hash, path)
        if (refill) this.materialize(manifest)
      })
      return
    }
    await transfer.fetch(request, bytes => this.persist(item, bytes, refill))
  }

  /** 首次接收留给后续 Apply，已投影的补件则立即物化。 */
  private persist(item: SyncBlobUploadReservation, bytes: Uint8Array, refill: boolean): void {
    this.authorize(item)
    const { business, store } = this.local
    if (!business || !item.references.length) {
      store!.putVerified(item.manifest.hash, bytes)
      return
    }
    const { space } = this.peer
    for (const owner of item.references) {
      business.persist(space, owner, { manifest: item.manifest, bytes, refill })
    }
    // READY 是整个摘要的状态，提交前还须覆盖此前其他批次已应用的同域缺件。
    if (!item.references.some(owner => owner.replicationLaneId === 'AI_HISTORY')) return
    this.peer.authorize(['AI_HISTORY'])
    const requested = new Set(item.references.map(ownerKey))
    for (const owner of this.local.state.referencesForHash(space, item.manifest.hash)) {
      if (owner.replicationLaneId !== 'AI_HISTORY' || requested.has(ownerKey(owner))) continue
      if (!business.shouldRefillReferencedBlob(space, owner)) continue
      // 正式回填路径在写事务内重验策略、墓碑、映射代次及当前胜者。
      business.persist(space, owner, { manifest: item.manifest, bytes, refill: true })
    }
  }

  /** 双端能力与本地落盘条件缺一不可。 */
  private available(): boolean {
    return this.peer.capabilities.blobTransfer && Boolean(this.local.transfer && this.local.store)
  }

  /** 选择中继操作时只确认本机是否持有原件，远端回执仍由上传流程核验。 */
  hasVerifiedFile(hash: string): boolean {
    return this.verifiedPath(hash) !== null
  }

  /** 只有校验通过的文件才能参与复用或发送。 */
  private verifiedPath(hash: string): string | null {
    const path = this.local.store?.getBlobPath(hash)
    return path && this.local.store?.verifyFile(hash, path) ? path : null
  }
}

/** 本次传输内空间和摘要固定，正文与提示引用仍须独立物化。 */
function ownerKey(owner: SyncBlobReferenceRecord): string {
  return JSON.stringify([owner.replicationLaneId, owner.ownerEntityType, owner.ownerEntitySyncId,
    owner.ownerEntityGeneration, owner.referenceKind])
}

/** 旧的非正文文章引用仍走内存回填，只有正文支持直接从文件物化。 */
function useFile(item: SyncBlobUploadReservation, refill: boolean): boolean {
  return item.references.every(owner => owner.ownerEntityType === 'article' &&
    (!refill || owner.referenceKind === SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND))
}
