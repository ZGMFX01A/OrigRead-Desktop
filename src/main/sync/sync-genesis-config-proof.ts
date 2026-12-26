import type { SyncSnapshotShardWire, SyncOperationEnvelope } from '../../shared/sync-protocol'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import { requireExportableConfig, requireExportableConfigField, requireExportableOperation } from './sync-config-export'
import { decodeLegacyShard } from './sync-legacy-install-codec'
import { legacyMapRows } from './sync-legacy-alias-fields'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'

/** 两个含来源配置的域。正文、聊天和附件内容不参加配置凭据检查。 */
const CONFIG_LANES = ['LIBRARY', 'CONFIG']

/** 败者和原签名载荷也会随快照传输，禁止只检查当前物化值。 */
function inspectCandidate(value: Record<string, unknown>, type: string): void {
  requireExportableConfigField({ type, field: String(value.fieldId), valueJson: String(value.valueJson) })
  if (value.sourceOperation) requireExportableOperation(value.sourceOperation as SyncOperationEnvelope)
}

/** 旧签名快照可能早于凭据规则。首版字段可省略类型，按同一分片内唯一的实体身份还原。 */
export function inspectLegacyConfig(shard: SyncSnapshotShardWire): void {
  if (!CONFIG_LANES.includes(shard.replicationLaneId)) return
  const { entities, raw } = decodeLegacyShard(shard)
  const types = new Map<string, string>()
  for (const entity of entities) {
    requireExportableConfig(entity.entityType, entity.fields)
    types.set(entity.entitySyncId, types.has(entity.entitySyncId) ? '' : entity.entityType)
  }
  if (!raw) return
  const fields = Array.isArray(raw) ? raw : legacyMapRows(raw, entities)
  for (const field of fields) {
    const type = field.entityType ?? types.get(field.entitySyncId)
    if (!type) throw new Error('SNAPSHOT_CORRUPTED: ambiguous configuration field')
    inspectCandidate(field, type)
  }
}

/** 紧凑索引仅展开配置实体、字段及其链接来源；同一不可变根在多页重发时不重复扫描。 */
export class PagedConfigProof {
  private recent?: { readonly bundle: string; readonly revision: number; readonly root: string }

  /** 授权由调用者每次重验；这里只复用同一页库同一修订的凭据结论。 */
  check(store: SyncPagedSnapshotStore, manifest: SyncPagedSnapshotManifest): void {
    const { snapshotBundleId: bundle, rootHash: root } = manifest
    const revision = store.derivedRevision(bundle)
    if (this.recent?.bundle === bundle && this.recent.revision === revision && this.recent.root === root && store.reusable(manifest)) return
    for (const { replicationLaneId: lane } of manifest.lanes) {
      inspectConfigLane(store, bundle, lane)
    }
    this.recent = { bundle, revision, root }
  }
}

/** 分页记录已有严格的业务类型约束，按固定域和类别定位，无需读取其他页的正文。 */
export function inspectConfigLane(store: SyncPagedSnapshotStore, snapshotBundleId: string, lane: string): void {
  if (!CONFIG_LANES.includes(lane)) return
  for (const { value } of store.compactRecords({ snapshotBundleId, lane, kind: 'ENTITY' })) {
    requireExportableConfig(String(value.entityType), value.fields)
  }
  for (const { value } of store.records({ snapshotBundleId, lane, kind: 'FIELD_VERSION' })) {
    inspectCandidate(value, String(value.entityType))
  }
}
