import type { AppliedInboxScope } from './sync-inbox-applied-batch'
import type { DatabaseSync } from 'node:sqlite'

/** 前缀类别分别推进，Processed 包含终态拒绝但 Applied 只包含真实业务提交。 */
const PREFIX_RULES = {
  received: { column: 'received_prefix', accepts: (_state: string) => true },
  retained: { column: 'retained_prefix', accepts: (state: string) => state !== 'REJECTED' },
  applied: { column: 'applied_prefix', accepts: (state: string) => state === 'APPLIED' },
  processed: { column: 'processed_prefix', accepts: (state: string) => state === 'APPLIED' || state === 'REJECTED' }
} as const
interface Scope extends AppliedInboxScope { kind: keyof typeof PREFIX_RULES; firstRejected?: number }

/** 快照与恢复日志只能补齐未留存的合法历史，不能越过本地已终态拒绝的 Dot。稳定前缀不回退。 */
export function acceptedPrefix(database: DatabaseSync, scope: AppliedInboxScope,
  range: { after: number; through: number }): number {
  if (range.through <= range.after) return range.through
  const rejected = database.prepare(`SELECT sequence FROM sync_inbox_operation
    WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?
      AND sequence>? AND sequence<=? AND state='REJECTED' ORDER BY sequence LIMIT 1`)
    .get(scope.space, scope.lane, scope.actor, range.after, range.through)
  return rejected ? Number(rejected.sequence) - 1 : range.through
}

/** 拒绝截断 Applied 和 Retained；Received 和 Processed 仍可越过终态拒绝。 */
function startPrefix(database: DatabaseSync, scope: Scope, previous: { persisted: number; snapshot: number; stable: number }): number {
  const { persisted, snapshot, stable } = previous
  if (scope.kind === 'retained') {
    // 旧安装日志也可能恢复了拒绝前的 Retained；快照本身不能为原日志补位。
    if (scope.firstRejected == null) return persisted
    return Math.min(persisted, Math.max(stable, scope.firstRejected - 1))
  }
  const through = Math.max(persisted, snapshot, stable)
  if (scope.kind !== 'applied') return through
  // 只有旧库的持久前缀已越过拒绝点时才回查稳定线后的历史；正常推进只查增量区间。
  const stale = scope.firstRejected != null && persisted >= scope.firstRejected
  return acceptedPrefix(database, scope, { after: stale ? stable : Math.max(persisted, stable), through })
}

/** 从持久前缀+1读取轻量游标，在第一个缺口/未满足状态处停止，不读取历史 payload。 */
export function contiguousPrefix(database: DatabaseSync, scope: Scope): number {
  const rule = PREFIX_RULES[scope.kind]
  const previous = database.prepare(`SELECT ${rule.column} AS prefix,snapshot_prefix,stable_gc_prefix FROM sync_coverage
    WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?`)
    .get(scope.space, scope.lane, scope.actor) ?? { prefix: 0, snapshot_prefix: 0, stable_gc_prefix: 0 }
  let prefix = startPrefix(database, scope, {
    persisted: Number(previous.prefix), snapshot: Number(previous.snapshot_prefix), stable: Number(previous.stable_gc_prefix)
  })
  const rows = database.prepare(`SELECT sequence,state FROM sync_inbox_operation
    WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=? AND sequence>? ORDER BY sequence`)
    .iterate(scope.space, scope.lane, scope.actor, prefix)
  for (const row of rows) {
    if (Number(row.sequence) !== prefix + 1 || !rule.accepts(String(row.state))) break
    prefix++
  }
  if (scope.kind === 'processed') database.prepare(`UPDATE sync_coverage SET processed_prefix=?
    WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?`).run(prefix, scope.space, scope.lane, scope.actor)
  return prefix
}
