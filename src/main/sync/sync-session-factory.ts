import type { SyncEndpointSession } from '../../shared/sync-protocol'
import type { DesktopOperationBuilder } from './sync-operation-builder'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import type { DesktopSyncStableGcCoordinator } from './sync-stable-gc-coordinator'
import type { PagedSessionSnapshotDependencies, SyncPagedSessionSnapshots } from './sync-paged-session-snapshots'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { SyncLocalLanePolicy } from './sync-local-lane-policy'
import { SessionAuth } from './sync-session-auth'
import { SessionBlobs } from './sync-session-blobs'
import { SessionBlobIO, type BlobSources } from './sync-session-blob-io'
import { SessionInbox } from './sync-session-inbox'
import { LegacySessionSnapshots } from './sync-session-legacy-snapshots'
import { RoundProgress, type SyncSessionRunOptions } from './sync-session-progress'
import { SessionPush } from './sync-session-push'
import { SessionPull } from './sync-session-pull'
import { SessionRecovery, type SnapshotChannel } from './sync-session-recovery'
import { laneIsEnabled, type Contract, type SessionScope } from './sync-session-scope'

/** 应用组合根提供持久依赖，测试或不支持某项能力的端点无需构造无关服务。 */
export interface SessionSources {
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  builder: DesktopOperationBuilder
  signer: DesktopSyncOperationSigner
  apply: SyncApplyCoordinator
  installer?: DesktopSnapshotInstallService
  genesis?: DesktopGenesisSnapshotService
  gc?: DesktopSyncStableGcCoordinator
  blobs?: Omit<BlobSources, 'state'>
  reconcileExternalConfig?(space: string): void
  createPagedSnapshots?(deps: Omit<PagedSessionSnapshotDependencies, 'transfer'>): SyncPagedSessionSnapshots
}

export interface Connection {
  session: SyncEndpointSession
  contract: Contract
  now: number
  options: SyncSessionRunOptions
}

/** 组合根集中创建依赖；阶段之间仅传递本阶段所需的接口，不传递协调器或共享可变上下文。 */
export class SessionFactory {
  private readonly ledger: DesktopAuthLedgerService
  private readonly blobState: DesktopSyncBlobStateService
  readonly policy: SyncLocalLanePolicy

  constructor(private readonly sources: SessionSources) {
    const { runtime, state, apply } = sources
    this.ledger = new DesktopAuthLedgerService(runtime, state, apply)
    this.blobState = new DesktopSyncBlobStateService(runtime.databaseHandle())
    this.policy = new SyncLocalLanePolicy(runtime.databaseHandle())
  }

  /** 授权与预检不依赖尚未读取的远端向量。 */
  preflight(connection: Connection) {
    const { runtime, state, signer, apply } = this.sources
    const { contract, session, now, options } = connection
    const { syncSpaceId: space, remoteDeviceId, paged, limits } = contract
    const progress = new RoundProgress(remoteDeviceId, options.onProgress)
    const auth = new SessionAuth({ runtime, state, signer, ledger: this.ledger }, session, { space, now, remoteDeviceId, paged })
    const inbox = new SessionInbox({ snapshots: runtime.snapshots, state, apply, progress }, { space, now, limits })
    return { progress, auth, inbox }
  }

  /** 一个会话一个正文队列和一个传输通道，端点历史回退后仍沿用同轮流量统计。 */
  exchange(connection: Connection, scope: SessionScope, preflight: ReturnType<SessionFactory['preflight']>) {
    const { runtime, state, builder, signer, apply, genesis, installer } = this.sources
    const { session, contract, now, options } = connection
    const { progress, auth, inbox } = preflight
    const { syncSpaceId: space, limits, capabilities } = contract
    const { localAccountId, allowStableGc, durableServer, endpointId, resolvePeerKey } = options
    const local = { ...this.sources.blobs, state: this.blobState }
    const io = new SessionBlobIO(local, {
      space, now, session, capabilities, scope, progress, chunkBytes: limits.maxBlobChunkBytes,
      write: work => runtime.writeTransaction(work),
      authorize: lanes => {
        auth.requireActive()
        const policy = this.policy.read(space)
        if (lanes.some(lane => !laneIsEnabled(policy, lane) || !laneIsEnabled(scope.policy, lane))) {
          throw new Error('LANE_POLICY_BLOCKED: Blob owner lane changed during transfer')
        }
      }
    })
    const blobs = new SessionBlobs(io, local.business, scope)
    const push = new SessionPush({ runtime, builder, signer, auth, progress, scope, session,
      upload: operations => blobs.operations('send', operations) }, { space, now, limits })
    const pull = new SessionPull({ state, runtime, apply, session, scope, auth, inbox, blobs, progress },
      { space, now, limits, endpointId, resolvePeerKey })
    // 共享同一套进度事实，恢复阶段不持有运行历史对象。
    const report = () => progress.stage('SYNCING_SNAPSHOT')
    const channel = this.channel(connection, scope, { auth, blobs, report })
    const recovery = new SessionRecovery({ runtime, state, installer, genesis, scope, auth, channel,
      push: () => push.send(), report }, { space, now, localAccountId, allowStableGc, durableServer })
    return { blobs, io, push, pull, channel, recovery }
  }

  /** LAN 只构造分页通道；每次使用分页清单前重验本机策略和成员授权。 */
  private channel(connection: Connection, scope: SessionScope, services: {
    auth: SessionAuth; blobs: SessionBlobs; report(): Promise<void>
  }): SnapshotChannel {
    const { runtime, genesis, installer, createPagedSnapshots } = this.sources
    const { session, contract, now } = connection
    const { syncSpaceId: space, capabilities, remoteDeviceId: peer } = contract
    const { auth, blobs, report } = services
    if (!contract.paged) {
      const snapshots = new LegacySessionSnapshots({ runtime, genesis, installer, session, blobs, peer, report },
        { space, now, streaming: capabilities.streamingSnapshots === true,
          acceptsRecovery: capabilities.snapshotClasses.includes('BOOTSTRAP_RECOVERY') })
      return { kind: 'legacy', snapshots }
    }
    if (!genesis || !installer || !createPagedSnapshots) {
      throw new Error('SNAPSHOT_INCOMPATIBLE: formal paged LAN dependencies are unavailable')
    }
    const lanes = scope.lanes
    const snapshots = createPagedSnapshots({
      runtime, genesis, installer, session, peer, now,
      authorize: () => {
        auth.requireActive()
        const local = this.policy.read(space)
        const current = scope.lanes
        if (current.size !== lanes.size || [...lanes].some(lane => !laneIsEnabled(local, lane) || !current.has(lane))) {
          throw new Error('LANE_POLICY_BLOCKED: selected paged scope changed during transfer')
        }
      },
      // 分页正文延迟到安装后处理，此时要回填真实文章而不只是保存文件。
      fetchBlobs: index => blobs.snapshot(index.replicationLaneId === 'ARTICLE_STATE' ? 'materialize' : 'receive', space, index),
      uploadBlobs: index => blobs.snapshot('send', space, index)
    })
    return { kind: 'paged', snapshots }
  }
}
