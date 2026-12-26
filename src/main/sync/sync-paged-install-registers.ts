import type { SyncSnapshotRecord } from '../../shared/sync-paged-snapshot'
import type { SnapshotFieldMetadata } from './sync-snapshot-derived-facts'
import type { InstallRepositories, PagedSource } from './sync-snapshot-install-model'
import type { SyncFieldVersionRecord } from './sync-state-repository'
import { resolveIndexedPagedField } from './sync-paged-field-resolver'
import { snapshotFieldSources } from './sync-paged-operation-evidence'
import { applySnapshotRecords } from './sync-snapshot-install-batches'
import { snapshotCheckpoint } from './sync-snapshot-execution'

interface Register extends SyncSnapshotRecord { readonly winner: boolean }

/** 索引按类型、身份、数值代次和记录键排序；同一字段的所有 token 相邻，跨页也不拆组。 */
function* fieldGroups(input: PagedSource, lane: string): Generator<SnapshotFieldMetadata[]> {
  const filter = { snapshotBundleId: input.manifest.snapshotBundleId, lane }
  let group: SnapshotFieldMetadata[] = []
  for (const item of input.store.derived.fields(filter)) {
    const first = group[0]
    if (first && (item.entityType !== first.entityType || item.entitySyncId !== first.entitySyncId ||
      item.generation !== first.generation || item.fieldId !== first.fieldId)) {
      yield group
      group = []
    }
    group.push(item)
  }
  if (group.length) yield group
}

/** 先在事务外选出完整候选集的胜者；每条原始字段只解码一次，不把正文放入全库 Map。 */
function* registers(input: PagedSource, lane: string): Generator<Register> {
  for (const group of fieldGroups(input, lane)) {
    const winner = resolveIndexedPagedField({ candidates: () => group, fieldId: group[0]!.fieldId,
      readWinner: field => input.store.fieldRecord(field) })
    for (const item of group) {
      if (item.key === winner.key) yield { ...winner, winner: true }
      else yield { ...input.store.fieldRecord(item), winner: false }
    }
  }
}

/** 新断点同时覆盖候选与胜者。旧版仅提交候选的断点不能作为胜者已恢复的证据。 */
export function installPagedRegisters(deps: InstallRepositories, input: PagedSource & { now: number }, lane: string): void {
  const { manifest, store, now } = input
  const { syncSpaceId } = manifest
  const phase = { manifest, name: `registers:${lane}`, budget: store.lifecycle.budget }
  applySnapshotRecords(deps.database, phase, { records: registers(input, lane), write(batch) {
    const sources = snapshotFieldSources(deps.database, syncSpaceId, batch)
    for (const item of batch) {
      snapshotCheckpoint()
      const sourceOperationId = sources.get(String(item.value.versionToken)) ?? null
      const row = { ...item.value, syncSpaceId, sourceOperationId, updatedAt: now } as unknown as SyncFieldVersionRecord
      if (item.winner) deps.state.upsertFieldVersion(row)
      else deps.state.retainFieldCandidate(row)
    }
  } })
}
