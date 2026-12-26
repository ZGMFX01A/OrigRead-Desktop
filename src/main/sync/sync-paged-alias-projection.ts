import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncSnapshotRecord } from '../../shared/sync-paged-snapshot'
import { parentRelation, relationGeneration, resolveIndexedPagedField } from './sync-paged-field-resolver'

/** 多个别名属于同一业务行时，完整因果候选决定物化值，不能让实体排序决定收藏/已读。 */
export function pagedAliasProjection(input: { store: SyncPagedSnapshotStore; bundleId: string; lane: string;
  entity: SyncSnapshotRecord; members: ReadonlySet<string> }): Record<string, unknown> {
  const filter = { snapshotBundleId: input.bundleId, lane: input.lane,
    entityType: String(input.entity.value.entityType), generation: Number(input.entity.value.generation) }
  const fields = aliasFields(input, filter)
  const relation = parentRelation(filter.entityType)
  for (const name of Object.keys(fields)) {
    if (name === relation?.generation) continue
    const fieldId = filter.entityType === 'article' && name === 'fullContentHash' ? 'fullContentHtml' : name
    const candidates = function* () {
      for (const entitySyncId of input.members) yield* input.store.derived.fields({ ...filter, entitySyncId, fieldId })
    }
    if (name === 'fullContentHash' && candidates().next().done) continue
    const winner = resolveIndexedPagedField({ candidates, fieldId, readWinner: field => input.store.fieldRecord(field) })
    fields[name] = JSON.parse(String(winner.value.valueJson))
    if (relation?.id === name) {
      const generation = relationGeneration(input.store, filter, winner)
      if (generation == null) delete fields[relation.generation]
      else fields[relation.generation] = generation
    }
  }
  return { ...input.entity.value, fields }
}

/** 先收集各身份持有的字段集合，再由候选决胜，不把后遍历到的身份当成字段来源。 */
function aliasFields(input: { members: ReadonlySet<string>; store: SyncPagedSnapshotStore },
  filter: { snapshotBundleId: string; lane: string; entityType: string; generation: number }) {
  const fields: Record<string, unknown> = {}
  for (const id of [...input.members].sort()) {
    const entity = input.store.records({ ...filter, entitySyncId: id, kind: 'ENTITY' }).next().value
    if (entity) Object.assign(fields, entity.value.fields)
  }
  return fields
}
