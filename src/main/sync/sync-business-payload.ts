import type { SyncMutationType, SyncOperationRecord } from '../../shared/sync-runtime'
import { expandFeedFields, feedRelation, type FeedOwner } from './sync-signed-fields'
import { SyncApplyDeferredError } from './sync-apply-coordinator'

export type Changes = Readonly<Record<string, unknown>>

/** 操作和保留历史的载荷都必须可解释；损坏的 JSON 不能变成一次空更新。 */
export function payloadObject(value: unknown, label: string): Changes {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SyncApplyDeferredError(label + ' must be an object')
  }
  return value as Changes
}

/** 同时支持旧版平铺 UPSERT 和 fields 封装；未提供 value 不等于显式置空。 */
export function mutationFields(type: SyncMutationType, payload: Changes, owner: FeedOwner): Changes {
  switch (type) {
    case 'UPSERT': return payloadObject(payload.fields ?? payload, 'UPSERT fields')
    case 'FIELD_SET': {
      if (typeof payload.field !== 'string' || !payload.field) throw new SyncApplyDeferredError('FIELD_SET requires a non-empty field')
      if (!Object.hasOwn(payload, 'value')) throw new SyncApplyDeferredError('FIELD_SET requires a value')
      return { [payload.field]: payload.value }
    }
    case 'RELATION_SET': return relationFields(owner, payload)
    case 'GLOBAL_DELETE': return {}
    default: throw new SyncApplyDeferredError('Unsupported mutation: ' + type)
  }
}

/** 关系的旧键只在解析边界转换；代次缺省表示旧协议，不能借用其它操作的代次。 */
function relationFields(owner: FeedOwner, payload: Changes): Changes {
  const fields = feedRelation(owner, payload)
  if (!fields) throw new SyncApplyDeferredError('Feed relation owner mismatch')
  const { groupSyncId, groupGeneration: generation } = expandFeedFields(fields, true)
  if (typeof groupSyncId !== 'string' || !groupSyncId) throw new SyncApplyDeferredError('Relation requires groupSyncId')
  return generation == null ? { groupSyncId } : { groupSyncId, groupGeneration: generation }
}

/** 分组、配置只接受普通属性操作，关系必须由订阅源投影解析端点。 */
export function propertyFields(op: SyncOperationRecord): Changes {
  if (op.operationType !== 'UPSERT' && op.operationType !== 'FIELD_SET') {
    throw new SyncApplyDeferredError('Unsupported ' + op.entityType + ' mutation')
  }
  return mutationFields(op.operationType, payloadObject(JSON.parse(op.payloadJson), op.entityType), op)
}

/** 旧客户端可省略代次，但明示的非整数或负数不得被解释为初始代次。 */
export function parentGeneration(raw: unknown, field: string): number | null {
  if (raw == null) return null
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) throw new SyncApplyDeferredError('Invalid ' + field)
  return value
}

/** 保留 Desktop 既有候选和回滚基线的对象键排序，不能改变已持久化值的比较方式。 */
export function fieldJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(fieldJson).join(',') + ']'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
  return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + fieldJson(item)).join(',') + '}'
}
