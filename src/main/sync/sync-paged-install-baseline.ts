import type { SyncEntityType } from '../../shared/sync-identity'
import type { SyncAliasEdgePayloadV1 } from './sync-alias-protocol'
import type { LegacyEntity } from './sync-legacy-alias-fields'
import { pagedAliasProjection } from './sync-paged-alias-projection'
import { projectPagedFeedConfig } from './sync-paged-feed-config'
import { operationEvidence } from './sync-paged-install-proof'
import { installPagedRegisters } from './sync-paged-install-registers'
import { stagePagedSources } from './sync-paged-operation-evidence'
import { applySnapshotRecords, snapshotInstallOnce } from './sync-snapshot-install-batches'
import { installPagedBlobs } from './sync-snapshot-install-blobs'
import { installConfig } from './sync-snapshot-install-config'
import { SnapshotDeletions } from './sync-snapshot-install-deletions'
import { SnapshotEntityBatch } from './sync-snapshot-install-entities'
import type { InstallDependencies, InstallScope, PagedSource, SnapshotDeleteScope, SnapshotTombstone } from './sync-snapshot-install-model'
import { CONFIG_TYPES, deletionOrder, ENTITY_TYPES, installOrder } from './sync-snapshot-selection'

type Request = PagedSource & { localAccountId: number; selected: ReadonlySet<string>; now: number }
type Baseline = PagedSource & InstallScope

/** CONFIG 与 AUTH 独立物化，保留旧版 sync_core 元数据计数。 */
const PROJECTED = ['sync_core', ...ENTITY_TYPES.filter(type => !CONFIG_TYPES.has(type))]
/** 删除按逆向外键次序，别名与配置仍需保留各自的代次墓碑。 */
const DELETE_TYPES = [...new Set(['alias_edge', 'citation_annotation_ref', 'conversation_article',
  'citation_annotation', 'citation_ref', 'evidence_block', 'context_ref', 'tool_call', 'message', 'conversation',
  'article', 'feed', 'group', ...ENTITY_TYPES])]

/** 先恢复证据和别名图，再按父子顺序安装；配置仓库在所有业务删除完成后才接受整批替换。 */
export function materializePagedBaseline(deps: InstallDependencies, request: Request): number {
  const { manifest, store, selected, now } = request
  const { syncSpaceId, snapshotBundleId } = manifest
  const baseline = { ...request, syncSpaceId, snapshotBundleId }
  stagePagedSources(operationEvidence(deps), { manifest, store, now })
  const lanes = installOrder(manifest.lanes.map(lane => lane.replicationLaneId).filter(lane => selected.has(lane)))
  rebuildAliases(deps, baseline)
  let count = 0
  for (const lane of lanes) {
    installPagedBlobs(deps, baseline, lane)
    count += installEntities(deps, baseline, lane)
    installPagedRegisters(deps, baseline, lane)
  }
  for (const lane of deletionOrder(lanes)) installDeletions(deps, baseline, lane)
  for (const lane of lanes) reconcileAliases(deps, baseline, lane)
  if (selected.has('CONFIG')) {
    snapshotInstallOnce(deps.database, { manifest, name: 'config', budget: store.lifecycle.budget },
      () => installConfig(deps, baseline, live => configEntities(deps, baseline, live)))
  }
  return count
}

/** 先恢复全部边再按类型重算一次，避免逐边重建整张图。 */
function rebuildAliases(deps: InstallDependencies, input: Baseline): void {
  const { snapshotBundleId, syncSpaceId, store, now } = input
  const types = new Set<SyncEntityType>()
  for (const record of store.records({ snapshotBundleId, lane: 'CORE_META', kind: 'ALIAS_EDGE' })) {
    const payload = record.value as unknown as SyncAliasEdgePayloadV1
    deps.aliases.recordSnapshotEdge({ syncSpaceId, payload, sourceOperationId: null, now, deferProjection: true })
    types.add(payload.targetEntityType)
  }
  for (const type of types) deps.aliases.rebuild(syncSpaceId, type, now)
}

/** 所有墓碑都已恢复后才沿着别名传播删除，避免删除还在等待写入的父实体。 */
function reconcileAliases(deps: InstallDependencies, input: Baseline, lane: string): void {
  const { snapshotBundleId, syncSpaceId, store, now } = input
  for (const { value } of store.records({ snapshotBundleId, lane, kind: 'ALIAS_EDGE' })) {
    deps.aliases.reconcileDeleteWins(syncSpaceId, { entityType: value.targetEntityType as SyncEntityType,
      syncId: String(value.leftSyncId), generation: Number(value.leftGeneration) }, now)
  }
}

/** 各实体类型沿用既有稳定键与阶段名，旧进程断点可以直接接续。 */
function installEntities(deps: InstallDependencies, input: Baseline, lane: string): number {
  const { manifest, store, snapshotBundleId } = input
  let count = 0
  for (const entityType of PROJECTED) {
    const phase = { manifest, name: `entity:${lane}:${entityType}`, budget: store.lifecycle.budget }
    const records = store.records({ snapshotBundleId, lane, kind: 'ENTITY', entityType, stableKeyOrder: true })
    count += applySnapshotRecords(deps.database, phase, { records, write(rows) {
      const ids = entityType === 'article' ? rows.map(row => String(row.value.entitySyncId)) : []
      const batch = new SnapshotEntityBatch(deps, input, ids)
      for (const record of rows) batch.paged(input, lane, record)
    } })
  }
  return count
}

/** 清除业务行与记录墓碑同批提交，同一包内较新的 AI 身份用精确代次的只读索引证明。 */
function installDeletions(deps: InstallDependencies, input: Baseline, lane: string): void {
  const { manifest, store, snapshotBundleId } = input
  const deletes = new SnapshotDeletions(deps)
  const scope: SnapshotDeleteScope = { ...input, hasEntity: (entityType, entitySyncId, generation) =>
    !store.derived.entities({ snapshotBundleId, lane, entityType, entitySyncId, generation }).next().done }
  for (const entityType of DELETE_TYPES) {
    const records = store.records({ snapshotBundleId, lane, kind: 'TOMBSTONE', entityType })
    const phase = { manifest, name: `delete:${lane}:${entityType}`, budget: store.lifecycle.budget }
    applySnapshotRecords(deps.database, phase, { records, write(batch) {
      for (const item of batch) deletes.restore(scope, item.value as unknown as SnapshotTombstone)
    } })
  }
}

/** 先按配置身份裁决，再合并同代父订阅的原子槽位，不能让已删除的配置参与选胜。 */
function* configEntities(deps: InstallDependencies, input: Baseline,
  live: (value: Record<string, unknown>) => boolean): Generator<LegacyEntity> {
  const { snapshotBundleId, syncSpaceId, store } = input
  for (const record of store.records({ snapshotBundleId, lane: 'CONFIG', kind: 'ENTITY' })) {
    if (!live(record.value)) continue
    const members = deps.aliases.componentMembers({
      syncSpaceId, entityType: record.value.entityType as SyncEntityType,
      syncId: String(record.value.entitySyncId), generation: Number(record.value.generation)
    })
    const value = pagedAliasProjection({ store, bundleId: snapshotBundleId, lane: 'CONFIG', entity: record, members })
    yield projectPagedFeedConfig({ store, bundleId: snapshotBundleId, entity: { ...record, value }, live,
      members: parent => deps.aliases.componentMembers({
        syncSpaceId, entityType: 'feed', syncId: parent.id, generation: parent.generation
      }) }) as unknown as LegacyEntity
  }
}
