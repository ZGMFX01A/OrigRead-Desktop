import { createHash } from 'node:crypto'
import type { SyncReplicationLane } from '../../shared/sync-runtime'
import { coveragePrefix, type SyncCoverage, type SyncDot } from '../../shared/sync-protocol'

export type SyncVersionSource = 'GENESIS' | 'OPERATION'
export type SyncGenesisMergePolicy = 'DETERMINISTIC' | 'READ_WINS' | 'STARRED_WINS' | 'SET_WINS'

export interface SyncFieldCandidate {
  versionToken: string
  valueJson: string
  source?: SyncVersionSource
  causalContext?: SyncCoverage
  observedGenesisBaselinesByLane?: Record<string, string[]>
  logicalClock?: number
}

export class SyncGenesisVersionCollisionError extends Error {}

/** Genesis V1 依次包含版本、基线、域、实体、字段和摘要。 */
export const GENESIS_TOKEN_PARTS = 6
/** Operation V1 只包含版本及 Dot 三项。 */
const OPERATION_TOKEN_PARTS = 4

/** 非法 Dot 无法作为因果观察证据，保留原本的空值语义。 */
export function parseOperationVersionToken(token: string): SyncDot | null {
  if (!token.startsWith('OPERATION_V1|')) return null
  const parts = token.split('|')
  if (parts.length !== OPERATION_TOKEN_PARTS) return null
  const actorIncarnationId = parts[1]!
  const replicationLaneId = parts[2]!
  const sequence = Number(parts[3])
  if (!actorIncarnationId.trim() || !replicationLaneId.trim() || !/^[0-9]+$/.test(parts[3]!) || !Number.isSafeInteger(sequence) || sequence <= 0) return null
  return { actorIncarnationId, replicationLaneId, sequence }
}

/**
 * 判断 candidateA 是否因果上严格先于 candidateB (A happens-before B)
 */
export function happensBefore(candidateA: SyncFieldCandidate, candidateB: SyncFieldCandidate): boolean {
  const sourceA = candidateA.source ?? SyncVersionToken.source(candidateA.versionToken)
  const sourceB = candidateB.source ?? SyncVersionToken.source(candidateB.versionToken)

  // Genesis 本身从不证明观察过其他候选；操作也须明确记录观察过的基线。
  if (sourceB !== 'OPERATION') return false
  if (sourceA === 'GENESIS') {
    const parts = candidateA.versionToken.split('|')
    return parts.length === GENESIS_TOKEN_PARTS &&
      (candidateB.observedGenesisBaselinesByLane?.[parts[2]!] ?? []).includes(parts[1]!)
  }
  return sourceA === 'OPERATION' && observesOperation(candidateA, candidateB)
}

/** 同一写者同域按序号推断观察；其他情况须由后者的因果前缀证明。 */
function observesOperation(earlier: SyncFieldCandidate, observer: SyncFieldCandidate): boolean {
  const dot = parseOperationVersionToken(earlier.versionToken)
  if (!dot) return false
  const next = parseOperationVersionToken(observer.versionToken)
  if (next && dot.actorIncarnationId === next.actorIncarnationId &&
    dot.replicationLaneId === next.replicationLaneId && dot.sequence < next.sequence) return true
  if (!observer.causalContext) return false
  return coveragePrefix(observer.causalContext, dot.replicationLaneId, dot.actorIncarnationId) >= dot.sequence
}

/** 字段版本沿用两端共用的 V1 编码。 */
export const SyncVersionToken = {
  /** 基线与字段身份一起参与摘要，字段值不改变版本身份。 */
  genesis(baselineId: string, input: { lane: SyncReplicationLane; entitySyncId: string; fieldId: string }): string {
    const { lane, entitySyncId, fieldId: field } = input
    if (!baselineId.trim()) throw new Error('genesisBaselineId must not be blank')
    if (!lane.trim()) throw new Error('replicationLaneId must not be blank')
    if (!entitySyncId.trim()) throw new Error('entitySyncId must not be blank')
    if (!field.trim()) throw new Error('fieldId must not be blank')
    const digest = sha256Hex(frame([
      ['genesisBaselineId', baselineId],
      ['replicationLaneId', lane],
      ['entitySyncId', entitySyncId],
      ['fieldId', field]
    ]))
    return `GENESIS_V1|${baselineId}|${lane}|${entitySyncId}|${field}|${digest}`
  },

  operation(actorIncarnationId: string, lane: SyncReplicationLane, sequence: number): string {
    if (!actorIncarnationId.trim()) throw new Error('actorIncarnationId must not be blank')
    if (!lane.trim()) throw new Error('replicationLaneId must not be blank')
    if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Error('sequence must be a positive safe integer')
    return `OPERATION_V1|${actorIncarnationId}|${lane}|${sequence}`
  },

  source(versionToken: string): SyncVersionSource {
    if (versionToken.startsWith('GENESIS_V1|')) return 'GENESIS'
    if (versionToken.startsWith('OPERATION_V1|')) return 'OPERATION'
    throw new Error(`Unknown Sync VersionToken: ${versionToken}`)
  }
}

/** 同一版本只能承诺一个值；重复版本沿用最后一项的因果元数据。 */
function uniqueCandidates(candidates: readonly SyncFieldCandidate[]): SyncFieldCandidate[] {
  const byToken = new Map<string, SyncFieldCandidate>()
  for (const candidate of candidates) {
    const source = candidate.source ?? SyncVersionToken.source(candidate.versionToken)
    const normalized = { ...candidate, source }
    const previous = byToken.get(candidate.versionToken)
    if (previous && previous.valueJson !== candidate.valueJson) {
      throw new SyncGenesisVersionCollisionError(`GENESIS_VERSION_COLLISION for ${candidate.versionToken}`)
    }
    byToken.set(candidate.versionToken, normalized)
  }
  return [...byToken.values()]
}

/** 初始合并偏好直接对应规范 JSON；isUnread 为 false 表示已读。 */
const GENESIS_PREFERENCE: Readonly<Record<SyncGenesisMergePolicy, string | null>> = {
  DETERMINISTIC: null,
  READ_WINS: 'false',
  STARRED_WINS: 'true',
  SET_WINS: 'true'
}

/** 仅纯 Genesis 并发时按业务偏好筛选；没有偏好值的候选集仍按原版本全序比较。 */
function preferredGenesis(candidates: SyncFieldCandidate[], policy: SyncGenesisMergePolicy): SyncFieldCandidate[] {
  if (!candidates.every(candidate => candidate.source === 'GENESIS')) return candidates
  const preferred = GENESIS_PREFERENCE[policy]
  if (preferred == null) return candidates
  const matches = candidates.filter(candidate => candidate.valueJson === preferred)
  return matches.length ? matches : candidates
}

/** 字段寄存器先按因果关系淘汰旧值，再对并发候选作确定性裁决。 */
export const SyncVersionResolver = {
  /** 去重并检测冲突，已被其他候选观察的旧值不再参与决胜。 */
  resolve(candidates: SyncFieldCandidate[], policy: SyncGenesisMergePolicy): SyncFieldCandidate {
    if (candidates.length === 0) throw new Error('At least one field candidate is required')
    const unique = uniqueCandidates(candidates)
    const maximal = unique.filter(candidate =>
      !unique.some(other => other !== candidate && happensBefore(candidate, other))
    )
    if (maximal.length === 1) return maximal[0]!
    return preferredGenesis(maximal, policy).sort(compareToken).at(-1)!
  }
}

/** 两个有效操作按逻辑时钟和 Dot 决胜，其他组合按完整令牌字典序比较。 */
function compareToken(left: SyncFieldCandidate, right: SyncFieldCandidate): number {
  const a = parseOperationVersionToken(left.versionToken)
  const b = parseOperationVersionToken(right.versionToken)
  if (a && b) {
    const text = (x: string, y: string): number => x < y ? -1 : x > y ? 1 : 0
    return (left.logicalClock ?? 0) - (right.logicalClock ?? 0) || text(a.actorIncarnationId, b.actorIncarnationId) || text(a.replicationLaneId, b.replicationLaneId) || a.sequence - b.sequence
  }
  return left.versionToken < right.versionToken ? -1 : left.versionToken > right.versionToken ? 1 : 0
}

function frame(fields: Array<[string, string]>): string {
  return fields.map(([name, value]) => `${name}=${Buffer.byteLength(value, 'utf8')}:${value}\n`).join('')
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
