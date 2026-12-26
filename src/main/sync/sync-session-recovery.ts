import { coverageDominates, mergeSyncCoverage } from '../../shared/sync-protocol'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import { SnapshotAuthorEvidenceRequired } from './sync-snapshot-activation'
import { readSnapshotInstallReady, type SnapshotInstallReady } from './sync-snapshot-install-journal'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import type { RecoveryActions, SyncPagedSessionSnapshots } from './sync-paged-session-snapshots'
import type { LegacySessionSnapshots } from './sync-session-legacy-snapshots'
import type { SessionScope } from './sync-session-scope'
import type { SessionAuth } from './sync-session-auth'

export type SnapshotChannel =
  | { kind: 'paged'; snapshots: SyncPagedSessionSnapshots }
  | { kind: 'legacy'; snapshots: LegacySessionSnapshots }

interface InstallSources {
  runtime: SyncRuntimeRepository
  installer?: DesktopSnapshotInstallService
  genesis?: DesktopGenesisSnapshotService
}

interface RecoverySources extends InstallSources {
  state: Pick<SyncStateRepository, 'getCoverage' | 'listPendingInbox'>
  scope: SessionScope
  auth: Pick<SessionAuth, 'accept' | 'isOwner'>
  channel: SnapshotChannel
  push(): Promise<void>
  report(): Promise<void>
}

interface RecoveryRound {
  space: string
  now: number
  localAccountId?: number
  durableServer?: boolean
  allowStableGc?: boolean
}

/** 仅此对象持有待激活的本机安装根与范围；向远端发布的派生 ID 不写入该槽位。 */
export class SessionRecovery {
  private staged?: SnapshotInstallReady

  constructor(private readonly deps: RecoverySources, private readonly round: RecoveryRound) {
    if (deps.runtime.findBindingBySpace(round.space)?.lifecycleState === 'STAGING') {
      this.staged = readSnapshotInstallReady(deps.runtime.databaseHandle(), round.space) ?? undefined
    }
  }

  /** 新服务器或旧备份可能没有 LAN 上已压缩的前缀，只有 OWNER 可重新发布。 */
  async bootstrapServer(): Promise<void> {
    const { localAccountId, durableServer, space } = this.round
    if (!durableServer || localAccountId == null) return
    const { scope, state, auth, report } = this.deps
    await scope.refresh()
    const compacted = scope.enabled(state.getCoverage(space).stableGc)
    const available = mergeSyncCoverage(scope.coverage.snapshot, scope.coverage.retained)
    if (coverageDominates(available, compacted) || !auth.isOwner()) return
    await report()
    await this.publishLocal(localAccountId)
    await scope.refresh()
  }

  /** Genesis 缺少操作序号，初次加入不能仅凭连续前缀判定双方已有数据相同。 */
  async initial(): Promise<void> {
    const { channel, scope, runtime } = this.deps
    const { space, localAccountId } = this.round
    if (channel.kind !== 'paged' || localAccountId == null) return
    const resumed = await channel.snapshots.resumeMerge({ localAccountId, syncSpaceId: space, lanes: scope.lanes })
    if (resumed.staged) this.staged = resumed.staged
    const target = await channel.snapshots.latest(scope.lanes)
    if (target && channel.snapshots.hasUnobservedGenesis(target, runtime.snapshots.observedGenesisBaselinesByLane(space))) {
      await this.merge(channel.snapshots, target, localAccountId)
    } else if (!resumed.pushed) return
    await scope.refresh()
  }

  /** 处理对端截断：缺失快照时反向发布，有目标时安装确切目标或两端合并的本地预览。 */
  async baseline(): Promise<void> {
    const { channel, scope } = this.deps
    const { localAccountId } = this.round
    if (localAccountId == null) throw new Error('REBASE_UNSAFE: baseline recovery requires a local account')
    if (channel.kind === 'legacy') {
      const installed = await channel.snapshots.restore({ localAccountId, lanes: scope.lanes, ...this.actions() })
      if (installed) this.staged = installed
      return
    }
    const target = await channel.snapshots.latest(scope.lanes)
    if (target) await this.merge(channel.snapshots, target, localAccountId)
    else await this.publishLocal(localAccountId)
  }

  /** 保留既有显式回退发布条件，不把普通游标过期升级为强制快照。 */
  async afterRewind(): Promise<void> {
    if (!this.round.allowStableGc) return
    if (this.round.localAccountId == null || !this.deps.genesis) {
      throw new Error('REBASE_UNSAFE: Server rewind recovery requires local Snapshot context')
    }
    await this.publishLocal(this.round.localAccountId)
  }

  /** 调用者已确认向量覆盖并排空尾部；有未应用记录时维持安装围栏。 */
  async activate(): Promise<void> {
    if (!this.staged) return
    const { installer, scope } = this.deps
    const { localAccountId, now } = this.round
    if (localAccountId == null || !installer) throw new Error('REBASE_UNSAFE: Snapshot activation context is unavailable')
    // 尾部待决检查和绑定激活由安装器在同一事务中完成。
    const { channel } = this.deps
    const authorize = channel.kind === 'paged' ? () => channel.snapshots.authorizeActivation() : undefined
    const expected = this.staged
    const options = { now, pausedLanes: scope.paused, authorize }
    try {
      installer.activateAfterTail(localAccountId, expected, options)
    } catch (error) {
      // 旧单包未存作者且无本地分页证明时，在写锁外取得原签名。二次激活仍复核当前根、授权和尾部。
      if (!(error instanceof SnapshotAuthorEvidenceRequired) || channel.kind !== 'legacy') throw error
      await channel.snapshots.recoverAuthor(expected)
      installer.activateAfterTail(localAccountId, expected, options)
    }
  }

  /** 两端固定视图合并后先安装，尾部完成后才能激活。 */
  private async merge(paged: SyncPagedSessionSnapshots, target: SyncPagedSnapshotManifest, localAccountId: number): Promise<void> {
    await this.deps.report()
    const lanes = this.deps.scope.lanes
    const merged = await paged.mergeLocal({ localAccountId, syncSpaceId: this.round.space, lanes, target })
    this.staged = await paged.install(localAccountId, merged)
    await paged.publishMerge(merged)
  }

  /** 只有分页反向恢复执行本机安装，旧单包发布不覆盖原本待激活的 ID。 */
  private async publishLocal(localAccountId: number): Promise<void> {
    const { channel, scope } = this.deps
    const input = { localAccountId, lanes: scope.lanes, ...this.actions() }
    if (channel.kind === 'paged') {
      this.staged = await channel.snapshots.recover({ ...input, syncSpaceId: this.round.space })
    } else {
      await channel.snapshots.recover(input)
    }
  }

  /** 恢复判断必须依据尾部上传后的真实保留覆盖，不能复用协商时的向量。 */
  private actions(): RecoveryActions {
    const { auth, scope, push } = this.deps
    return {
      pushOperations: push,
      retained: async () => {
        await scope.refresh()
        return scope.enabled(scope.coverage.retained)
      },
      accept: (bundleId, coverage) => auth.accept(bundleId, coverage)
    }
  }
}
