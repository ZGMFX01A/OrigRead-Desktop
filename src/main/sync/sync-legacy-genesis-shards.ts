import type { DatabaseSync } from 'node:sqlite'
import type { SyncSnapshotShardWire } from '../../shared/sync-protocol'
import { SYNC_REPLICATION_LANES, type SyncReplicationLane, type SyncSnapshotShardRecord } from '../../shared/sync-runtime'
import type { GenesisFieldVersionSnapshot } from './sync-genesis-field-capture'
import type { DesktopGenesisCut } from './sync-runtime-coordinator'
import { encodeGenesisFrontiers } from './sync-genesis-codec'
import { type GenesisEntity, type GenesisSource, type FixedGenesis, type SnapshotTombstoneRow,
  snapshotEntityTypesForLane, stableJson } from './sync-genesis-model'
import { projectGenesis } from './sync-genesis-projection'
import { SNAPSHOT_HASH_SCHEMA_VERSION, snapshotShardContentHash } from './sync-snapshot-wire'

/** 历史与当前候选按实体、代次、字段、来源稳定排序，避免数据库返回顺序改变签名。 */
export function sortSnapshotFieldVersions(
  values: GenesisFieldVersionSnapshot[]
): GenesisFieldVersionSnapshot[] {
  return [...values].sort((left, right) =>
    left.entityType.localeCompare(right.entityType) ||
    left.entitySyncId.localeCompare(right.entitySyncId) ||
    left.entityGeneration - right.entityGeneration ||
    left.fieldId.localeCompare(right.fieldId) || left.versionToken.localeCompare(right.versionToken)
  )
}

/** 旧协议的合并摘要与独立摘要必须由相同的墓碑/代次事实派生。 */
type WireDeletion = Omit<SnapshotTombstoneRow, 'versionToken'> & { versionToken?: string }
export function deletionSummary(deleted: WireDeletion[], generations: Record<string, number>) {
  return { deletionGenerationSummaryJson: stableJson({ schemaVersion: 1, deleted, generations }),
    deletionSummaryJson: stableJson(deleted), generationSummaryJson: stableJson(generations) }
}

/** 写库只保留合并摘要，传输的两列在读回时按原序列化规则重建。 */
export function persistedShard(input: { bundleId: string; space: string; now: number }, shard: SyncSnapshotShardWire): SyncSnapshotShardRecord {
  return { snapshotBundleId: input.bundleId, syncSpaceId: input.space, createdAt: input.now,
    replicationLaneId: shard.replicationLaneId as SyncReplicationLane, frontierJson: shard.frontierJson,
    entityStateJson: shard.entityStateJson, fieldVersionStateJson: shard.fieldVersionStateJson,
    causalMetadataJson: shard.causalMetadataJson, genesisCoverageJson: shard.genesisCoverageJson,
    deletionGenerationSummaryJson: shard.deletionGenerationSummaryJson, blobManifestIndexJson: shard.blobManifestIndexJson!,
    blobReferenceIndexJson: shard.blobReferenceIndexJson!, contentHash: shard.contentHash }
}

/** 只在 CORE_META 保存双方身份与代次，实体域不得生成新别名。 */
function aliases(database: DatabaseSync, cut: DesktopGenesisCut) {
  return database.prepare(`SELECT entity_type,left_sync_id,left_generation,right_sync_id,right_generation
    FROM sync_alias_edge WHERE sync_space_id=? ORDER BY entity_type,left_generation,left_sync_id,right_sync_id`)
    .all(cut.syncSpaceId).map(row => ({ targetEntityType: row.entity_type, leftSyncId: row.left_sync_id,
      leftGeneration: row.left_generation, rightSyncId: row.right_sync_id, rightGeneration: row.right_generation }))
}

/** 删除代次优先于旧实体代次，同步迁移后的复活实体保留更高代次。 */
function generations(database: DatabaseSync, scope: { lane: SyncReplicationLane; space: string }, entities: GenesisEntity[]) {
  const types = snapshotEntityTypesForLane(scope.lane)
  const deleted = database.prepare(`SELECT entity_type,entity_sync_id,generation,version_token,deleted_at
    FROM sync_entity_tombstone WHERE sync_space_id=? AND entity_type IN (SELECT value FROM json_each(?))
    ORDER BY entity_type,entity_sync_id`).all(scope.space, JSON.stringify(types)).map(row => ({
      entityType: String(row.entity_type), entitySyncId: String(row.entity_sync_id), generation: Number(row.generation),
      versionToken: String(row.version_token), deletedAt: Number(row.deleted_at)
    }))
  const index = new Map(entities.map(row => [row.entityType + ':' + row.entitySyncId, row.generation]))
  for (const row of deleted) {
    const key = row.entityType + ':' + row.entitySyncId
    index.set(key, Math.max(index.get(key) ?? 0, row.generation))
  }
  return deletionSummary(deleted, Object.fromEntries(index))
}

/** 旧读端仍消费 genesisBaselineId；多代历史按本域写入已有的 genesisBaselines 契约。 */
export function legacyGenesisShards(source: GenesisSource, fixed: FixedGenesis): SyncSnapshotShardWire[] {
  const { lanes, observed, blobState } = projectGenesis(source, fixed)
  const { cut } = fixed
  const database = source.runtime.databaseHandle()
  return SYNC_REPLICATION_LANES.map(lane => {
    const { entities, fieldVersions } = lanes[lane]
    const genesisBaselines = [...new Set([...(observed[lane] ?? []), cut.genesisBaselineId])].sort()
    const indexes = blobState.snapshotIndexes(cut.syncSpaceId, lane)
    const wire = { replicationLaneId: lane, frontierJson: encodeGenesisFrontiers({ [lane]: cut.laneFrontiers[lane] ?? {} }),
      entityStateJson: stableJson({ schemaVersion: 1, lane, entities }),
      fieldVersionStateJson: stableJson(sortSnapshotFieldVersions(fieldVersions)),
      causalMetadataJson: stableJson({ schemaVersion: 1, crossDbCutId: cut.crossDbCutId, capturedAt: cut.capturedAt,
        aliasEdges: lane === 'CORE_META' ? aliases(database, cut) : [], observedGenesisBaselinesByLane: { [lane]: genesisBaselines } }),
      genesisCoverageJson: stableJson({ schemaVersion: 1, genesisBaselineId: cut.genesisBaselineId, genesisBaselines, entityCount: entities.length }),
      ...generations(database, { lane, space: cut.syncSpaceId }, entities), blobManifestIndexJson: indexes.manifestIndexJson,
      blobReferenceIndexJson: indexes.referenceIndexJson, contentHash: '' }
    return { ...wire, contentHash: snapshotShardContentHash(wire, SNAPSHOT_HASH_SCHEMA_VERSION) }
  })
}
