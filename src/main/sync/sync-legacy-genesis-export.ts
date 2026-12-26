import type { SyncSnapshotShardWire, SyncSnapshotStreamManifestWire,
  SyncSnapshotShardDescriptorWire } from '../../shared/sync-protocol'
import type { SyncReplicationLane, SyncSnapshotBundleRecord } from '../../shared/sync-runtime'
import { legacyLanes } from './sync-snapshot-selection'
import { genesisAuthor, requirePromotionProof, type PromotionProof } from './sync-genesis-authority'
import { inspectLegacyConfig } from './sync-genesis-config-proof'
import { type GenesisAuthor, narrowedIdentity, stableJson } from './sync-genesis-model'
import { SNAPSHOT_HASH_SCHEMA_VERSION, snapshotBundleFromStreamManifest, snapshotCoverageCommitment,
  snapshotCoverageFromShards, snapshotRootHash, snapshotShardContentHash, snapshotSigningChunks } from './sync-snapshot-wire'
import type { SyncRuntimeRepository } from './sync-runtime-repository'

export interface LegacyScope { snapshotBundleId: string; selectedLanes?: ReadonlySet<SyncReplicationLane> }
export interface LegacyPromotion extends LegacyScope {
  checkpointId: string
  now: number
  snapshotClass: PromotionProof['snapshotClass']
}

/** 流式和整包都从相同的轻量描述符构造根及覆盖向量，预览不读取正文。 */
export function legacyHeader(bundle: SyncSnapshotBundleRecord, crossDbCutId: string,
  descriptors: SyncSnapshotShardDescriptorWire[]): SyncSnapshotStreamManifestWire {
  const shards = descriptors.map(item => ({ ...item, entityStateJson: '', fieldVersionStateJson: '',
    causalMetadataJson: '', genesisCoverageJson: '', deletionGenerationSummaryJson: '' }))
  const coverage = snapshotCoverageFromShards(shards)
  const unsigned: SyncSnapshotStreamManifestWire = {
    sourceSnapshotBundleId: bundle.snapshotBundleId, snapshotBundleId: bundle.snapshotBundleId,
    syncSpaceId: bundle.syncSpaceId, snapshotClass: bundle.snapshotClass, genesisBaselineId: bundle.genesisBaselineId,
    rootHash: '', policyHash: bundle.policyHash, capturedAt: bundle.capturedAt, shardDescriptors: descriptors,
    coverage, hashSchemaVersion: SNAPSHOT_HASH_SCHEMA_VERSION, schemaVersion: 1, snapshotEpoch: 1, crossDbCutId,
    requiredCoreShardIds: ['AUTH', 'CORE_META'], authStabilityCheckpoint: bundle.authStabilityCheckpointId ?? null,
    coverageCommitment: bundle.snapshotClass === 'BOOTSTRAP_RECOVERY' ? snapshotCoverageCommitment(coverage) : null,
    authorDeviceId: null, authorSignature: null
  }
  return { ...unsigned, rootHash: snapshotRootHash(snapshotBundleFromStreamManifest(unsigned, shards)) }
}

/** 原根校验先于任何收窄，不能将被替换的描述符作为新视图重签。 */
export function describeLegacy(runtime: SyncRuntimeRepository, scope: LegacyScope) {
  const { snapshotBundleId, selectedLanes } = scope
  const bundle = runtime.snapshots.findSnapshotBundle(snapshotBundleId)
  if (!bundle) throw new Error('Snapshot bundle not found: ' + snapshotBundleId)
  const session = runtime.snapshots.findGenesisSession(bundle.genesisSessionId)
  if (session?.syncSpaceId !== bundle.syncSpaceId || session.genesisBaselineId !== bundle.genesisBaselineId) {
    throw new Error('Genesis session is missing for Snapshot bundle: ' + snapshotBundleId)
  }
  const all = runtime.snapshots.listSnapshotShardDescriptors(snapshotBundleId)
  if (!all.length) throw new Error('Snapshot bundle has no shards: ' + snapshotBundleId)
  const full = legacyHeader(bundle, session.crossDbCutId, all)
  if (full.rootHash !== bundle.rootHash) throw new Error('SNAPSHOT_CORRUPTED: persisted Snapshot rootHash does not match streamed manifest')
  const selected = exportLanes(all, selectedLanes)
  const descriptors = all.filter(item => selected.has(item.replicationLaneId))
  if (selected.size === all.length) return { bundle, manifest: full }
  if (bundle.snapshotClass === 'BOOTSTRAP_RECOVERY') throw new Error('REBASE_UNSAFE: recovery scope must be determined before OWNER acceptance')
  const scoped = legacyHeader({ ...bundle, ...narrowedIdentity(bundle, selected) }, session.crossDbCutId, descriptors)
  return { bundle, manifest: { ...scoped, sourceSnapshotBundleId: snapshotBundleId } }
}

/** 两个旧入口都校验实际载荷承诺及历史配置，不能把损坏内容改算摘要后签给对端。 */
export function legacyShard(runtime: SyncRuntimeRepository, id: string, lane: string): SyncSnapshotShardWire {
  const shard = runtime.snapshots.findSnapshotShard(id, lane)
  if (!shard) throw new Error(`Snapshot shard not found: ${id}/${lane}`)
  const { snapshotBundleId, syncSpaceId, createdAt, ...columns } = shard
  const summary = JSON.parse(shard.deletionGenerationSummaryJson)
  const wire = { ...columns, deletionSummaryJson: stableJson(summary.deleted ?? []),
    generationSummaryJson: stableJson(summary.generations ?? {}) }
  if (wire.contentHash !== snapshotShardContentHash(wire, SNAPSHOT_HASH_SCHEMA_VERSION)) {
    throw new Error('SNAPSHOT_CORRUPTED: persisted shard contentHash does not match its payload')
  }
  inspectLegacyConfig(wire)
  return wire
}

/** 两种旧入口均逐片签同一规范字节，整包才保留已读分片；不做第二次全包序列化。 */
export function signLegacy(source: GenesisAuthor, scope: LegacyScope, retain?: SyncSnapshotShardWire[]): SyncSnapshotStreamManifestWire {
  const { manifest } = describeLegacy(source.runtime, scope)
  const authorDeviceId = genesisAuthor(source, manifest.syncSpaceId)
  const unsigned = { ...manifest, authorDeviceId }
  const chunks = snapshotSigningChunks(unsigned, lane => {
    const shard = legacyShard(source.runtime, scope.snapshotBundleId, lane)
    retain?.push(shard)
    return shard
  })
  return { ...unsigned, authorSignature: source.signingKeys.signChunksBase64(authorDeviceId, chunks) }
}

/** 晋升只复制选中分片。相同 ID 的完整晋升只更新目录，不重写原始大字段。 */
export function promoteLegacy(source: GenesisAuthor, input: LegacyPromotion): string {
  const { runtime } = source
  // 完整性检查在写锁之外逐片完成。签名时仍按真实载荷复核，不缓存大字段。
  const original = describeLegacy(runtime, input)
  for (const descriptor of original.manifest.shardDescriptors) {
    legacyShard(runtime, input.snapshotBundleId, descriptor.replicationLaneId)
  }
  return runtime.writeTransaction(() => {
    const { bundle, manifest } = describeLegacy(runtime, input)
    if (manifest.rootHash !== original.manifest.rootHash) throw new Error('SNAPSHOT_CONFLICT: promotion source changed')
    if (bundle.snapshotClass !== 'WORKING' && bundle.snapshotClass !== input.snapshotClass) {
      throw new Error('Only WORKING Snapshot can be promoted to ' + input.snapshotClass)
    }
    genesisAuthor(source, bundle.syncSpaceId)
    requirePromotionProof(runtime, { ...input, source: manifest, bundleId: manifest.snapshotBundleId })
    const snapshotBundleId = manifest.snapshotBundleId
    runtime.snapshots.upsertSnapshotBundle({ ...bundle, snapshotBundleId, snapshotClass: input.snapshotClass, policyHash: manifest.policyHash,
      rootHash: manifest.rootHash, authStabilityCheckpointId: input.checkpointId, createdAt: input.now })
    if (snapshotBundleId !== bundle.snapshotBundleId) {
      runtime.snapshots.copySnapshotShards(bundle.snapshotBundleId, snapshotBundleId, manifest.shardDescriptors.map(row => row.replicationLaneId))
    }
    return snapshotBundleId
  })
}

/** 旧版导出对选定域执行精确匹配；安装投影的依赖关系由接收方核对。 */
function exportLanes(all: SyncSnapshotShardDescriptorWire[], requested?: ReadonlySet<SyncReplicationLane>) {
  const lanes = legacyLanes(all.map(item => item.replicationLaneId))
  if (!requested) return new Set(lanes)
  for (const lane of requested) if (!lanes.includes(lane)) throw new Error('Snapshot scope contains an unknown lane: ' + lane)
  for (const lane of ['AUTH', 'CORE_META'] as const) {
    if (!requested.has(lane)) throw new Error('Snapshot scope must include required core shard: ' + lane)
  }
  return requested
}
