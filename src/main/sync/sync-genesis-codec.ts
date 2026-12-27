import type { SyncReplicationLane } from '../../shared/sync-runtime'
import { canonicalJson } from './sync-operation-canonicalizer'

export interface SyncGenesisFrontierRow {
  replicationLaneId: string
  actorFrontiers: Record<string, number>
}

/** Canonical frontier encoding shared with the Android Genesis Snapshot wire shape. */
export function encodeGenesisFrontiers(frontiers: Record<string, Record<string, number>>): string {
  const rows: SyncGenesisFrontierRow[] = Object.keys(frontiers).sort().map((replicationLaneId) => ({
    replicationLaneId,
    actorFrontiers: Object.fromEntries(Object.entries(frontiers[replicationLaneId] ?? {}).sort(([left], [right]) => compareUtf16(left, right)))
  }))
  return canonicalJson(JSON.stringify(rows))
}

/** 规范行与 Desktop v16 的历史对象分别解码，旧版本中断的 Genesis 仍可续作。 */
export function decodeGenesisFrontiers(value: string): Record<SyncReplicationLane, Record<string, number>> {
  const parsed = JSON.parse(value) as unknown
  if (Array.isArray(parsed)) return decodeFrontierRows(parsed)
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid Genesis frontier encoding')
  const result: Record<string, Record<string, number>> = {}
  for (const [lane, actors] of Object.entries(parsed as Record<string, unknown>)) {
    if (!actors || typeof actors !== 'object' || Array.isArray(actors)) throw new Error(`Invalid Genesis frontier for ${lane}`)
    result[lane] = validateActorFrontiers(actors as Record<string, unknown>)
  }
  return result as Record<SyncReplicationLane, Record<string, number>>
}

/** 按原始顺序逐行校验，先报告当前行的前缀错误，再处理下一行。 */
function decodeFrontierRows(rows: SyncGenesisFrontierRow[]): Record<SyncReplicationLane, Record<string, number>> {
  const result: Record<string, Record<string, number>> = {}
  for (const row of rows) {
    if (!row || typeof row.replicationLaneId !== 'string' || !row.actorFrontiers || typeof row.actorFrontiers !== 'object') {
      throw new Error('Invalid Genesis frontier row')
    }
    result[row.replicationLaneId] = validateActorFrontiers(row.actorFrontiers)
  }
  return result as Record<SyncReplicationLane, Record<string, number>>
}

/** 仅接受两端可精确表示的非负连续前缀。 */
function validateActorFrontiers(value: Record<string, unknown>): Record<string, number> {
  const result: Record<string, number> = {}
  for (const [actor, prefix] of Object.entries(value)) {
    if (typeof prefix !== 'number' || !Number.isSafeInteger(prefix) || prefix < 0) {
      throw new Error(`Invalid Genesis frontier prefix for ${actor}`)
    }
    result[actor] = prefix
  }
  return result
}

function compareUtf16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
