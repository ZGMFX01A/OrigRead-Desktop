import type { LegacySources } from './sync-legacy-working-evidence'
import { coverageDominates, type SyncSnapshotBundleWire, type SyncSnapshotShardWire,
  type SyncSnapshotStreamManifestWire } from '../../shared/sync-protocol'
import { SYNC_REPLICATION_LANES, type SyncReplicationLane } from '../../shared/sync-runtime'
import { LegacyRecoveryGraph } from './sync-legacy-recovery-graph'
import { encodeGenesisFrontiers } from './sync-genesis-codec'
import { type GenesisAuthor, stableJson } from './sync-genesis-model'
import { inspectLegacyConfig } from './sync-genesis-config-proof'
import { genesisAuthor } from './sync-genesis-authority'
import { legacyBaselines } from './sync-legacy-genesis'
import { describeLegacy, legacyHeader, legacyShard } from './sync-legacy-genesis-export'
import { deletionSummary, persistedShard, sortSnapshotFieldVersions } from './sync-legacy-genesis-shards'
import { mergeLegacyFields } from './sync-legacy-merge-fields'
import { aliasMembers, forwardingDeletions, mergeActorFrontiers, mergeBlobIndexes, mergeCausal, mergeSummaries } from './sync-legacy-merge-metadata'
import { sha256Hex } from './sync-operation-canonicalizer'
import { selectedCoverage } from './sync-snapshot-selection'
import { SNAPSHOT_HASH_SCHEMA_VERSION, snapshotShardContentHash } from './sync-snapshot-wire'

export interface LegacyRecoveryTarget {
  readonly verified?: LegacySources
  readonly manifest: SyncSnapshotBundleWire | SyncSnapshotStreamManifestWire
  load(lane: string): SyncSnapshotShardWire
}

export interface LegacyMerge {
  readonly localSnapshotBundleId: string
  readonly target: LegacyRecoveryTarget
  readonly selectedLanes: ReadonlySet<SyncReplicationLane>
  readonly now: number
}

/** 旧恢复标识沿用双方固定根与有序域集合摘要的前 24 个十六进制字符。 */
const MERGE_SUFFIX = 24
/** 首版无基线 ID 的输入仍使用既有字段 token 命名空间；不能将该占位符宣称为观察事实。 */
const LEGACY_TOKEN_BASELINE = 'remote-legacy-baseline'

/** 远端数据来自刚完成正式校验的同一读取器，不能按最新头重新抓取另一份正文。 */
export function mergeLegacy(source: GenesisAuthor, input: LegacyMerge): string {
  const { localSnapshotBundleId: id, target, selectedLanes, now } = input
  const { bundle, manifest: local } = describeLegacy(source.runtime, { snapshotBundleId: id, selectedLanes })
  const remote = target.manifest
  if (bundle.syncSpaceId !== remote.syncSpaceId) throw new Error('REBASE_UNSAFE: cannot merge Snapshots from different Sync Spaces')
  genesisAuthor(source, bundle.syncSpaceId)
  const lanes = [...selectedLanes].sort()
  const stamp = sha256Hex(stableJson({ localRootHash: local.rootHash, targetRootHash: remote.rootHash, lanes })).slice(0, MERGE_SUFFIX)
  const bundleId = id + ':merge:' + stamp
  const prior = source.runtime.snapshots.findSnapshotBundle(bundleId)
  if (prior) return describeLegacy(source.runtime, { snapshotBundleId: bundleId, selectedLanes }).manifest.snapshotBundleId
  // 标识使用原字典序，实际裁决按父域优先顺序，避免先序列化已失去订阅的文章。
  const graph = new LegacyRecoveryGraph(selectedLanes)
  // 先按原始输入解释各自别名；CORE_META 本次只取一次。
  const left = legacyShard(source.runtime, id, 'CORE_META')
  const right = target.load('CORE_META')
  const aliases = { local: aliasMembers(left), target: aliasMembers(right) }
  const shards = SYNC_REPLICATION_LANES.filter(lane => selectedLanes.has(lane)).map(lane => mergeLane(graph, {
    lane, space: bundle.syncSpaceId, now, aliases, verified: target.verified,
    local: lane === 'CORE_META' ? left : legacyShard(source.runtime, id, lane),
    target: lane === 'CORE_META' ? right : target.load(lane),
    localBaselineId: bundle.genesisBaselineId, targetBaselineId: remote.genesisBaselineId,
    frontier: mergeActorFrontiers(local.coverage[lane] ?? {}, remote.coverage[lane] ?? {})
  }))
  const merged = { ...bundle, snapshotBundleId: bundleId, snapshotClass: 'WORKING' as const, policyHash: local.policyHash,
    authStabilityCheckpointId: null, capturedAt: now, createdAt: now }
  const header = legacyHeader(merged, local.crossDbCutId!, shards)
  if (!coverageDominates(header.coverage, local.coverage) ||
    !coverageDominates(header.coverage, selectedCoverage(remote.coverage, selectedLanes))) {
    throw new Error('REBASE_UNSAFE: merged recovery Snapshot does not dominate both inputs')
  }
  source.runtime.writeTransaction(() => {
    source.runtime.snapshots.upsertSnapshotBundle({ ...merged, rootHash: header.rootHash })
    for (const shard of shards) source.runtime.snapshots.upsertSnapshotShard(persistedShard({ bundleId, space: bundle.syncSpaceId, now }, shard))
  })
  return bundleId
}

/** 每个域独立合并基线观察、前缀、墓碑和候选；未选择的域不借道 CORE_META 传播。 */
function mergeLane(graph: LegacyRecoveryGraph, input: {
  lane: SyncReplicationLane; local: SyncSnapshotShardWire; target: SyncSnapshotShardWire; space: string; now: number
  verified?: LegacySources; aliases: { local: ReadonlySet<string>; target: ReadonlySet<string> }
  localBaselineId: string; targetBaselineId: string | null; frontier: Record<string, number>
}): SyncSnapshotShardWire {
  const { lane, local, target, now } = input
  const summary = mergeSummaries(local, target, now)
  const { generations } = summary
  const payload = mergeLegacyFields({ ...input, deleted: summary.deleted, targetBaselineId: input.targetBaselineId ?? LEGACY_TOKEN_BASELINE })
  const { entities, fieldVersions, deleted } = graph.reconcile(payload, summary)
  entities.sort((a, b) => a.entityType.localeCompare(b.entityType) || a.entitySyncId.localeCompare(b.entitySyncId) || a.generation - b.generation)
  for (const row of [...entities, ...deleted]) {
    const key = row.entityType + ':' + row.entitySyncId
    generations.set(key, Math.max(generations.get(key) ?? 0, row.generation))
  }
  const observed = new Set([input.localBaselineId, ...legacyBaselines(local.genesisCoverageJson), ...legacyBaselines(target.genesisCoverageJson)])
  if (input.targetBaselineId) observed.add(input.targetBaselineId)
  const baselines = [...observed].sort()
  const wire = { replicationLaneId: lane, frontierJson: encodeGenesisFrontiers({ [lane]: input.frontier }),
    entityStateJson: stableJson({ schemaVersion: 1, lane, entities }),
    fieldVersionStateJson: stableJson(sortSnapshotFieldVersions(fieldVersions)),
    causalMetadataJson: mergeCausal(input, baselines),
    genesisCoverageJson: stableJson({ schemaVersion: 2, genesisBaselines: baselines, entityCount: entities.length }),
    ...deletionSummary(forwardingDeletions(deleted, summary.unproven), Object.fromEntries(generations)),
    ...mergeBlobIndexes(input, entities), contentHash: '' }
  inspectLegacyConfig(wire)
  return { ...wire, contentHash: snapshotShardContentHash(wire, SNAPSHOT_HASH_SCHEMA_VERSION) }
}
