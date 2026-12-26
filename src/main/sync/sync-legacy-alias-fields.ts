import type { SyncOperationEnvelope } from '../../shared/sync-protocol'
import type { DatabaseSync } from 'node:sqlite'
import { SYNC_ARTICLE_FULL_CONTENT_FIELD } from './sync-blob-payload'
import { REVERSIBLE_FIELDS } from './sync-business-components'
import { resolveCapturedField } from './sync-business-history'
import type { SyncFieldVersionRecord as Version, SyncStateRepository } from './sync-state-repository'

export interface LegacyEntity { entityType: string; entitySyncId: string; generation?: number; fields: Record<string, unknown> }
export type LegacyRegisters = ReadonlyMap<string, ReadonlyMap<string, Version>>

/** 组件键隔离实体类型与代次，避免旧代实体在此次安装中复活。 */
function key(type: string, id: string, generation: number): string {
  return JSON.stringify([type, id, generation])
}

/** 单次读取已经安装的 CORE_META 同代别名；没有组件的旧包不额外查每个实体。 */
function components(database: DatabaseSync, space: string): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  const rows = database.prepare(`SELECT entity_type,generation,alias_sync_id,canonical_sync_id FROM sync_entity_alias
    WHERE sync_space_id=? AND entity_type IN ('article','feed','group')`).iterate(space)
  for (const row of rows) {
    const type = String(row.entity_type)
    const generation = Number(row.generation)
    result.set(key(type, String(row.alias_sync_id), generation), key(type, String(row.canonical_sync_id), generation))
  }
  return result
}

/** 只联合本包携带的同代候选；单个成员内的败者也可能消解另一成员的局部胜者。 */
function byComponent(aliases: ReadonlyMap<string, string>, registers: LegacyRegisters) {
  const values = new Map<string, Map<string, Map<string, Version>>>()
  for (const versions of registers.values()) {
    const row = versions.values().next().value!
    if (!REVERSIBLE_FIELDS.get(row.entityType)?.includes(row.fieldId)) continue
    const id = key(row.entityType, row.entitySyncId, row.entityGeneration)
    const component = aliases.get(id) ?? id
    // 无别名的临时字段同样必须恢复原始签名承诺的值，不能采用转发者另写的 ENTITY 值。
    if (!aliases.has(id) && ![...versions.values()].some(item => item.sourceOperationId)) continue
    const fields = values.get(component) ?? new Map<string, Map<string, Version>>()
    const candidates = fields.get(row.fieldId) ?? new Map<string, Version>()
    for (const [token, item] of versions) candidates.set(token, item)
    fields.set(row.fieldId, candidates)
    values.set(component, fields)
  }
  return values
}

/** 旧单包逐实体安装，业务行需要统一投影；各成员的字段寄存器和原始签名值不互相覆盖。 */
export function projectLegacyAliases(context: { database: DatabaseSync; space: string }, entities: LegacyEntity[], registers: LegacyRegisters): LegacyEntity[] {
  if (!entities.some(entity => REVERSIBLE_FIELDS.has(entity.entityType))) return entities
  const aliases = components(context.database, context.space)
  const projected = new Map<string, Record<string, unknown>>()
  for (const [component, fields] of byComponent(aliases, registers)) {
    const values: Record<string, unknown> = {}
    for (const [field, candidates] of fields) values[field] = JSON.parse(resolveCapturedField(candidates, field).valueJson)
    projected.set(component, values)
  }
  return entities.map(entity => {
    const id = key(entity.entityType, entity.entitySyncId, entity.generation ?? 0)
    const values = projected.get(aliases.get(id) ?? id)
    return values ? { ...entity, fields: { ...entity.fields, ...values } } : entity
  })
}

type Raw = Record<string, unknown>
type Context = { space: string; now: number }

/** 旧包可省略类型，但仅当身份唯一时才能恢复对应寄存器。 */
function identity(value: Raw, byId: ReadonlyMap<string, readonly LegacyEntity[]>): LegacyEntity {
  if (value.entityType != null && typeof value.entityType !== 'string') throw new Error('Snapshot field-version entityType is invalid')
  const id = value.entitySyncId
  if (typeof id !== 'string' || !id.trim()) throw new Error('Snapshot field-version entitySyncId is invalid')
  const matches = byId.get(id) ?? []
  if (!value.entityType && matches.length > 1) throw new Error('Snapshot field-version entity type is ambiguous for ' + id)
  const owner = value.entityType ? matches.find(item => item.entityType === value.entityType) : matches[0]
  if (!owner) throw new Error('Snapshot field-version has no matching entity: ' + id)
  return owner
}

/** 解码旧字段数组，保留输入的值编码和因果证据；缺失代次只取自同一包内的匹配实体。 */
function candidate(context: Context, owner: LegacyEntity, value: Raw): Version {
  const { fieldId, versionToken, valueJson } = value
  if (typeof fieldId !== 'string' || !fieldId.trim()) throw new Error('Snapshot field-version fieldId is invalid')
  if (typeof versionToken !== 'string' || !versionToken.trim()) throw new Error('Snapshot field-version versionToken is invalid')
  if (typeof valueJson !== 'string') throw new Error('Snapshot field-version valueJson is invalid')
  const entityGeneration = owner.generation ?? 0
  if (value.entityGeneration != null && Number(value.entityGeneration) !== entityGeneration) {
    throw new Error('Snapshot field-version generation does not match entity state')
  }
  const logicalClock = legacyClock(value.logicalClock)
  return { syncSpaceId: context.space, entityType: owner.entityType, entitySyncId: owner.entitySyncId, entityGeneration,
    fieldId, versionToken, valueJson, logicalClock, sourceOperationId: null, updatedAt: context.now,
    causalContextJson: value.causalContextJson == null ? null : String(value.causalContextJson) }
}

/** 按实体和字段一次归组，避免每读一个候选就重新扫描整库字段和整个分片。 */
export function readLegacyRegisters(context: Context, entities: LegacyEntity[], raw: Iterable<Raw>): LegacyRegisters {
  const byId = new Map<string, LegacyEntity[]>()
  for (const entity of entities) {
    const items = byId.get(entity.entitySyncId) ?? []
    items.push(entity)
    byId.set(entity.entitySyncId, items)
  }
  const registers = new Map<string, Map<string, Version>>()
  for (const value of raw) {
    const row = candidate(context, identity(value, byId), value)
    const id = JSON.stringify([row.entityType, row.entitySyncId, row.entityGeneration, row.fieldId])
    const bucket = registers.get(id) ?? new Map<string, Version>()
    const prior = bucket.get(row.versionToken)
    if (prior && prior.valueJson !== row.valueJson) throw new Error('GENESIS_VERSION_COLLISION for ' + row.versionToken)
    bucket.set(row.versionToken, row)
    registers.set(id, bucket)
  }
  return registers
}

/** 只有通过原签名核对的同一字段可以绑定可撤销来源，其余稳定历史仍沿用旧单包表示。 */
function bindSource(row: Version, sources: ReadonlyMap<string, SyncOperationEnvelope>): Version {
  const source = sources.get(row.versionToken)
  if (!source) return row
  if (source.entityType !== row.entityType || source.entitySyncId !== row.entitySyncId ||
    source.entityGeneration !== row.entityGeneration || !REVERSIBLE_FIELDS.get(row.entityType)?.includes(row.fieldId)) {
    throw new Error('Snapshot field does not match verified source')
  }
  return { ...row, sourceOperationId: source.operationId,
    causalContextJson: source.causalContextJson, logicalClock: source.logicalClock }
}

/** 版本写入与业务物化处在同一安装事务；未落 Inbox 的旧单包不能仅用转发者身份构造来源。 */
export function restoreLegacyRegisters(state: SyncStateRepository, registers: LegacyRegisters,
  sources: ReadonlyMap<string, SyncOperationEnvelope>): LegacyRegisters {
  const restored = new Map<string, ReadonlyMap<string, Version>>()
  for (const [key, values] of registers) {
    const versions = sources.size ? new Map([...values].map(([token, row]) => [token, bindSource(row, sources)])) : values
    const field = versions.values().next().value!.fieldId
    const winner = resolveCapturedField(versions, field)
    for (const version of versions.values()) if (version !== winner) state.retainFieldCandidate(version)
    state.upsertFieldVersion(winner)
    restored.set(key, versions)
  }
  return restored
}

/** 同一业务字段可有多种旧名。取值和选胜使用产品列，原始候选仍用签名中的字段名。 */
export function legacyEntityField(type: string, field: string): string {
  if (type === 'feed' && field === 'groupId') return 'groupSyncId'
  if (type === 'feed' && field === 'title') return 'name'
  if (type !== 'article') return field
  if (field === 'feedId') return 'feedSyncId'
  if (field === 'link') return 'url'
  if (field === 'date') return 'publishedAt'
  return field === SYNC_ARTICLE_FULL_CONTENT_FIELD ? 'fullContentHash' : field
}

/** 老式字段映射没有独立值，必须核对复合身份和实体列，不能将缺列解释为 null。 */
export function* legacyMapRows(raw: unknown, entities: LegacyEntity[]): Generator<Raw> {
  const parsed = raw as { fields?: Record<string, Record<string, string>> }
  const fieldVersions = parsed.fields ?? (parsed as unknown as Record<string, Record<string, string>>)
  if (!fieldVersions || typeof fieldVersions !== 'object') return
  const owners = new Map(entities.map(entity => [entity.entityType + ':' + entity.entitySyncId, entity]))
  for (const [entityKey, fields] of Object.entries(fieldVersions)) {
    const colonIndex = entityKey.indexOf(':')
    if (colonIndex <= 0 || colonIndex === entityKey.length - 1) throw new Error('Snapshot field-version entity key is invalid: ' + entityKey)
    const owner = owners.get(entityKey)
    if (!owner?.fields) throw new Error('Snapshot field-version has no matching entity: ' + entityKey)
    yield* mapFields(owner, fields)
  }
}

/** 旧映射经过同一解码边界验证，不把缺少原始载荷的操作冒充稳定值。 */
function* mapFields(owner: LegacyEntity, fields: Record<string, string>): Generator<Raw> {
  const { entityType, entitySyncId } = owner
  const key = entityType + ':' + entitySyncId
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Snapshot field-version map is invalid for entity: ' + key)
  for (const [fieldId, versionToken] of Object.entries(fields)) {
    const keyInEntity = Object.hasOwn(owner.fields, fieldId) ? fieldId : legacyEntityField(entityType, fieldId)
    if (!Object.hasOwn(owner.fields, keyInEntity) || owner.fields[keyInEntity] === undefined) throw new Error('Snapshot field-version has no matching field value: ' + key + '/' + fieldId)
    yield { entityType, entitySyncId, fieldId, versionToken, valueJson: JSON.stringify(owner.fields[keyInEntity]) }
  }
}

/** 旧字段可能没有逻辑时钟，显式时钟必须为非负安全整数。 */
function legacyClock(raw: unknown): number | null {
  if (raw == null) return null
  const clock = Number(raw)
  if (!Number.isSafeInteger(clock) || clock < 0) throw new Error('Snapshot field-version logicalClock is invalid')
  return clock
}
