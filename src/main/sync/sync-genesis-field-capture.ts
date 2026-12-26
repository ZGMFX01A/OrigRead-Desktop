import { firstSharedValues, REVERSIBLE_FIELDS } from './sync-business-components'
import { decodeBaseline } from './sync-business-baseline'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncReplicationLane } from '../../shared/sync-runtime'
import type { SyncStateRepository, SyncFieldVersionRecord } from './sync-state-repository'
import type { DesktopGenesisCut } from './sync-runtime-coordinator'
import { canonicalJson, canonicalJsonValue } from './sync-operation-canonicalizer'
import { parseOperationVersionToken, SyncVersionToken } from './sync-version-token'

export interface GenesisFieldVersionSnapshot {
  entityType: string; entitySyncId: string; entityGeneration: number; fieldId: string
  valueJson: string; versionToken: string; causalContextJson: string | null; logicalClock: number | null
}
export interface GenesisFieldCaptureInput {
  lane: SyncReplicationLane; entityType: string; entitySyncId: string; entityGeneration: number; fieldId: string; value: unknown
}
interface CaptureContext { database: DatabaseSync; state: SyncStateRepository; cut: DesktopGenesisCut }
interface CausalMetadata { causalContextJson: string | null; logicalClock: number | null }

/** 当前字段保留原 token 和原值编码；只在代次、值与完整因果证据一致时复用。 */
export function captureGenesisFieldVersion(context: CaptureContext, input: GenesisFieldCaptureInput,
  current: SyncFieldVersionRecord | undefined): GenesisFieldVersionSnapshot {
  const valueJson = fieldValueJson(input.value)
  const causal = current ? causalMetadata(context, current) : { causalContextJson: null, logicalClock: null }
  // 已规范且逐字相同的值无需再次解析；旧同义 JSON 仍按原规范算法比较。
  const reusable = current && current.entityGeneration === input.entityGeneration &&
    (current.valueJson === valueJson || canonicalJson(current.valueJson) === valueJson) && usableSource(current.versionToken, causal)
  return {
    entityType: input.entityType, entitySyncId: input.entitySyncId, entityGeneration: input.entityGeneration, fieldId: input.fieldId,
    valueJson: reusable ? current.valueJson : valueJson,
    versionToken: reusable ? current.versionToken : SyncVersionToken.genesis(context.cut.genesisBaselineId, input.lane, input.entitySyncId, input.fieldId),
    causalContextJson: reusable ? causal.causalContextJson : null, logicalClock: reusable ? causal.logicalClock : null
  }
}

/** 原操作不能只带 Dot；缺少观察向量或逻辑时钟无法恢复与其他候选的因果先后。 */
function usableSource(token: string, causal: CausalMetadata): boolean {
  const source = versionSource(token)
  return source === 'GENESIS' || (source === 'OPERATION' && causal.causalContextJson != null && causal.logicalClock != null)
}

/** 字符串和空/布尔标量直接规范编码；对象保留原 JSON 序列化的缺省属性语义。 */
function fieldValueJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return canonicalJsonValue(value)
  return canonicalJson(JSON.stringify(value))
}

/** 寄存器缺少因果信息时从同一固定来源补读轻列，不加载来源载荷。 */
function causalMetadata(context: CaptureContext, current: SyncFieldVersionRecord): CausalMetadata {
  let causalContextJson = current.causalContextJson ?? null, logicalClock = current.logicalClock ?? null
  if ((!causalContextJson || logicalClock == null) && current.sourceOperationId) {
    const retained = context.database.prepare('SELECT causal_context_json,logical_clock FROM sync_operation_log WHERE operation_id=? LIMIT 1')
      .get(current.sourceOperationId)
    const combined = combineCausal({ causalContextJson, logicalClock }, retained)
    causalContextJson = combined.causalContextJson
    logicalClock = combined.logicalClock
  }
  if (causalContextJson && logicalClock != null) return { causalContextJson, logicalClock }
  const dot = parseOperationVersionToken(current.versionToken)
  if (!dot) return { causalContextJson, logicalClock }
  const pending = context.database.prepare(`SELECT causal_context_json,sequence AS logical_clock FROM sync_outbox
    WHERE sync_space_id=? AND actor_incarnation_id=? AND replication_lane_id=? AND sequence=? LIMIT 1`)
    .get(context.cut.syncSpaceId, dot.actorIncarnationId, dot.replicationLaneId, dot.sequence)
  return combineCausal({ causalContextJson, logicalClock }, pending)
}

/** 日志与本地待签队列只补全已定位的同一操作；未保存的列沿用现有寄存器证据。 */
function combineCausal(current: CausalMetadata, row?: Record<string, unknown>): CausalMetadata {
  return { causalContextJson: row?.causal_context_json == null ? current.causalContextJson : String(row.causal_context_json),
    logicalClock: row?.logical_clock == null ? current.logicalClock : Number(row.logical_clock) }
}

/** 沿用原捕获规则：非法旧 token 不可复用，正式字段验证继续决定其可接受性。 */
function versionSource(token: string): 'GENESIS' | 'OPERATION' | null {
  try { return SyncVersionToken.source(token) } catch {
    // 旧寄存器没有合法来源身份，不能把它作为当前 cut 的可复用证据。
    return null
  }
}

/** 同一物理行的临时效果不能被固化为另一身份的永久 Genesis。优先使用成员自己的同代寄存器。 */
export function sharedCaptureFields(context: CaptureContext, input: {
  entityType: string; entitySyncId: string; generation: number; fields: Record<string, unknown>
}, members: readonly string[]): Record<string, unknown> {
  const reversible = REVERSIBLE_FIELDS.get(input.entityType)
  if (!reversible || members.length === 1) return input.fields
  const subject = { syncSpaceId: context.cut.syncSpaceId, entityType: input.entityType,
    entitySyncId: input.entitySyncId, entityGeneration: input.generation }
  const current = context.state.fields.current(subject, reversible)
  const result = { ...input.fields }
  const original = firstSharedValues(context.database, subject, members)
  const affected = sourcedFields(context.database, subject, members)
  for (const field of reversible) {
    if (!(field in result)) continue
    const row = current.get(field)
    if (row) {
      result[field] = JSON.parse(row.valueJson)
      continue
    }
    if (!affected.has(field)) continue
    const raw = original.get(field)
    if (raw != null) result[field] = JSON.parse(decodeBaseline(raw).valueJson)
    else delete result[field]
  }
  return result
}

/** 另一身份的稳定值也有独立来源；不能借用它为无主成员颁发永久 Genesis。 */
function sourcedFields(database: DatabaseSync, entity: Pick<SyncFieldVersionRecord,
  'syncSpaceId' | 'entityType' | 'entityGeneration'>, members: readonly string[]): Set<string> {
  const rows = database.prepare(`SELECT DISTINCT c.field_id FROM sync_field_candidate c
    LEFT JOIN sync_inbox_operation i ON i.operation_id=c.source_operation_id
    WHERE c.sync_space_id=? AND c.entity_type=? AND c.entity_generation=?
      AND c.entity_sync_id IN (SELECT value FROM json_each(?))
      AND (i.state='APPLIED' OR i.operation_id IS NULL)`)
    .all(entity.syncSpaceId, entity.entityType, entity.entityGeneration, JSON.stringify(members))
  return new Set(rows.map(row => String(row.field_id)))
}

export interface LegacyVariant {
  entitySyncId: string; generation: number
  fields: Record<string, unknown>
  evidence?: ReadonlyMap<string, SyncFieldVersionRecord>
}

/** 每个物理行只输出自己的直接身份。组件中没有映射的逻辑身份统一由首个同代映射补出。 */
export function unmappedCaptureMembers(context: CaptureContext,
  input: { entityType: string; entitySyncId: string; generation: number }, members: readonly string[]): string[] {
  if (members.length === 1) return []
  const mapped = new Set(context.database.prepare(`SELECT sync_id FROM sync_identity_mapping
    WHERE sync_space_id=? AND entity_type=? AND generation=? AND sync_id IN (SELECT value FROM json_each(?))
    ORDER BY sync_id`).all(context.cut.syncSpaceId, input.entityType, input.generation, JSON.stringify(members))
    .map(row => String(row.sync_id)))
  if (mapped.values().next().value !== input.entitySyncId) return []
  return members.filter(id => !mapped.has(id))
}

/** 旧单包要求每个字段的真实身份都有对应实体，未映射成员仅输出自己的实际证据。 */
export function legacyCaptureVariants(context: CaptureContext, input: LegacyVariant & { entityType: string },
  members: readonly string[]): LegacyVariant[] {
  const reversible = REVERSIBLE_FIELDS.get(input.entityType)
  if (!reversible || members.length === 1) return [input]
  const direct = { ...input, fields: sharedCaptureFields(context, input, members) }
  const syncSpaceId = context.cut.syncSpaceId
  const variants: LegacyVariant[] = [direct]
  for (const entitySyncId of unmappedCaptureMembers(context, input, members)) {
    const subject = { syncSpaceId, entityType: input.entityType, entitySyncId, entityGeneration: input.generation }
    const evidence = context.state.fields.current(subject, reversible)
    if (!evidence.size) continue
    // 归属、显示元数据沿用同一行，不能将它们解释成兄弟成员的字段版本或正文持有权。
    const fields = { ...input.fields }
    delete fields.fullContentHash
    for (const field of reversible) delete fields[field]
    for (const [field, row] of evidence) fields[field] = JSON.parse(row.valueJson)
    variants.push({ entitySyncId, generation: input.generation, fields, evidence })
  }
  return variants
}

/** 单包候选按身份、代次、字段建一次索引；只导出本次存活且持有该字段的实体。 */
export function legacyCandidates(rows: readonly SyncFieldVersionRecord[]) {
  const groups = new Map<string, GenesisFieldVersionSnapshot[]>()
  const key = (row: GenesisFieldVersionSnapshot) => JSON.stringify([row.entityType, row.entitySyncId, row.entityGeneration, row.fieldId])
  for (const row of rows) {
    const { entityType, entitySyncId, entityGeneration, fieldId, versionToken, valueJson } = row
    const value = { entityType, entitySyncId, entityGeneration, fieldId, versionToken, valueJson,
      causalContextJson: row.causalContextJson ?? null, logicalClock: row.logicalClock ?? null }
    const id = key(value)
    const bucket = groups.get(id) ?? []
    bucket.push(value)
    groups.set(id, bucket)
  }
  return (winner: GenesisFieldVersionSnapshot) => [winner, ...(groups.get(key(winner)) ?? [])]
}
