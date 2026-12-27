import type { SyncSnapshotLanePages } from '../../shared/sync-paged-snapshot'

/** 分页格式只接受一个真实 lane 的规范 frontier 行，不沿用历史短期对象格式。 */
export function decodePagedFrontier(lane: SyncSnapshotLanePages): Readonly<Record<string, number>> {
  const actors = laneActors(lane)
  for (const [actor, prefix] of Object.entries(actors)) {
    if (!actor.trim() || typeof prefix !== 'number' || !Number.isSafeInteger(prefix) || prefix < 0) fail()
  }
  return actors as Readonly<Record<string, number>>
}

/** 先核对唯一行的域身份，再把该行的前缀表交给逐项校验。 */
function laneActors(lane: SyncSnapshotLanePages): Record<string, unknown> {
  const rows: unknown = JSON.parse(lane.frontierJson)
  if (!Array.isArray(rows) || rows.length !== 1) fail()
  const row = rows[0]
  if (!row || typeof row !== 'object' || row.replicationLaneId !== lane.replicationLaneId ||
    !row.actorFrontiers || typeof row.actorFrontiers !== 'object' || Array.isArray(row.actorFrontiers)) fail()
  return row.actorFrontiers
}

/** 输入不完整或重复 lane 时拒绝，不能由 associate/覆盖赋值掩盖冲突。 */
function fail(): never { throw new Error('SNAPSHOT_CORRUPTED: invalid paged Snapshot logical frontier') }
