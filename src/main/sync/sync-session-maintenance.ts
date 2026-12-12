import type { SyncReplicationLane } from '../../shared/sync-runtime'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import type { DesktopSyncStableGcCoordinator } from './sync-stable-gc-coordinator'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SnapshotChannel } from './sync-session-recovery'
import type { MaintenanceStatus } from './sync-session-progress'
import { maintenanceDue, recordMaintenance } from './sync-maintenance-schedule'
import { SyncKeyedWork } from './sync-keyed-work'

/** 基础客户端和扩展客户端可能分别消费不同范围的 GC 基线。 */
const CORE_LANES = new Set<SyncReplicationLane>(['CORE_META', 'LIBRARY', 'ARTICLE_STATE', 'CONFIG', 'AUTH'])

interface MaintenanceSources {
  runtime: SyncRuntimeRepository
  genesis?: DesktopGenesisSnapshotService
  gc?: Pick<DesktopSyncStableGcCoordinator, 'compact' | 'sweepUnreferencedBlobs'>
}

interface MaintenanceRound {
  space: string
  now: number
  localAccountId?: number
  automatic: boolean
  explicit: boolean
  supportsGc: boolean
  lanes: ReadonlySet<SyncReplicationLane>
  channel: SnapshotChannel
  isOwner(): boolean
  pushTail(): Promise<void>
  moreWork(): boolean
}

/** 本地维护只消费可导出目录；在线维护必须完成所有发布和本轮正文后才可压缩。 */
export class SessionMaintenance {
  private readonly online = new SyncKeyedWork()
  private readonly publishing = new Set<string>()
  constructor(private readonly sources: MaintenanceSources) {}

  /** 维护时钟与网络交付独立，不能在同空间在线晋升和提交之间提前压缩。 */
  local(space: string, now: number): void {
    const { runtime, genesis } = this.sources
    if (!genesis || this.publishing.has(space) || runtime.findBindingBySpace(space)?.lifecycleState !== 'ACTIVE') return
    const database = runtime.databaseHandle()
    const key = 'local:' + space
    if (!maintenanceDue(database, key, now)) return
    const baseline = runtime.findLatestExportableSnapshotBundle(space, 'GC_BASELINE')
    const roots = this.protectedRoots()
    if (baseline) roots.add(baseline.snapshotBundleId)
    genesis.pagedSnapshotStore.lifecycle.collect({ now, protected: roots })
    if (baseline && baseline.authStabilityCheckpointId === this.checkpoint(space)) {
      this.compactLocal(space, baseline.snapshotBundleId, now)
    }
    recordMaintenance(database, key, now)
  }

  /** 离线维护不能把他人发布的基线算作本地 OWNER 的可恢复证据。 */
  private compactLocal(space: string, bundle: string, now: number): void {
    const { runtime, gc } = this.sources
    const device = runtime.findDeviceIdentity()
    if (!device || !runtime.findActiveGrant(space, device.deviceId)?.isOwner) return
    if (!gc) throw new Error('LOCAL_MAINTENANCE_UNAVAILABLE: stable baseline needs a compactor')
    gc.compact(bundle, now)
  }

  /** 仅串行同空间维护，前一端点失败不会阻止下一端点尝试；资格在真正入场后复核。 */
  async finish(round: MaintenanceRound): Promise<MaintenanceStatus> {
    if (round.moreWork() || (!round.explicit && !round.automatic)) return 'UP_TO_DATE'
    return this.online.run(round.space, async () => {
      this.publishing.add(round.space)
      try {
        return await this.run(round)
      } finally {
        this.publishing.delete(round.space)
      }
    })
  }

  /** 无角色、无稳定证明或不支持该范围时不占用发布机会；晋升失败保留原异常。 */
  private async run(round: MaintenanceRound): Promise<MaintenanceStatus> {
    const { space, now, explicit } = round
    const { runtime, genesis } = this.sources
    if (!genesis) return 'UP_TO_DATE'
    const database = runtime.databaseHandle()
    const due = round.automatic && !round.moreWork() && maintenanceDue(database, space, now)
    if (!due && !explicit) return 'UP_TO_DATE'
    if (due) this.collect(round, genesis)
    if (!round.isOwner()) return 'AUTH_STABILITY_PENDING'
    return this.publishIfEligible(round, genesis, due)
  }

  /** 缺少任一核心域不能发布；只有完整范围和正文都已提交后才允许压缩和推进时钟。 */
  private async publishIfEligible(round: MaintenanceRound, genesis: DesktopGenesisSnapshotService,
    due: boolean): Promise<MaintenanceStatus> {
    const { gc, runtime } = this.sources
    if (!gc || round.localAccountId == null || !round.supportsGc) return 'UP_TO_DATE'
    if (![...CORE_LANES].every(lane => round.lanes.has(lane))) return 'UP_TO_DATE'
    if (!this.checkpoint(round.space)) return 'AUTH_STABILITY_PENDING'
    const published = await this.publish(round, genesis, round.localAccountId)
    if (!published) return 'AUTH_STABILITY_PENDING'
    gc.compact(published, round.now)
    const device = runtime.findDeviceIdentity()
    if (device) gc.sweepUnreferencedBlobs(round.space, device.deviceId, round.now)
    if (due) recordMaintenance(runtime.databaseHandle(), round.space, round.now)
    return 'UP_TO_DATE'
  }

  /** 固定工作视图后补推 cut 之外的日志，并按补推后的最新证明依次发布两个范围。 */
  private async publish(round: MaintenanceRound, genesis: DesktopGenesisSnapshotService,
    localAccountId: number): Promise<string | undefined> {
    const { channel, space, now, lanes } = round
    const working = channel.kind === 'paged'
      ? await genesis.runPagedAsync({ localAccountId, syncSpaceId: space, now })
      : genesis.run(localAccountId, space, undefined, now)
    await round.pushTail()
    const checkpointId = this.checkpoint(space)
    if (!checkpointId || !round.isOwner() || round.moreWork()) return
    const snapshotBundleId = working.snapshotBundleId
    // 同一 cut 的核心范围和完整范围分别晋升，不允许用核心成功掩盖完整范围失败。
    const publishScope = async (selectedLanes: ReadonlySet<SyncReplicationLane>): Promise<string> => {
      const bundle = channel.kind === 'paged'
        ? genesis.promotePaged({ snapshotBundleId, selectedLanes, snapshotClass: 'GC_BASELINE', checkpointId, now })
        : genesis.promoteToGcBaselinePersisted(snapshotBundleId, checkpointId, now, selectedLanes)
      return channel.snapshots.push(bundle, selectedLanes)
    }
    if (lanes.size > CORE_LANES.size) await publishScope(CORE_LANES)
    const published = await publishScope(lanes)
    // 正文索引直到最后一次分页发布才完整，消费失败必须阻止本轮压缩。
    if (channel.kind === 'paged') await channel.snapshots.flushLazyBlobs()
    return published
  }

  /** 非 OWNER 也需要回收过期页，单独记录收集成功，不让其抢占 OWNER 的在线发布。 */
  private collect(round: MaintenanceRound, genesis: DesktopGenesisSnapshotService): void {
    const { runtime } = this.sources
    const database = runtime.databaseHandle()
    const key = 'collection:' + round.space
    if (!maintenanceDue(database, key, round.now)) return
    const roots = this.protectedRoots()
    const active = round.localAccountId == null ? null : runtime.findBinding(round.localAccountId)?.genesisSessionId
    const session = active ? runtime.findGenesisSession(active) : null
    if (session) roots.add('snapshot:' + session.genesisBaselineId)
    genesis.pagedSnapshotStore.lifecycle.collect({ now: round.now, protected: roots })
    recordMaintenance(database, key, round.now)
  }

  /** 生命周期回收跨空间扫描，所有未决恢复依赖都要保留。 */
  private protectedRoots(): Set<string> {
    const rows = this.sources.runtime.databaseHandle().prepare('SELECT target_snapshot_bundle_id FROM sync_recovery_capsule').all()
    return new Set(rows.map(row => String(row.target_snapshot_bundle_id)))
  }

  /** 只使用当前账本末尾最近的稳定证明，旧证明不能替代新前缀。 */
  private checkpoint(space: string): string | undefined {
    return this.sources.runtime.listAuthObjects(space).filter(row => row.objectType === 'AUTH_STABILITY_CHECKPOINT').at(-1)?.authObjectId
  }
}
