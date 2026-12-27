import { coveragePrefix, type SyncCoverage, type SyncDot } from '../../shared/sync-protocol'

/** 仅显式依赖必须已应用；无关域暂停不妨碍当前操作。 */
export function dependenciesSatisfied(raw: string, applied: SyncCoverage): boolean {
  try {
    const dots: unknown = JSON.parse(raw)
    return Array.isArray(dots) && dots.every((dot: unknown) => isDependencyDot(dot) &&
      coveragePrefix(applied, dot.replicationLaneId, dot.actorIncarnationId) >= dot.sequence)
  } catch {
    // 损坏的依赖声明不得按空依赖放行。
    return false
  }
}

/** 只接受有明确写者、域和正整数序号的依赖 Dot。 */
function isDependencyDot(dot: unknown): dot is SyncDot {
  if (!dot || typeof dot !== 'object') return false
  const value = dot as Record<string, unknown>
  return typeof value.actorIncarnationId === 'string' && value.actorIncarnationId.trim().length > 0 &&
    typeof value.replicationLaneId === 'string' && value.replicationLaneId.trim().length > 0 &&
    typeof value.sequence === 'number' && Number.isSafeInteger(value.sequence) && value.sequence > 0
}
