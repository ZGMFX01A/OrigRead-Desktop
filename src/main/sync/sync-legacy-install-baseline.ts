import { legacyBaselines } from './sync-legacy-genesis'
import type { SyncSnapshotShardWire } from '../../shared/sync-protocol'
import type { SyncReplicationLane } from '../../shared/sync-runtime'
import type { SyncAliasEdgePayloadV1 } from './sync-alias-protocol'
import { legacyMapRows, projectLegacyAliases, readLegacyRegisters, restoreLegacyRegisters, type LegacyEntity } from './sync-legacy-alias-fields'
import { verifyLegacyWorking, type LegacySources } from './sync-legacy-working-evidence'
import { decodeLegacyShard, legacyTombstones } from './sync-legacy-install-codec'
import { legacyAuthObjects, requireLedger } from './sync-snapshot-install-auth'
import { installLegacyBlobs } from './sync-snapshot-install-blobs'
import { SnapshotDeletions } from './sync-snapshot-install-deletions'
import { SnapshotEntityBatch } from './sync-snapshot-install-entities'
import { persistSnapshotCatalog } from './sync-snapshot-install-journal'
import { type InstallDependencies, type LegacyInstall, SnapshotCorruptedError } from './sync-snapshot-install-model'
import { CONFIG_TYPES, deletionOrder, ENTITY_TYPES, rank } from './sync-snapshot-selection'

/** 旧数组保留所有候选；旧映射只允许使用同一分片中对应业务列的原值。 */
function decodedRegisters(input: LegacyInstall, raw: unknown, entities: LegacyEntity[]) {
  if (raw === undefined) return
  try {
    const rows = Array.isArray(raw) ? raw : legacyMapRows(raw, entities)
    const registers = readLegacyRegisters({ space: input.syncSpaceId, now: input.now }, entities, rows)
    return { registers, map: !Array.isArray(raw) }
  } catch (error) {
    // 解码和归属校验失败属于输入损坏；存储失败不在这里包装。
    throw new SnapshotCorruptedError(`Failed to parse fieldVersionStateJson: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 只在校验器确实需要临时授权证据时迭代选中阅读库域，不加载暂停的业务字段。 */
function* workingLanes(input: LegacyInstall) {
  for (const lane of input.lanes) {
    if (!input.selected.has(lane) || (lane !== 'LIBRARY' && lane !== 'ARTICLE_STATE')) continue
    const { entities, raw } = decodeLegacyShard(input.load(lane))
    const fields = decodedRegisters(input, raw, entities)
    if (fields) yield { lane, ...fields }
  }
}

/** 包含未经稳定授权的可逆字段时，必须在覆盖任何本机状态前取得原操作与撤销证据。 */
export function verifyWorkingSources(deps: InstallDependencies, input: LegacyInstall): LegacySources {
  return verifyLegacyWorking(deps, input.bundle, workingLanes(input))
}

/** 保存全部签名分片，包括本次未投影的范围。 */
function persistShard(deps: InstallDependencies, input: LegacyInstall, shard: SyncSnapshotShardWire): void {
  const { bundle, now } = input
  deps.runtime.upsertSnapshotShard({
    snapshotBundleId: bundle.snapshotBundleId,
    syncSpaceId: bundle.syncSpaceId,
    replicationLaneId: shard.replicationLaneId as SyncReplicationLane,
    frontierJson: shard.frontierJson,
    entityStateJson: shard.entityStateJson,
    fieldVersionStateJson: shard.fieldVersionStateJson,
    causalMetadataJson: shard.causalMetadataJson,
    genesisCoverageJson: shard.genesisCoverageJson,
    deletionGenerationSummaryJson: shard.deletionGenerationSummaryJson,
    blobManifestIndexJson: shard.blobManifestIndexJson ?? '[]',
    blobReferenceIndexJson: shard.blobReferenceIndexJson ?? '[]',
    contentHash: shard.contentHash,
    createdAt: now
  })
}

/** 旧格式在因果元数据中保存别名边；同一分片按稳定顺序恢复。 */
function restoreAliases(deps: InstallDependencies, input: LegacyInstall, causalMetadataJson: string): void {
  if (!causalMetadataJson?.trim() || causalMetadataJson.trim() === '{}') return
  let edges: SyncAliasEdgePayloadV1[]
  try {
    const parsed = JSON.parse(causalMetadataJson) as { aliasEdges?: SyncAliasEdgePayloadV1[] }
    edges = [...(parsed.aliasEdges ?? [])].sort((a, b) =>
      a.targetEntityType.localeCompare(b.targetEntityType) ||
      a.leftGeneration - b.leftGeneration ||
      a.leftSyncId.localeCompare(b.leftSyncId) ||
      a.rightSyncId.localeCompare(b.rightSyncId))
  } catch (error) {
    // 只翻译旧分片的反序列化错误，别名写入和删除联动仍由外层事务处理。
    throw new SnapshotCorruptedError('Failed to parse Alias Edge snapshot state: ' + (error instanceof Error ? error.message : String(error)))
  }
  for (const edge of edges) deps.aliases.applyEdge(input.syncSpaceId, edge, { now: input.now })
}

/** 同一原始分片只做一次业务解码；授权校验不授予权限，别名投影不覆盖成员各自的寄存器。 */
function projectShard(deps: InstallDependencies, input: LegacyInstall & { originals: LegacySources }, shard: SyncSnapshotShardWire) {
  const lane = shard.replicationLaneId
  installLegacyBlobs(deps, input, shard)
  const { entities, raw } = decodeLegacyShard(shard)
  entities.sort((a, b) => rank(ENTITY_TYPES, a.entityType) - rank(ENTITY_TYPES, b.entityType))
  if (lane === 'AUTH') requireLedger(deps.runtime, input.syncSpaceId, legacyAuthObjects(entities))
  const fields = decodedRegisters(input, raw, entities)
  if (!fields) return entities
  const restored = restoreLegacyRegisters(deps.state, fields.registers, input.originals)
  return projectLegacyAliases({ database: deps.database, space: input.syncSpaceId }, entities, restored)
}

/** 记录本包真实物化的 AI 代次，不能借用旧库中的身份推断快照包含复活实体。 */
function writeRows(deps: InstallDependencies, input: LegacyInstall, lane: { name: string; rows: LegacyEntity[]; ai: Map<string, number> }) {
  const articles = lane.rows.filter(row => row.entityType === 'article').map(row => row.entitySyncId)
  const batch = new SnapshotEntityBatch(deps, input, articles)
  let count = 0
  for (const entity of lane.rows) {
    if (CONFIG_TYPES.has(entity.entityType) || entity.entityType === 'auth_ledger') continue
    batch.legacy(entity)
    if (lane.name === 'AI_HISTORY') lane.ai.set(entity.entityType + ':' + entity.entitySyncId, entity.generation ?? 0)
    count++
  }
  return count
}

/** 依赖顺序安装整包；第二遍只保留删除清单及 CONFIG 投影，流式来源无需加载第三遍分片。 */
export function installLegacyBaseline(deps: InstallDependencies, input: LegacyInstall, originals: LegacySources) {
  persistSnapshotCatalog(deps.runtime, input.bundle, input.now)
  const ai = new Map<string, number>()
  const deletions = new Map<string, string>()
  let config: LegacyEntity[] = []
  let count = 0
  for (const name of input.lanes) {
    const shard = input.load(name)
    persistShard(deps, input, shard)
    if (!input.selected.has(name)) continue
    // 选中域的创世证据将进入后续操作的因果向量，须在提交 READY 前确认可解码。
    legacyBaselines(shard.genesisCoverageJson)
    const rows = projectShard(deps, { ...input, originals }, shard)
    count += writeRows(deps, input, { name, rows, ai })
    if (name === 'CONFIG') config = rows
    restoreAliases(deps, input, shard.causalMetadataJson)
    deletions.set(name, shard.deletionGenerationSummaryJson)
  }
  const owner = new SnapshotDeletions(deps)
  const scope = { ...input, hasEntity: (type: string, id: string, generation: number) => ai.get(type + ':' + id) === generation }
  for (const lane of deletionOrder([...deletions.keys()])) {
    for (const tombstone of legacyTombstones(deletions.get(lane)!)) owner.restore(scope, tombstone)
  }
  // 全部投影落库后才标记原操作为已应用，失败与业务行一起回滚。
  for (const original of originals.values()) {
    deps.apply!.restoreSnapshotOperation(original, { now: input.now, resolvePeerKey: (space, device) => deps.state.findPeer(space, device) })
  }
  deps.state.rebaseSnapshotCoverage(input.syncSpaceId, input.bundle.coverage, input.now)
  return { count, config }
}
