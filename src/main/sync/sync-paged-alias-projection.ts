import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncSnapshotRecord } from '../../shared/sync-paged-snapshot'
import type { SnapshotFieldMetadata } from './sync-snapshot-derived-facts'
import { parentRelation, relationGeneration, resolveIndexedPagedField } from './sync-paged-field-resolver'

interface Projection {
  store: SyncPagedSnapshotStore
  bundleId: string
  lane: string
  entity: SyncSnapshotRecord
  members: ReadonlySet<string>
}

/** 同一实体的全部轻量候选一次索引遍历读取，不按每个字段重新发起范围查询。 */
function componentFields(input: Projection) {
  const { store, entity, members } = input
  const filter = { snapshotBundleId: input.bundleId, lane: input.lane,
    entityType: String(entity.value.entityType), generation: Number(entity.value.generation) }
  const fields: Record<string, unknown> = {}
  const byField = new Map<string, SnapshotFieldMetadata[]>()
  for (const entitySyncId of [...members].sort()) {
    const member = entitySyncId === entity.value.entitySyncId ? entity :
      store.records({ ...filter, entitySyncId, kind: 'ENTITY' }).next().value
    if (member) Object.assign(fields, member.value.fields)
    for (const candidate of store.derived.fields({ ...filter, entitySyncId })) {
      const group = byField.get(candidate.fieldId) ?? []
      group.push(candidate)
      byField.set(candidate.fieldId, group)
    }
  }
  return { fields, byField, filter }
}

/** 多个别名属于同一业务行时，完整因果候选决定物化值，不能让实体排序决定收藏/已读。 */
export function pagedAliasProjection(input: Projection): Record<string, unknown> {
  const { fields, byField, filter } = componentFields(input)
  const { entityType } = filter
  const relation = parentRelation(entityType)
  for (const name of Object.keys(fields)) {
    if (name === relation?.generation) continue
    const fieldId = entityType === 'article' && name === 'fullContentHash' ? 'fullContentHtml' : name
    const group = byField.get(fieldId)
    if (name === 'fullContentHash' && !group) continue
    const winner = resolveIndexedPagedField({ candidates: () => group ?? [], fieldId, readWinner: field => input.store.fieldRecord(field) })
    fields[name] = JSON.parse(String(winner.value.valueJson))
    // 订阅及文章的父身份与父代次必须来自同一操作，不能独立选出另一个代次。
    if (relation?.id === name) {
      const generation = relationGeneration(input.store, filter, winner)
      if (generation == null) delete fields[relation.generation]
      else fields[relation.generation] = generation
    }
  }
  return { ...input.entity.value, fields }
}
