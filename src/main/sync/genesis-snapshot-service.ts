import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncSnapshotBundleWire, SyncSnapshotShardWire, SyncSnapshotStreamManifestWire } from '../../shared/sync-protocol'
import type { SyncReplicationLane } from '../../shared/sync-runtime'
import { GenesisIdentityBackfillService } from './genesis-identity-backfill-service'
import { captureDirect, captureFrozen, type CaptureSources, type PagedGenesisDependencies } from './sync-genesis-capture'
import { genesisAuthor } from './sync-genesis-authority'
import { beginGenesis, finishGenesis, prepareGenesis, recordGenesisFailure, signGenesisOperations, type GenesisRun } from './sync-genesis-journal'
import type { DesktopGenesisCutoverResult, GenesisInput } from './sync-genesis-model'
import { legacyShard, promoteLegacy, signLegacy, type LegacyPromotion } from './sync-legacy-genesis-export'
import { mergeLegacy, type LegacyMerge } from './sync-legacy-genesis-merge'
import { PagedGenesisExport, type PageScope, type PagePromotion } from './sync-paged-genesis-export'
import { recordMergeDelivery } from './sync-paged-merge-delivery'
import { claimMergeInputs, pausedMerge, type MergeSession } from './sync-paged-merge-inputs'
import { pagedPromotionId, promotePagedSnapshot } from './sync-paged-snapshot-promotion'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncSnapshotSpaceOwner } from './sync-snapshot-space-owner'
import { snapshotTracePhase } from './sync-snapshot-trace'
import { snapshotBundleFromStreamManifest } from './sync-snapshot-wire'

export type { DesktopGenesisCutoverResult } from './sync-genesis-model'
export type { PagedGenesisDependencies } from './sync-genesis-capture'

interface GenesisOptions extends Omit<CaptureSources, 'identityBackfill'> {
  readonly pagedGenesis?: PagedGenesisDependencies
  readonly snapshotOwners?: SyncSnapshotSpaceOwner
}

/** 主进程负责工作所有权与捕获、发布、激活顺序。签名密钥和活动会话不会传给转换 Worker。 */
export class DesktopGenesisSnapshotService {
  snapshotOwners?: SyncSnapshotSpaceOwner
  private readonly source: CaptureSources
  private readonly pages?: PagedGenesisExport

  /** 装配共用输入，显式单包工具不需要页库或后台 Worker。 */
  constructor(private readonly options: GenesisOptions) {
    this.snapshotOwners = options.snapshotOwners
    this.source = { ...options, identityBackfill: new GenesisIdentityBackfillService(options.runtime, options) }
    if (options.pagedGenesis) this.pages = new PagedGenesisExport(options, options.pagedGenesis.store)
  }

  /** 加入已有空间时只建立稳定映射，不产生创世快照。 */
  backfillIdentitiesForSpace(syncSpaceId: string, localAccountId: number, now = Date.now()) {
    return this.source.identityBackfill.backfill(syncSpaceId, localAccountId, now)
  }

  /** 被动安装和主动捕获共用真实待构建、待签名日志的清空规则。 */
  prepareInstallTail(space: string): void {
    signGenesisOperations(this.source, space, Date.now())
  }

  /** 旧单包与流式传输使用同一组完整分片。 */
  run(input: GenesisInput): DesktopGenesisCutoverResult {
    return this.runDirect(input)
  }

  /** 显式同步工具保留单事务分页捕获。 */
  runPaged(input: GenesisInput): DesktopGenesisCutoverResult {
    return this.runDirect(input, this.paged)
  }

  /** 同步调用不能抢占正在执行或已暂停的后台原始作业。 */
  private runDirect(input: GenesisInput, paged?: PagedGenesisDependencies): DesktopGenesisCutoverResult {
    const run = prepareGenesis(this.source, input)
    if (this.snapshotOwners?.pending(run.syncSpaceId)) throw new Error('SNAPSHOT_JOB_BUSY: resume original fixed input')
    try {
      const session = beginGenesis(this.source, run)
      const fixed = captureDirect(this.source, { run, session }, paged)
      const result = finishGenesis(this.source, fixed, session.stage === 'ACTIVE')
      paged?.store.lifecycle.completed(fixed.bundleId)
      return result
    } catch (error) {
      // 主库回滚后保留实际失败会话，重试从原发布阶段接续。
      recordGenesisFailure(this.source, run, error)
      throw error
    }
  }

  /** 控制库先取得本空间唯一所有权。上次若在激活后、归还所有权前退出，仍接续该会话。 */
  runPagedAsync(input: GenesisInput): Promise<DesktopGenesisCutoverResult> {
    const owners = this.owners
    const space = this.source.runtime.findBinding(input.localAccountId)?.syncSpaceId ?? input.syncSpaceId
    const pending = space && owners.pending(space)?.identity
    const session = pending?.startsWith('capture:') ? pending.slice('capture:'.length) : undefined
    const run = prepareGenesis(this.source, input, session)
    return owners.runAsync({ space: run.syncSpaceId, identity: 'capture:' + run.genesisSessionId, phase: 'CAPTURE' },
      () => snapshotTracePhase('capture.total', () => this.runFrozen(run)))
  }

  /** 真实 Worker 完成与尾部激活后才允许释放此次预算和输入。 */
  private async runFrozen(run: GenesisRun): Promise<DesktopGenesisCutoverResult> {
    try {
      const session = beginGenesis(this.source, run)
      const fixed = await captureFrozen(this.source, { run, session }, this.paged)
      const result = finishGenesis(this.source, fixed, session.stage === 'ACTIVE')
      this.pagedSnapshotStore.lifecycle.completed(fixed.bundleId)
      return result
    } catch (error) {
      // 取消与真实失败均保留冻结事实，由控制库区分暂停和失败。
      recordGenesisFailure(this.source, run, error)
      throw error
    }
  }

  private get owners(): SyncSnapshotSpaceOwner {
    if (!this.snapshotOwners) throw new Error('SNAPSHOT_OWNER_REQUIRED: capture ownership is not configured')
    return this.snapshotOwners
  }

  private get paged(): PagedGenesisDependencies {
    if (!this.options.pagedGenesis) throw new Error('Paged Snapshot store is not configured')
    return this.options.pagedGenesis
  }

  get pagedSnapshotStore(): SyncPagedSnapshotStore { return this.paged.store }

  get pagedExport(): PagedGenesisExport {
    if (!this.pages) throw new Error('Paged Snapshot exporter is not configured')
    return this.pages
  }

  /** 已协商范围决定可公开的签名视图，传输不能直接引用未收窄的原始页。 */
  exportPagedManifest(input: PageScope): SyncPagedSnapshotManifest {
    return this.pagedExport.select(input)
  }

  /** LAN 对外读取的每一页都必须属于已验证索引。 */
  exportPagedPage(input: { snapshotBundleId: string; lane: string; pageIndex: number }) {
    return this.pagedExport.page(input)
  }

  /** OWNER 接受前即确定最终恢复身份。 */
  pagedVariantId(input: PagePromotion): string {
    return pagedPromotionId(this.exportPagedManifest(input), input.snapshotClass)
  }

  /** 分页晋升创建新的签名清单，不覆盖原始 WORKING 字节。 */
  promotePaged(input: PagePromotion & { checkpointId: string; now: number }): string {
    const { runtime, signingKeys } = this.source
    return promotePagedSnapshot({ runtime, store: this.pagedSnapshotStore,
      publicKey: id => signingKeys.publicKeySpkiBase64(id), sign: (device, material) => signingKeys.signBase64(device, material) },
      { source: this.exportPagedManifest(input), snapshotClass: input.snapshotClass, checkpointId: input.checkpointId, now: input.now }).snapshotBundleId
  }

  /** 优先恢复原会话的固定合并输入，不向对端获取新头替换原目标。 */
  pendingPagedMerge(session: MergeSession) {
    return pausedMerge({ runtime: this.source.runtime, store: this.pagedSnapshotStore, owners: this.owners }, session)
  }

  /** 绑定账户、对端及协商域；独立 Worker 重验输入和输出，回执先于安装写入。 */
  async mergePagedRecoveryAsync(input: { localBundleId: string; target: SyncPagedSnapshotManifest; session: MergeSession; now: number }): Promise<SyncPagedSnapshotManifest> {
    const execute = this.paged.mergeRecovery
    if (!execute) throw new Error('SNAPSHOT_WORKER_REQUIRED: recovery merge executor is not configured')
    const local = this.exportPagedManifest({ snapshotBundleId: input.localBundleId, selectedLanes: input.session.lanes })
    const context = { runtime: this.source.runtime, store: this.pagedSnapshotStore, owners: this.owners }
    const identity = claimMergeInputs(context, input.session, { local, target: input.target })
    return context.owners.runAsync({ space: local.syncSpaceId, identity, phase: 'MERGE' }, async () => {
      const preview = await execute({ local, target: input.target, now: input.now }, (device, material) => {
        if (device !== genesisAuthor(this.source, local.syncSpaceId)) throw new Error('AUTH_REVOKED: merge author changed')
        return this.source.signingKeys.signBase64(device, material)
      })
      recordMergeDelivery(context, input.session, { preview, target: input.target, now: input.now })
      return preview
    })
  }

  /** 整包复用流式签名的同一批载荷，确保协议的字节顺序和摘要完全一致。 */
  exportWire(snapshotBundleId: string, selectedLanes?: ReadonlySet<SyncReplicationLane>): SyncSnapshotBundleWire {
    const shards: SyncSnapshotShardWire[] = []
    const manifest = signLegacy(this.source, { snapshotBundleId, selectedLanes }, shards)
    return snapshotBundleFromStreamManifest(manifest, shards)
  }

  /** 按原始目录获取经过内容校验的单个分片。 */
  exportStreamShard(sourceSnapshotBundleId: string, lane: string): SyncSnapshotShardWire {
    return legacyShard(this.source.runtime, sourceSnapshotBundleId, lane)
  }

  /** 仅逐片加载签名载荷，不将正文保存在清单中。 */
  exportStreamManifest(snapshotBundleId: string, selectedLanes?: ReadonlySet<SyncReplicationLane>): SyncSnapshotStreamManifestWire {
    return signLegacy(this.source, { snapshotBundleId, selectedLanes })
  }

  /** 只有安装器校验后确认本地仍有已压缩历史时才发起合并。 */
  mergeRecoverySnapshot(input: LegacyMerge): string {
    return mergeLegacy(this.source, input)
  }

  /** 旧 GC 与恢复晋升共享批准边界及持久化规则。 */
  promoteLegacy(input: LegacyPromotion): string {
    return promoteLegacy(this.source, input)
  }
}
