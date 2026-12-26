import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { SyncCoverage } from '../../shared/sync-protocol'
import type { SyncFieldVersionRecord } from './sync-state-repository'
import { canonicalJsonValue } from './sync-operation-canonicalizer'
import { SyncGenesisVersionCollisionError, SyncVersionResolver, SyncVersionToken, type SyncFieldCandidate } from './sync-version-token'

type FieldContext = Pick<SyncFieldCandidate, 'causalContext' | 'observedGenesisBaselinesByLane'>

/** 操作日志和 GC 后保留的字段使用同一因果覆盖解码方式。 */
function decodeFieldContext(raw: string): FieldContext {
  const context = JSON.parse(raw) as {
    lanes?: Array<{ replicationLaneId: string; actors: Array<{ actorIncarnationId: string; prefix: number }> }>
    observedGenesisBaselinesByLane?: Record<string, string[]>
  }
  const causalContext: SyncCoverage = {}
  for (const lane of context.lanes ?? []) {
    causalContext[lane.replicationLaneId] = Object.fromEntries(
      lane.actors.map((actor) => [actor.actorIncarnationId, actor.prefix]))
  }
  return { causalContext, observedGenesisBaselinesByLane: context.observedGenesisBaselinesByLane }
}

/** 每条操作只展开一次 payload 与因果向量，多字段共享版本令牌。 */
function indexPayloadFields(operations: SyncOperationRecord[]) {
  const operationsByToken = new Map<string, SyncOperationRecord>()
  const fields = new Map<string, SyncFieldCandidate[]>()
  for (const operation of operations) {
    const payload = JSON.parse(operation.payloadJson) as Record<string, unknown>
    const values = operation.operationType === 'FIELD_SET'
      ? { [String(payload.field)]: payload.value }
      : ['UPSERT', 'RELATION_SET'].includes(operation.operationType)
        ? (payload.fields ?? payload) as Record<string, unknown> : {}
    const context = decodeFieldContext(operation.causalContextJson)
    const versionToken = SyncVersionToken.operation(operation.actorIncarnationId, operation.replicationLaneId, operation.sequence)
    operationsByToken.set(versionToken, operation)
    for (const [field, value] of Object.entries(values)) {
      if (value === undefined) throw new Error('Missing field value')
      const candidates = fields.get(field) ?? []
      candidates.push({ versionToken, valueJson: canonicalJsonValue(value), logicalClock: operation.logicalClock, ...context })
      fields.set(field, candidates)
    }
  }
  return { fields, operationsByToken }
}

/** 只需要候选数据的调用方无需接触日志来源索引。 */
export function payloadFieldCandidates(operations: SyncOperationRecord[]): Map<string, SyncFieldCandidate[]> {
  return indexPayloadFields(operations).fields
}

/** 按字段独立执行标准因果裁决，显式 null 与未提交字段含义不同。 */
export function resolvePayloadFields(operations: SyncOperationRecord[], retained = new Map<string, SyncFieldCandidate[]>()): Map<string, SyncFieldCandidate> {
  return resolvePayloadCandidates(payloadFieldCandidates(operations), retained)
}

/** 已解析的传入候选可被保留与投影共用，避免同一历史载荷重复解码。 */
function resolvePayloadCandidates(
  incoming: Map<string, SyncFieldCandidate[]>,
  retained = new Map<string, SyncFieldCandidate[]>()
): Map<string, SyncFieldCandidate> {
  const winners = new Map<string, SyncFieldCandidate>()
  for (const field of new Set([...incoming.keys(), ...retained.keys()])) {
    // 旧库的同令牌候选可能没有时钟或观察向量。原操作优先，但相同令牌绝不能指向两个值。
    const byToken = new Map<string, SyncFieldCandidate>()
    for (const candidate of [...(retained.get(field) ?? []), ...(incoming.get(field) ?? [])]) {
      const previous = byToken.get(candidate.versionToken)
      if (previous && previous.valueJson !== candidate.valueJson) {
        throw new SyncGenesisVersionCollisionError('GENESIS_VERSION_COLLISION for ' + candidate.versionToken)
      }
      byToken.set(candidate.versionToken, candidate)
    }
    winners.set(field, SyncVersionResolver.resolve([...byToken.values()], 'DETERMINISTIC'))
  }
  return winners
}

/** 恢复同代可见候选；同一来源的多个字段只解码一次因果向量。 */
function retainedFields(rows: Iterable<SyncFieldVersionRecord>) {
  const candidates = new Map<string, SyncFieldCandidate[]>()
  const sources = new Map<string, Map<string, SyncFieldVersionRecord>>()
  const contexts = new Map<string, FieldContext>()
  for (const row of rows) {
    const { fieldId, versionToken, valueJson } = row
    const raw = row.causalContextJson ?? '{}'
    const context = contexts.get(raw) ?? decodeFieldContext(raw)
    contexts.set(raw, context)
    const field = candidates.get(fieldId) ?? []
    field.push({ versionToken, valueJson, logicalClock: row.logicalClock ?? 0, ...context })
    candidates.set(fieldId, field)
    const byToken = sources.get(fieldId) ?? new Map<string, SyncFieldVersionRecord>()
    byToken.set(versionToken, row)
    sources.set(fieldId, byToken)
  }
  return { candidates, sources }
}

/** 同一实体按字段和版本保留来源；日志已 GC 的胜者仍需支持撤销定位和因果回放。 */
export function mergePayloadVersions(
  operations: SyncOperationRecord[],
  retained: Iterable<SyncFieldVersionRecord>
): { winners: Map<string, SyncFieldVersionRecord>; pending: SyncFieldVersionRecord[] } {
  const stored = retainedFields(retained)
  const { fields: incoming, operationsByToken } = indexPayloadFields(operations)
  const resolved = resolvePayloadCandidates(incoming, stored.candidates)
  const winners = new Map<string, SyncFieldVersionRecord>()
  const pending: SyncFieldVersionRecord[] = []
  const updatedAt = Date.now()
  for (const [fieldId, winner] of resolved) {
    const sources = stored.sources.get(fieldId) ?? new Map<string, SyncFieldVersionRecord>()
    for (const candidate of incoming.get(fieldId) ?? []) {
      const { versionToken, valueJson } = candidate
      const source = operationsByToken.get(versionToken)!
      const { syncSpaceId, entityType, entitySyncId, entityGeneration, causalContextJson, logicalClock } = source
      const row = { syncSpaceId, entityType, entitySyncId, entityGeneration, fieldId, versionToken, valueJson,
        sourceOperationId: source.operationId, causalContextJson, logicalClock, updatedAt }
      // 胜者由 upsertFieldVersion 同步保留；其余来源也必须可在撤销后重新参与裁决。
      if (versionToken !== winner.versionToken) pending.push(row)
      sources.set(versionToken, row)
    }
    winners.set(fieldId, { ...sources.get(winner.versionToken)!, updatedAt })
  }
  return { winners, pending }
}
