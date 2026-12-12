import type { SyncEndpointSession } from '../../shared/sync-protocol'
import { SyncKeyedWork } from './sync-keyed-work'
import { SessionFactory, type Connection, type SessionSources } from './sync-session-factory'
import { SessionMaintenance } from './sync-session-maintenance'
import type { SyncSessionRunOptions, SyncSessionRunResult } from './sync-session-progress'
import { resumePagedInstall } from './sync-paged-install-recovery'
import { withRelease } from './sync-session-release'
import { negotiate, SessionScope } from './sync-session-scope'

export type { SyncSessionRunOptions, SyncSessionRunResult } from './sync-session-progress'

/** 协调器只决定阶段顺序与资源生存期，运行历史和连接关闭仍属于出站任务。 */
export class SyncSessionCoordinator {
  private readonly peers = new SyncKeyedWork<string | SyncEndpointSession>()
  private readonly factory: SessionFactory
  private readonly maintenance: SessionMaintenance

  constructor(private readonly sources: SessionSources) {
    this.factory = new SessionFactory(sources)
    this.maintenance = new SessionMaintenance(sources)
  }

  /** 同一空间与端点串行，未持久化的会话按连接对象隔离。 */
  run(space: string, session: SyncEndpointSession, options: SyncSessionRunOptions): Promise<SyncSessionRunResult> {
    const key = options.endpointId ? JSON.stringify([space, options.endpointId]) : session
    return this.peers.run(key, () => this.start(space, session, options))
  }

  /** 离线维护不发起网络会话。 */
  maintainLocal(space: string, now = Date.now()): void {
    this.maintenance.local(space, now)
  }

  /** 先完成身份和授权握手，再恢复未完成的跨库安装，最后才允许普通业务应用。 */
  private async start(space: string, session: SyncEndpointSession, options: SyncSessionRunOptions): Promise<SyncSessionRunResult> {
    const now = options.now ?? Date.now()
    const contract = await negotiate(session, options, { space, policy: this.factory.policy.read(space),
      deviceId: () => this.sources.runtime.findDeviceIdentity()?.deviceId })
    const connection = { session, options, contract, now }
    const preflight = this.factory.preflight(connection)
    const { auth, inbox, progress } = preflight
    await progress.stage('AUTHORIZING')
    await auth.exchange()
    const scope = await SessionScope.read(session, contract)
    if (contract.paged) {
      auth.requireActive()
      const { runtime, state, installer, genesis } = this.sources
      await resumePagedInstall({ runtime, state, jobs: installer?.snapshotJobs, store: genesis?.pagedSnapshotStore,
        policy: this.factory.policy }, { space, now, session: { account: options.localAccountId, peer: contract.remoteDeviceId, lanes: scope.lanes } })
    }
    inbox.drain(contract.policy)
    this.sources.reconcileExternalConfig?.(space)
    await progress.stage('PREPARING')
    const exchange = this.factory.exchange(connection, scope, preflight)
    const { channel } = exchange
    return withRelease(
      () => this.synchronize({ connection, scope, preflight }, exchange),
      () => { if (channel.kind === 'paged') channel.snapshots.close() }
    )
  }

  /** 同轮完成日志、恢复、尾部和正文，再由维护阶段决定是否晋升并发布稳定基线。 */
  private async synchronize(round: {
    connection: Connection; scope: SessionScope; preflight: ReturnType<SessionFactory['preflight']>
  }, exchange: ReturnType<SessionFactory['exchange']>): Promise<SyncSessionRunResult> {
    const { connection: { contract, options, now }, scope, preflight: { progress, inbox, auth } } = round
    const { push, pull, recovery, channel, blobs, io } = exchange
    await push.send()
    await recovery.bootstrapServer()
    await pull.prepare()
    await recovery.initial()
    await pull.receive({
      baseline: () => recovery.baseline(), afterRewind: () => recovery.afterRewind(), push: () => push.send()
    })
    if (!progress.moreWork) recovery.activate()

    // 先完成普通同步的正文，不能把可选缺件混同为 GC 发布的成功回执。
    await blobs.flush('send')
    if (channel.kind === 'paged') await channel.snapshots.flushLazyBlobs()
    await blobs.flush('receive')
    inbox.drain(scope.policy)
    await io.refill(contract.limits.maxOperations)
    await progress.stage('FINALIZING')

    const maintenanceStatus = await this.maintenance.finish({
      space: contract.syncSpaceId, now, localAccountId: options.localAccountId,
      automatic: options.automaticMaintenance === true, explicit: options.allowStableGc === true,
      supportsGc: contract.capabilities.snapshotClasses.includes('GC_BASELINE'), lanes: scope.lanes, channel,
      isOwner: () => auth.isOwner(), moreWork: () => progress.moreWork,
      // 捕获会形成新的尾部，快照提交前先补推日志、最新证明及其可延迟引用。
      pushTail: async () => {
        await push.send()
        await auth.checkpoint()
        await blobs.flush('send')
      }
    })
    return progress.result(contract.capabilities, scope.policy, maintenanceStatus)
  }
}
