import { syncPayloadBlobRefs, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND } from './sync-blob-payload'
import type { SyncAliasEdgePayloadV1 } from './sync-alias-protocol'
import type { SyncSnapshotShardWire } from '../../shared/sync-protocol'
import { SnapshotCorruptedError } from './sync-snapshot-install-model'
import { isSnapshotEntity } from './sync-snapshot-record-lane'
import { stableJson, type GenesisEntity, type SnapshotTombstoneRow } from './sync-genesis-model'

type Raw = Record<string, unknown>

/** Blob 列是可空历史字段；有内容时必须是数组。 */
function parseJsonArray(value: string | null | undefined): unknown[] {
  if (value == null || !value.trim()) return []
  const parsed = JSON.parse(value) as unknown
  if (!Array.isArray(parsed)) throw new Error('Snapshot merge metadata must be a JSON array')
  return parsed
}

/** 旧的合并摘要与当前独立摘要都接受 JSON 对象。 */
function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  if (value == null || !value.trim()) return {}
  const parsed = JSON.parse(value) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Snapshot merge metadata must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

/** 候选、墓碑、引用共用实体键，不跨业务类型混用身份。 */
function snapshotEntityKey(entityType: string, entitySyncId: string): string {
  return entityType + ':' + entitySyncId
}

/** 首版可省略代次，显式代次损坏必须报告，不能把已删除实体当作零代复活。 */
function generation(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('SNAPSHOT_CORRUPTED: invalid entity generation')
  return parsed
}

/** 旧包删除摘要可为数组或包含 deleted 的对象。 */
function deletionRows(value: unknown): Raw[] {
  if (Array.isArray(value)) return value
  const rows = (value as Raw)?.deleted
  if (rows == null) return []
  if (!Array.isArray(rows)) throw new Error('Snapshot tombstone list is malformed')
  return rows
}

/** 同一分片的删除和代次摘要只解码一次。 */
export function readLegacySummary(shard: SyncSnapshotShardWire, now: number) {
  const combined = shard.deletionGenerationSummaryJson?.trim() ? JSON.parse(shard.deletionGenerationSummaryJson) : {}
  const direct = parseJsonObject(shard.generationSummaryJson)
  const entries = Object.keys(direct).length ? direct : combined.generations ?? {}
  const generations = new Map(Object.entries(entries).map(([key, value]) => [key, generation(value)]))
  const directRows = shard.deletionSummaryJson?.trim() ? JSON.parse(shard.deletionSummaryJson) : undefined
  const deleted = deletionRows(directRows ?? combined)
  requireDeletionOwners(shard.replicationLaneId, deleted)
  if (directRows !== undefined) requireDeletionOwners(shard.replicationLaneId, deletionRows(combined))
  const rows = deleted.map(row => tombstone(row, generations, now))
  // 旧摘要缺少原代次或令牌时保留兼容表示，但不能凭补出的默认值为另一实体生成删除证明。
  const witnesses = rows.filter(row => !row.versionToken.startsWith('TOMBSTONE|'))
  return { generations, deleted: rows, witnesses }
}

/** 旧包合并与安装共用删除边界；AUTH 无业务删除权，别名边删除仅属于 CORE_META。 */
function requireDeletionOwners(lane: string, rows: Raw[]): void {
  for (const row of rows) {
    const type = row.entityType
    if (lane === 'CORE_META' ? type === 'alias_edge' : typeof type === 'string' && isSnapshotEntity(lane, type)) continue
    throw new SnapshotCorruptedError(lane + ' Snapshot cannot delete ' + type)
  }
}

/** 早期删除记录只有实体身份，沿用原客户端首代删除语义及历史合并 token。 */
function tombstone(row: Raw, generations: ReadonlyMap<string, number>, now: number): SnapshotTombstoneRow {
  const entityType = String(row.entityType ?? ''), entitySyncId = String(row.entitySyncId ?? '')
  if (!entityType || !entitySyncId) throw new Error('Snapshot tombstone identity is incomplete')
  const value = row.generation == null ? inferredGeneration(generations, entityType, entitySyncId) : generation(row.generation)
  // 无代次的删除只能按本片摘要恢复。安装后重新导出时也不能让推断代次变成原作者的声明。
  const proven = row.generation != null && typeof row.versionToken === 'string' && row.versionToken.trim()
  const versionToken = proven ? String(row.versionToken) : 'TOMBSTONE|MERGE|' + entityType + '|' + entitySyncId + '|' + value
  return { entityType, entitySyncId, generation: value, versionToken, deletedAt: Number(row.deletedAt ?? now) }
}

/** 首版若缺明确删除代次，按完整身份、旧裸键依次取原切点摘要，最低沿用首代删除。 */
function inferredGeneration(generations: ReadonlyMap<string, number>, type: string, id: string): number {
  const key = snapshotEntityKey(type, id)
  return Math.max(1, generations.get(key) ?? generations.get(id) ?? 1)
}

/** 同代墓碑以版本、删除时刻决胜，不取决于合并顺序。 */
export function mergeSnapshotTombstones(
  left: SnapshotTombstoneRow[],
  right: SnapshotTombstoneRow[]
): SnapshotTombstoneRow[] {
  const result = new Map<string, SnapshotTombstoneRow>()
  for (const candidate of [...left, ...right]) {
    const key = snapshotEntityKey(candidate.entityType, candidate.entitySyncId)
    const current = result.get(key)
    if (!current ||
      candidate.generation > current.generation ||
      (candidate.generation === current.generation &&
        (candidate.versionToken > current.versionToken ||
          (candidate.versionToken === current.versionToken && candidate.deletedAt > current.deletedAt)))) {
      result.set(key, candidate)
    }
  }
  return [...result.values()].sort(compareSnapshotTombstones)
}

/** 墓碑输出顺序固定，保证两端重试生成同一内容承诺。 */
function compareSnapshotTombstones(left: SnapshotTombstoneRow, right: SnapshotTombstoneRow): number {
  return left.entityType.localeCompare(right.entityType) ||
    left.entitySyncId.localeCompare(right.entitySyncId) ||
    left.generation - right.generation ||
    left.versionToken.localeCompare(right.versionToken)
}

/** 两个输入的存活实体与删除记录共同约束最终代次。 */
export function mergeSummaries(local: SyncSnapshotShardWire, target: SyncSnapshotShardWire, now: number) {
  const left = readLegacySummary(local, now), right = readLegacySummary(target, now)
  const generations = left.generations
  for (const [key, value] of right.generations) generations.set(key, Math.max(generations.get(key) ?? 0, value))
  const witnesses = [...left.witnesses, ...right.witnesses]
  const unproven = new Set([...left.deleted, ...right.deleted])
  for (const witness of witnesses) unproven.delete(witness)
  // 同代有实际删除来源时，不能让用于兼容的合成令牌按字典序挤掉它。
  const proven = new Set(witnesses.map(deletionIdentity))
  const usable = [...unproven].filter(row => !proven.has(deletionIdentity(row)))
  const deleted = mergeSnapshotTombstones(witnesses, usable)
  return { deleted, generations, witnesses, unproven }
}

/** 删除见证按类型、身份及代次匹配，复活后的新代次不能借旧墓碑推导。 */
function deletionIdentity(row: SnapshotTombstoneRow): string {
  return JSON.stringify([row.entityType, row.entitySyncId, row.generation])
}

/** 旧墓碑明确保留本次解释出的代次，防止复活后的摘要抬高删除代次。缺失见证不授予下轮级联权。 */
export function forwardingDeletions(deleted: SnapshotTombstoneRow[], unproven: ReadonlySet<SnapshotTombstoneRow>) {
  return deleted.map(row => {
    if (!unproven.has(row)) return row
    const { versionToken, ...unwitnessed } = row
    return unwitnessed
  })
}

/** CORE_META 是全局别名的唯一来源，不能挪用另一侧的成员关系解释本机旧行。 */
export function aliasMembers(core: SyncSnapshotShardWire): Set<string> {
  const members = new Set<string>()
  const edges = parseJsonObject(core.causalMetadataJson).aliasEdges as SyncAliasEdgePayloadV1[] | undefined
  for (const edge of edges ?? []) {
    members.add(JSON.stringify([edge.targetEntityType, edge.leftSyncId, edge.leftGeneration]))
    members.add(JSON.stringify([edge.targetEntityType, edge.rightSyncId, edge.rightGeneration]))
  }
  return members
}

/** 只合并真实前缀，不使用时间或操作数量推算范围。 */
export function mergeActorFrontiers(
  left: Record<string, number>,
  right: Record<string, number>
): Record<string, number> {
  const result: Record<string, number> = {}
  for (const actor of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const prefix = Math.max(left[actor] ?? 0, right[actor] ?? 0)
    if (prefix > 0) result[actor] = prefix
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)))
}

/** 合并别名边时按规范内容去重，观察基线由分片自身的已验证覆盖声明决定。 */
export function mergeCausal(input: { local: SyncSnapshotShardWire; target: SyncSnapshotShardWire; now: number }, baselines: string[]): string {
  const left = parseJsonObject(input.local.causalMetadataJson)
  const right = parseJsonObject(input.target.causalMetadataJson)
  const aliases = new Map<string, unknown>()
  for (const row of [left, right]) {
    if (Array.isArray(row.aliasEdges)) for (const edge of row.aliasEdges) aliases.set(stableJson(edge), edge)
  }
  return stableJson({ schemaVersion: 2, crossDbCutId: left.crossDbCutId ?? right.crossDbCutId ?? null,
    capturedAt: input.now, aliasEdges: [...aliases.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([, value]) => value),
    observedGenesisBaselinesByLane: { [input.local.replicationLaneId]: baselines } })
}

/** 相同哈希只允许本次已重算的引用数不同，其余清单列不可被另一端覆盖。 */
function mergeManifests(rows: unknown[]) {
  const manifests = new Map<string, Raw>()
  for (const raw of rows) {
    const row = raw as Raw
    if (!row?.hash) throw new Error('Snapshot Blob manifest hash is missing')
    const { referenceCount, ...immutable } = row
    const hash = String(row.hash)
    const previous = manifests.get(hash)
    if (previous && stableJson(previous) !== stableJson(immutable)) throw new Error('Snapshot Blob manifest collision for hash ' + hash)
    manifests.set(hash, immutable)
  }
  return manifests
}

/** 正文和聊天附件均以当前字段为准。字段败者可以保留供撤销，但不能重复占用附件。 */
function requiredLinks(entities: GenesisEntity[], lane: string): Set<string> {
  const links = new Set<string>()
  for (const { entityType, entitySyncId, generation, fields } of entities) {
    const owner = [lane, entityType, entitySyncId, generation]
    if (entityType === 'article' && typeof fields.fullContentHash === 'string') {
      links.add(JSON.stringify([...owner, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND, fields.fullContentHash]))
    }
    for (const ref of syncPayloadBlobRefs(fields)) links.add(JSON.stringify([...owner, ref.referenceKind, ref.manifest.hash]))
  }
  return links
}

/** 只有存活实体当前代次的真实业务列才能保留相应引用，缺少匹配引用不得签发。 */
function mergeReferences(rows: unknown[], entities: GenesisEntity[], domain: string) {
  const expected = requiredLinks(entities, domain)
  const references = new Map<string, Raw>()
  for (const raw of rows) {
    const row = raw as Raw
    const { ownerEntityType: type, ownerEntitySyncId: id, hash, referenceKind, replicationLaneId: lane } = row
    if (!type || !id || !hash || !referenceKind || !lane) throw new Error('Snapshot Blob reference identity is incomplete')
    if (lane !== domain) throw new Error('SNAPSHOT_CORRUPTED: Snapshot Blob reference belongs to another lane')
    const key = JSON.stringify([lane, type, id, generation(row.ownerEntityGeneration), referenceKind, hash])
    if (expected.has(key)) references.set(key, row)
  }
  if (expected.size !== references.size) throw new Error('SNAPSHOT_CORRUPTED: recovery winner has no matching Blob reference')
  return [...references.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value)
}

/** 合并后的引用数只按存活引用重新统计，没有清单的引用不能签名发布。 */
export function mergeBlobIndexes(pair: { local: SyncSnapshotShardWire; target: SyncSnapshotShardWire },
  entities: GenesisEntity[]) {
  const sides = [pair.local, pair.target]
  const manifests = mergeManifests(sides.flatMap(side => parseJsonArray(side.blobManifestIndexJson)))
  const references = mergeReferences(sides.flatMap(side => parseJsonArray(side.blobReferenceIndexJson)), entities, pair.local.replicationLaneId)
  const counts = new Map<string, number>()
  for (const row of references) {
    const hash = String(row.hash)
    counts.set(hash, (counts.get(hash) ?? 0) + 1)
  }
  const indexed = [...counts.keys()].sort().map(hash => {
    const manifest = manifests.get(hash)
    if (!manifest) throw new Error('Snapshot Blob reference has no manifest: ' + hash)
    return { ...manifest, referenceCount: counts.get(hash) }
  })
  return { blobManifestIndexJson: stableJson(indexed), blobReferenceIndexJson: stableJson(references) }
}
