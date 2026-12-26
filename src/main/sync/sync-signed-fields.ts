import type { SyncOperationEnvelope } from '../../shared/sync-protocol'

type Fields = Readonly<Record<string, unknown>>
export type FeedOwner = Pick<SyncOperationEnvelope, 'entityType' | 'entitySyncId' | 'entityGeneration'>

/** 每个显式端点都必须指向签名身份，不允许另一个相符字段遮蔽冲突。 */
function matchesFeedOwner(owner: FeedOwner, values: Fields): boolean {
  if (owner.entityType !== 'feed') return false
  if ('feedSyncId' in values && values.feedSyncId !== owner.entitySyncId) return false
  if ('fromSyncId' in values && values.fromSyncId !== owner.entitySyncId) return false
  const generation = values.feedGeneration
  if (generation == null) return true
  if (typeof generation !== 'number' && typeof generation !== 'string') return false
  return String(generation).trim() !== '' && Number(generation) === owner.entityGeneration
}

/** 平铺和 fields 封装用相同解包规则；外层和内层各自显式声明的身份都须一致。 */
export function feedRelation(owner: FeedOwner, payload: Fields): Fields | null {
  const fields = payload.fields ?? payload
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null
  if (!matchesFeedOwner(owner, payload)) return null
  if (fields !== payload && !matchesFeedOwner(owner, fields as Fields)) return null
  return fields as Fields
}

/** 保留所有作者原始字段以供证据检查；派生正式键不能覆盖显式同名字段。 */
export function expandFeedFields(values: Fields, relation: boolean): Fields {
  if (relation) return relationEffects(values)
  const result = { ...values }
  if (!('name' in values) && 'title' in values) result.name = values.title
  if (!('groupSyncId' in values) && 'groupId' in values) result.groupSyncId = values.groupId
  return result
}

/** 旧版关系写入目标组而非普通 Feed 属性，不能拿关系上的 title 覆盖订阅名称。 */
function relationEffects(values: Fields): Fields {
  const result = { ...values }
  const group = values.targetGroupId ?? values.toSyncId
  if (!('groupSyncId' in values) && group !== undefined) result.groupSyncId = group
  if (!('groupGeneration' in values) && 'targetGroupGeneration' in values) result.groupGeneration = values.targetGroupGeneration
  return result
}

/** 仅展开已签名的真实承诺；显式 null 有业务含义，不能与缺少 value 混淆。 */
export function signedEffects(source: Pick<SyncOperationEnvelope, 'operationType' | 'payloadJson'> & FeedOwner): Fields {
  const payload = JSON.parse(source.payloadJson)
  if (source.operationType === 'FIELD_SET') {
    if (typeof payload?.field !== 'string' || !Object.hasOwn(payload, 'value')) throw new Error('SNAPSHOT_EFFECT_SOURCE_INVALID')
    return { [payload.field]: payload.value }
  }
  if (source.operationType !== 'UPSERT' && source.operationType !== 'RELATION_SET') return {}
  return signedObject(source, payload)
}

/** 快照必须保留所有原始字段，包括关系中不直接写入业务表的端点。 */
function signedObject(source: FeedOwner & { operationType: string }, payload: Fields): Fields {
  if (source.operationType === 'RELATION_SET' && source.entityType === 'feed') {
    const fields = feedRelation(source, payload)
    if (!fields) throw new Error('SNAPSHOT_CORRUPTED: Feed relation owner mismatch')
    return fields
  }
  const fields = payload?.fields ?? payload
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('SNAPSHOT_EFFECT_SOURCE_INVALID')
  return fields as Fields
}

/** 历史快照可只含原始键；新捕获和逐字段验证同时识别由同一签名严格推导出的业务键。 */
export function evidenceFields(source: Pick<SyncOperationEnvelope, 'operationType' | 'payloadJson'> & FeedOwner): Fields {
  const fields = signedEffects(source)
  if (source.entityType !== 'feed') return fields
  const relation = source.operationType === 'RELATION_SET'
  return expandFeedFields(fields, relation)
}

/** Genesis token 由协议名、基线、域、实体、字段和摘要构成；同源关系只比较前四部分。 */
const GENESIS_PARTS = 6
/** 关系两端在同一操作内共享 token；Genesis 则因字段名不同而各自生成摘要。 */
export function sameRelationOrigin(left: string, right: string): boolean {
  if (left === right) return true
  const a = left.split('|')
  const b = right.split('|')
  return a.length === GENESIS_PARTS && b.length === GENESIS_PARTS &&
    a[0] === 'GENESIS_V1' && a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]
}
