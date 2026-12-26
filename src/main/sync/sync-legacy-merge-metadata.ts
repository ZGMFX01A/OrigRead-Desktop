import type { SyncSnapshotShardWire } from '../../shared/sync-protocol'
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
function readSummary(shard: SyncSnapshotShardWire, now: number) {
  const combined = shard.deletionGenerationSummaryJson?.trim() ? JSON.parse(shard.deletionGenerationSummaryJson) : {}
  const direct = parseJsonObject(shard.generationSummaryJson)
  const entries = Object.keys(direct).length ? direct : combined.generations ?? {}
  const generations = new Map(Object.entries(entries).map(([key, value]) => [key, generation(value)]))
  const deleted = deletionRows(shard.deletionSummaryJson?.trim() ? JSON.parse(shard.deletionSummaryJson) : combined)
  const rows = deleted.map(row => tombstone(row, generations, now))
  // 旧摘要缺少原代次或令牌时保留兼容表示，但不能凭补出的默认值为另一实体生成删除证明。
  const witnesses = rows.filter((_, index) => deleted[index]!.generation != null && deleted[index]!.versionToken != null)
  return { generations, deleted: rows, witnesses }
}

/** 早期删除记录只有实体身份，沿用原客户端首代删除语义及历史合并 token。 */
function tombstone(row: Raw, generations: ReadonlyMap<string, number>, now: number): SnapshotTombstoneRow {
  const entityType = String(row.entityType ?? ''), entitySyncId = String(row.entitySyncId ?? '')
  if (!entityType || !entitySyncId) throw new Error('Snapshot tombstone identity is incomplete')
  const key = snapshotEntityKey(entityType, entitySyncId)
  const value = row.generation == null ? Math.max(1, generations.get(key) ?? 1) : generation(row.generation)
  const versionToken = String(row.versionToken ?? ('TOMBSTONE|MERGE|' + entityType + '|' + entitySyncId + '|' + value))
  return { entityType, entitySyncId, generation: value, versionToken, deletedAt: Number(row.deletedAt ?? now) }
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
  const left = readSummary(local, now), right = readSummary(target, now)
  const deleted = mergeSnapshotTombstones(left.deleted, right.deleted)
  const generations = left.generations
  for (const [key, value] of right.generations) generations.set(key, Math.max(generations.get(key) ?? 0, value))
  const witnesses = [...left.witnesses, ...right.witnesses]
  return { deleted, generations, witnesses }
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

/** 只保留本代存活实体的引用，按完整协议引用键去重。 */
function mergeReferences(rows: unknown[], entities: GenesisEntity[], deleted: SnapshotTombstoneRow[]) {
  const alive = new Map(entities.map(entity => [snapshotEntityKey(entity.entityType, entity.entitySyncId), entity.generation]))
  const tombstones = new Map(deleted.map(row => [snapshotEntityKey(row.entityType, row.entitySyncId), row.generation]))
  const references = new Map<string, Raw>()
  for (const raw of rows) {
    const row = raw as Raw
    const { ownerEntityType: type, ownerEntitySyncId: id, hash, referenceKind, replicationLaneId: lane } = row
    if (!type || !id || !hash || !referenceKind || !lane) throw new Error('Snapshot Blob reference identity is incomplete')
    const owner = snapshotEntityKey(String(type), String(id))
    const value = generation(row.ownerEntityGeneration)
    if (alive.get(owner) !== value || (tombstones.get(owner) ?? -1) >= value) continue
    references.set([lane, type, id, value, referenceKind, hash].join('\u0000'), row)
  }
  return [...references.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value)
}

/** 合并后的引用数只按存活引用重新统计，没有清单的引用不能签名发布。 */
export function mergeBlobIndexes(pair: { local: SyncSnapshotShardWire; target: SyncSnapshotShardWire },
  entities: GenesisEntity[], deleted: SnapshotTombstoneRow[]) {
  const sides = [pair.local, pair.target]
  const manifests = mergeManifests(sides.flatMap(side => parseJsonArray(side.blobManifestIndexJson)))
  const references = mergeReferences(sides.flatMap(side => parseJsonArray(side.blobReferenceIndexJson)), entities, deleted)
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
