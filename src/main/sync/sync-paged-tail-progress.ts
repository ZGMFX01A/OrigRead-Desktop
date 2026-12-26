import type { DatabaseSync } from 'node:sqlite'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import { mergeSyncCoverage, type SyncCoverage, type SyncCoverageVector } from '../../shared/sync-protocol'
import type { AppliedInboxScope } from './sync-inbox-applied-batch'
import { acceptedPrefix } from './sync-coverage-progress'
import { initialTailProgress } from './sync-snapshot-install-coverage'
import { snapshotCheckpoint } from './sync-snapshot-execution'
import type { SyncStateRepository } from './sync-state-repository'

interface TailStore { database: DatabaseSync; state: SyncStateRepository }

/** 拒绝是终态，清除尚需重放的义务而非伪造 replayed。拒绝前保存的 Applied/Retained 也必须重算。 */
export function dropRejectedTail(store: TailStore, manifest: SyncPagedSnapshotManifest): void {
  const { database, state } = store
  const rejected = database.prepare(`SELECT t.replication_lane_id,t.actor_incarnation_id,MIN(t.sequence) AS first_rejected
    FROM sync_paged_snapshot_tail t JOIN sync_inbox_operation i ON i.operation_id=t.operation_id
    WHERE t.snapshot_bundle_id=? AND t.replay_required=1 AND i.sync_space_id=? AND i.state='REJECTED'
    GROUP BY t.replication_lane_id,t.actor_incarnation_id`).all(manifest.snapshotBundleId, manifest.syncSpaceId)
  if (!rejected.length) return
  database.prepare(`UPDATE sync_paged_snapshot_tail AS t SET replay_required=0
    WHERE t.snapshot_bundle_id=? AND t.replay_required=1 AND EXISTS(
      SELECT 1 FROM sync_inbox_operation i WHERE i.operation_id=t.operation_id AND i.sync_space_id=? AND i.state='REJECTED')`)
    .run(manifest.snapshotBundleId, manifest.syncSpaceId)
  for (const row of rejected) {
    snapshotCheckpoint()
    const scope = { space: manifest.syncSpaceId, lane: String(row.replication_lane_id), actor: String(row.actor_incarnation_id) }
    state.recalculateAppliedCoverage(scope, Number(row.first_rejected))
  }
}

/** 序号间隙只能由同一作者流的持久终态拒绝填补。缺失或尚未决议的操作都不能凭空跳过。 */
export function rejectedRange(database: DatabaseSync, scope: AppliedInboxScope,
  range: { after: number; through: number }): boolean {
  const row = database.prepare(`SELECT count(*) AS rejected FROM sync_inbox_operation
    WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=? AND sequence>? AND sequence<=?
      AND state='REJECTED'`).get(scope.space, scope.lane, scope.actor, range.after, range.through)
  return Number(row!.rejected) === range.through - range.after
}

/** 旧 journal 的应用和保留前缀可能跨过后来的拒绝；真正未拒绝的日志仍须可重建。 */
export function requireTailCoverage(database: DatabaseSync, manifest: SyncPagedSnapshotManifest,
  input: { previous: SyncCoverageVector; ends: SyncCoverage }): void {
  const { previous, ends } = input
  const requested = mergeSyncCoverage(previous.retained, previous.applied)
  for (const lane of manifest.lanes.map(value => value.replicationLaneId)) {
    for (const [actor, through] of Object.entries(requested[lane] ?? {})) {
      const needed = acceptedPrefix(database, { space: manifest.syncSpaceId, lane, actor },
        { after: previous.stableGc[lane]?.[actor] ?? 0, through })
      if ((ends[lane]?.[actor] ?? manifest.coverage[lane]?.[actor] ?? 0) < needed) {
        throw new Error(`REBASE_UNSAFE: retained tail cannot reconstruct ${lane}/${actor}=${needed}`)
      }
    }
  }
}

/** 重启时数值游标允许跨过终态拒绝，但跨作者依赖只能读取拒绝点之前连续应用的前缀。 */
export function tailProgress(database: DatabaseSync, manifest: SyncPagedSnapshotManifest, previous: SyncCoverageVector) {
  const selected = new Set(manifest.lanes.map(lane => lane.replicationLaneId))
  const processed = initialTailProgress(selected, manifest.coverage, previous.applied)
  for (const row of database.prepare(`SELECT replication_lane_id,actor_incarnation_id,MAX(sequence) AS sequence
    FROM sync_paged_snapshot_tail WHERE snapshot_bundle_id=? AND replayed=1
    GROUP BY replication_lane_id,actor_incarnation_id`).iterate(manifest.snapshotBundleId)) {
    snapshotCheckpoint()
    const lane = String(row.replication_lane_id), actor = String(row.actor_incarnation_id)
    processed[lane] ??= {}
    processed[lane]![actor] = Math.max(processed[lane]![actor] ?? 0, Number(row.sequence))
  }
  const applied: SyncCoverage = {}
  for (const [lane, actors] of Object.entries(processed)) {
    applied[lane] = {}
    for (const [actor, through] of Object.entries(actors)) {
      applied[lane]![actor] = acceptedPrefix(database, { space: manifest.syncSpaceId, lane, actor },
        { after: previous.stableGc[lane]?.[actor] ?? 0, through })
    }
  }
  return { processed, applied }
}
