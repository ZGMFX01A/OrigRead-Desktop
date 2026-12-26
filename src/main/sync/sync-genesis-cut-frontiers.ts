import type { DatabaseSync } from 'node:sqlite'
import type { DesktopGenesisCut } from './sync-runtime-coordinator'
import { SYNC_REPLICATION_LANES, type SyncReplicationLane } from '../../shared/sync-runtime'
import { snapshotCheckpoint } from './sync-snapshot-execution'

/** 同一读视图内合并两种独立证据：远端仅取已应用前缀，本地只认在本空间登记过的写者（含已退休）。 */
export function readGenesisFrontiers(database: DatabaseSync, space: string): DesktopGenesisCut['laneFrontiers'] {
  const rows = database.prepare(`SELECT replication_lane_id,actor_incarnation_id,applied_prefix AS prefix
    FROM sync_coverage WHERE sync_space_id=? AND applied_prefix>0
    UNION ALL
    SELECT w.replication_lane_id,w.actor_incarnation_id,w.last_sequence AS prefix
    FROM sync_lane_writer_state w JOIN sync_actor_incarnation a
      ON a.sync_space_id=w.sync_space_id AND a.actor_incarnation_id=w.actor_incarnation_id
    WHERE w.sync_space_id=? AND w.last_sequence>0`).iterate(space, space)
  // 只发布已协商的六个域；空域也必须参与规范化编码。逐行合并，不为每个作者重复查询。
  const lanes = new Map<string, Record<string, number>>(SYNC_REPLICATION_LANES.map(lane => [lane, Object.create(null)] as const))
  for (const row of rows) {
    const frontier = lanes.get(String(row.replication_lane_id))
    if (!frontier) continue
    const actor = String(row.actor_incarnation_id)
    frontier[actor] = Math.max(frontier[actor] ?? 0, Number(row.prefix))
  }
  return Object.fromEntries(lanes) as DesktopGenesisCut['laneFrontiers']
}

/** 固定 cut 的前沿核对只读取真实 APPLIED 操作的 Dot，不展开操作和 Inbox 正文。 */
export function requireGenesisCutFrontiers(input: { database: DatabaseSync; cut: DesktopGenesisCut }): void {
  const rows = input.database.prepare(`SELECT o.replication_lane_id,o.actor_incarnation_id,o.sequence
    FROM sync_operation_log o JOIN sync_inbox_operation i ON i.operation_id=o.operation_id
    WHERE o.sync_space_id=? AND i.state='APPLIED'
    ORDER BY o.replication_lane_id,o.actor_incarnation_id,o.sequence`).iterate(input.cut.syncSpaceId)
  for (const row of rows) {
    snapshotCheckpoint()
    const lane = String(row.replication_lane_id) as SyncReplicationLane, actor = String(row.actor_incarnation_id)
    const frontier = input.cut.laneFrontiers[lane]?.[actor] ?? 0
    if (Number(row.sequence) > frontier) throw new Error(
      `REBASE_UNSAFE: Snapshot materialized state contains applied Operation ${lane}/${actor}/${row.sequence} beyond declared cut frontier ${frontier}`)
  }
}
