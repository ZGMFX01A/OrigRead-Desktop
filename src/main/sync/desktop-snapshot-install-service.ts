import { activateInstalledSnapshot, type ActivationOptions } from './sync-snapshot-activation'
import { rememberLegacyAuthor, type SnapshotInstallReady } from './sync-snapshot-install-journal'
import type { SyncSnapshotBundleWire, SyncSnapshotShardWire, SyncSnapshotStreamManifestWire } from '../../shared/sync-protocol'
import type { SyncSnapshotJobs } from './sync-snapshot-jobs'
import { completeSnapshotSources } from './sync-snapshot-source-completion'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import { executePagedInstall } from './sync-paged-install-execution'
import { executeLegacyInstall } from './sync-legacy-install-execution'
import { materializePagedBaseline } from './sync-paged-install-baseline'
import { PagedInstallProof } from './sync-paged-install-proof'
import { trustedBundle, trustedStream } from './sync-snapshot-install-auth'
import { selectedCoverage, selectSnapshotLanes } from './sync-snapshot-selection'
import {
  type InstallDependencies, type InstallOptions, type PagedSource, type SnapshotInstallResult,
  SyncLocalRecoverySnapshotRequiredError, SyncRebaseUnsafeError
} from './sync-snapshot-install-model'

export { SnapshotCorruptedError, SnapshotDependencyMissingError, SyncLocalRecoverySnapshotRequiredError,
  SyncRebaseUnsafeError, type SnapshotInstallResult } from './sync-snapshot-install-model'

type PagedInstall = PagedSource & InstallOptions & { localAccountId: number }

/** 鉴权使用完整签名输入；安装、尾部重放与发布仅作用于用户选择的域。 */
export class DesktopSnapshotInstallService {
  /** 生产安装由独立 Worker 执行；旧同步 API 保留给显式非网络工具调用。 */
  snapshotJobs?: SyncSnapshotJobs
  /** 正式 Worker 注入持久围栏；同步内存工具没有对外可见的业务账户。 */
  snapshotFence?: { begin(): void }
  private readonly proof: PagedInstallProof

  constructor(private readonly deps: InstallDependencies) {
    this.proof = new PagedInstallProof(deps)
  }

  /** 旧单包使用原始签名材料，安装事务与流式入口共用。 */
  install(localAccountId: number, bundle: SyncSnapshotBundleWire, options: InstallOptions = {}): SnapshotInstallResult {
    return executeLegacyInstall(this.deps, { ...trustedBundle(this.deps, bundle), localAccountId,
      now: options.now, selectedLanes: options.selectedLanes })
  }

  /** 加载器从已经接收的固定清单逐片读取，不能在此回退为全包下载。 */
  installStream(localAccountId: number, manifest: SyncSnapshotStreamManifestWire,
    options: InstallOptions & { load(lane: string): SyncSnapshotShardWire }): SnapshotInstallResult {
    return executeLegacyInstall(this.deps, { ...trustedStream(this.deps, manifest, options.load), localAccountId,
      now: options.now, selectedLanes: options.selectedLanes })
  }

  /** 已经完成投影的旧回执只需重验原始签名，不可在补证期间重装或覆盖新的基线。 */
  confirmLegacyAuthor(source: { bundle: SyncSnapshotBundleWire } |
    { manifest: SyncSnapshotStreamManifestWire; load(lane: string): SyncSnapshotShardWire }): void {
    const verified = 'bundle' in source ? trustedBundle(this.deps, source.bundle)
      : trustedStream(this.deps, source.manifest, source.load)
    rememberLegacyAuthor(this.deps.database, verified.bundle, verified.lanes)
  }

  /** 合并、接收与本地安装在同一实例上共享有效修订证明。 */
  verifyPaged(input: PagedSource): void { this.proof.verifyPaged(input) }

  /** 接收页面前先验证作者与签名根。 */
  verifyPagedAuthor(manifest: SyncPagedSnapshotManifest): void { this.proof.verifyPagedAuthor(manifest) }

  /** 发布事务只比较先前取得的修订，不在锁内重扫页面。 */
  requirePagedPublicationProof(input: PagedSource): void { this.proof.requirePagedPublicationProof(input) }

  /** 生产调用共用持久空间拥有权，请求取消不能假装 SQLite 执行器已经退出。 */
  installPagedAsync(input: PagedInstall): Promise<SnapshotInstallResult> {
    if (!this.snapshotJobs) throw new Error('SNAPSHOT_WORKER_REQUIRED: production Snapshot executor is not configured')
    if (input.selectedLanes && (input.selectedLanes.size !== input.manifest.lanes.length ||
      input.manifest.lanes.some(lane => !input.selectedLanes!.has(lane.replicationLaneId)))) {
      throw new Error('SNAPSHOT_JOB_CONFLICT: worker requires exact immutable scope')
    }
    return this.snapshotJobs.install({ space: input.manifest.syncSpaceId, peer: `local:${input.localAccountId}`,
      account: input.localAccountId, manifest: input.manifest, now: input.now ?? Date.now() })
  }

  /** 分页断点和投影共享同一数据库，原始清单始终用来验证授权与来源。 */
  installPaged(input: PagedInstall): SnapshotInstallResult {
    const { manifest, store, localAccountId, now = Date.now() } = input
    this.verifyPaged(input)
    const selected = selectSnapshotLanes(manifest.lanes.map(row => row.replicationLaneId), input.selectedLanes)
    const scoped = { ...manifest, lanes: manifest.lanes.filter(lane => selected.has(lane.replicationLaneId)),
      coverage: selectedCoverage(manifest.coverage, selected) }
    const { database, runtime, state, businessApplier } = this.deps
    const requireBodies = this.reserveInstallation({ manifest: scoped, store }, selected)
    // 证据必须始终对应完整清单，而非裁剪后的本机安装范围。
    const requirePrepared = () => this.requirePagedPublicationProof(input)
    const result = executePagedInstall({ database, runtime, state, budget: store.lifecycle.budget,
      beginFence: () => this.snapshotFence?.begin(),
      requireRecovery() { throw new SyncLocalRecoverySnapshotRequiredError('LOCAL_RECOVERY_REQUIRED: Snapshot is behind locally compacted stable history') },
      apply: operation => {
        if (!businessApplier) throw new SyncRebaseUnsafeError('REBASE_UNSAFE: business projection is unavailable for retained tail')
        businessApplier.apply(operation)
      },
      materialize: () => materializePagedBaseline(this.deps, { manifest, store, selected, localAccountId, now }),
      prepare: () => this.verifyPaged(input), requirePrepared, requireBodies,
      completeSources: () => completeSnapshotSources(database, state, { manifest: scoped, store, now, requirePrepared })
    }, { localAccountId, manifest: scoped, now })
    store.lifecycle.completed(manifest.snapshotBundleId)
    return result
  }

  /** 包含 AI 历史时预算覆盖所有正文，发布前必须核实实际文件已经恢复。 */
  private reserveInstallation(input: PagedSource, selected: ReadonlySet<string>): (() => void) | undefined {
    const { aiHistory } = this.deps
    const { store, manifest } = input
    if (!selected.has('AI_HISTORY')) {
      store.reserveInstallation(manifest)
      return
    }
    if (!aiHistory) throw new Error('SNAPSHOT_BODY_OWNER_UNSUPPORTED: AI_HISTORY projection missing')
    aiHistory.reserveSnapshotBodies(input)
    return () => aiHistory.requireSnapshotBodies(manifest.syncSpaceId, manifest.snapshotBundleId)
  }

  /** 当前安装回执、授权和尾部必须在同一个写事务中仍有效，才能激活。 */
  activateAfterTail(localAccountId: number, expected: SnapshotInstallReady, options: ActivationOptions = {}): void {
    this.deps.runtime.writeTransaction(() => activateInstalledSnapshot(this.deps, expected, { ...options, localAccountId }))
  }
}
