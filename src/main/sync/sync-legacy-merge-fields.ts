import type { SyncSnapshotShardWire } from '../../shared/sync-protocol'
import type { SyncReplicationLane } from '../../shared/sync-runtime'
import { SYNC_ARTICLE_FULL_CONTENT_FIELD } from './sync-blob-payload'
import { resolveCapturedField } from './sync-business-history'
import { type GenesisEntity, type LanePayload, type SnapshotTombstoneRow, stableJson } from './sync-genesis-model'
import type { GenesisFieldVersionSnapshot } from './sync-genesis-field-capture'
import { legacyMapRows, readLegacyRegisters } from './sync-legacy-alias-fields'
import { decodeLegacyShard } from './sync-legacy-install-codec'
import { parentRelation } from './sync-paged-field-resolver'
import { sameRelationOrigin } from './sync-signed-fields'
import { SyncSnapshotCausalFactsReader } from './sync-snapshot-causal-facts'
import type { SyncFieldVersionRecord as Version } from './sync-state-repository'
import { happensBefore, parseOperationVersionToken, SyncVersionToken } from './sync-version-token'
import { canonicalJson } from './sync-operation-canonicalizer'

type Candidates = Map<string, Version>
type Fields = Map<string, Candidates>
interface Side {
  readonly entity: GenesisEntity
  readonly fields: Fields
}
interface Context { space: string; now: number; lane: SyncReplicationLane; baselineId: string }

/** 正文哈希在实体与寄存器中分别沿用原字段名，不将协议字段暴露为普通业务属性。 */
function businessField(type: string, field: string): string {
  return type === 'article' && field === SYNC_ARTICLE_FULL_CONTENT_FIELD ? 'fullContentHash' : field
}

/** 只为旧包实际持有、但尚未引入寄存器的字段补 Genesis，不能捏造空正文版本。 */
function missingVersions(context: Context, entity: GenesisEntity, existing: Fields): Fields {
  const { entityType, entitySyncId, generation, fields } = entity
  const result = new Map(existing)
  for (const [name, value] of Object.entries(fields)) {
    const body = entityType === 'article' && name === 'fullContentHash'
    if (value === undefined || (body && value == null)) continue
    const fieldId = body ? SYNC_ARTICLE_FULL_CONTENT_FIELD : name
    if (result.has(fieldId)) continue
    const versionToken = SyncVersionToken.genesis(context.baselineId, context.lane, entitySyncId, fieldId)
    result.set(fieldId, new Map([[versionToken, {
      syncSpaceId: context.space, entityType, entitySyncId, entityGeneration: generation, fieldId, versionToken,
      valueJson: stableJson(value), sourceOperationId: null, updatedAt: context.now
    }]]))
  }
  return result
}

/** 与安装共用旧 Android 列表、缺省类型和字段映射解码；按实体再按字段建一次索引。 */
function indexSide(context: Context, wire: SyncSnapshotShardWire): Map<string, Side> {
  const { entities, raw } = decodeLegacyShard(wire)
  const rows = raw == null ? [] : Array.isArray(raw) ? raw : legacyMapRows(raw, entities)
  const registers = readLegacyRegisters(context, entities, rows)
  const byEntity = new Map<string, Fields>()
  for (const versions of registers.values()) {
    const first = versions.values().next().value!
    const key = first.entityType + ':' + first.entitySyncId
    const fields = byEntity.get(key) ?? new Map<string, Candidates>()
    fields.set(first.fieldId, new Map(versions))
    byEntity.set(key, fields)
  }
  const result = new Map<string, Side>()
  for (const rawEntity of entities) {
    const entity = { ...rawEntity, generation: rawEntity.generation ?? 0 }
    const key = entity.entityType + ':' + entity.entitySyncId
    const current = byEntity.get(key) ?? new Map<string, Candidates>()
    const fields = context.lane === 'AUTH' || context.lane === 'CORE_META' ? current : missingVersions(context, entity, current)
    result.set(key, { entity, fields })
  }
  return result
}

/** 双方同 token 必须承诺同一值；旧包缺少因果列时优先保留完整证据。 */
function combine(left: Candidates, right: Candidates): Candidates {
  const candidates = new Map(left)
  for (const [token, row] of right) {
    const before = candidates.get(token)
    if (!before) { candidates.set(token, row); continue }
    requireSameEvidence(before, row)
    candidates.set(token, { ...before, causalContextJson: before.causalContextJson ?? row.causalContextJson,
      logicalClock: before.logicalClock ?? row.logicalClock })
  }
  return candidates
}

/** 只有缺少证据的旧候选需要逐一证明与其他作者可比较，完整历史直接交给因果索引。 */
function requireEvidence(candidates: Candidates, lane: SyncReplicationLane): void {
  const operations = operationCandidates(candidates, lane)
  for (const left of operations) {
    if (left.causalContextJson != null && left.logicalClock != null) continue
    for (const right of operations) {
      if (left.actor === right.actor || happensBefore(left, right) || happensBefore(right, left)) continue
      throw new Error('REBASE_UNSAFE: incomparable legacy Snapshot Operation winners lack merge-complete causal metadata')
    }
  }
}

/** 关系代次随胜出 ID 的原始操作一起选取，不能借另一作者或另一代的关联。 */
function pinParent(type: string, winners: Map<string, Version>, fields: Fields): Record<string, unknown> {
  const relation = parentRelation(type)
  if (!relation) return {}
  const id = winners.get(relation.id)
  if (!id) return {}
  const versions = fields.get(relation.generation)
  const origin = versions && [...versions.values()].find(row => sameRelationOrigin(row.versionToken, id.versionToken))
  return { [relation.generation]: origin ? JSON.parse(origin.valueJson) : null }
}

/** 候选只在所属实体、代次与字段内合并；保留败者供后续撤销或继续合并。 */
function resolveBoth(lane: SyncReplicationLane, local: Side, target: Side): Side {
  const fields = new Map(local.fields)
  for (const [field, rows] of target.fields) {
    const previous = fields.get(field)
    fields.set(field, previous ? combine(previous, rows) : rows)
  }
  const winners = new Map<string, Version>()
  const values = { ...local.entity.fields, ...target.entity.fields }
  for (const [field, candidates] of fields) {
    requireEvidence(candidates, lane)
    const winner = resolveCapturedField(candidates, field)
    winners.set(field, winner)
    values[businessField(local.entity.entityType, field)] = JSON.parse(winner.valueJson)
  }
  const parent = pinParent(local.entity.entityType, winners, fields)
  return { entity: { ...local.entity, fields: { ...values, ...parent } }, fields }
}

/** 删除胜过同代实体；只有两边都有相同代次时才参与字段裁决。 */
function survivingSide(lane: SyncReplicationLane, a: Side | undefined, b: Side | undefined): Side {
  if (!a) return b!
  if (!b || a.entity.generation > b.entity.generation) return a
  if (b.entity.generation > a.entity.generation) return b
  return resolveBoth(lane, a, b)
}

/** 仅输出协议列，排除本机操作 ID、更新时间与存储状态。 */
function toWire(row: Version): GenesisFieldVersionSnapshot {
  const { entityType, entitySyncId, entityGeneration, fieldId, versionToken, valueJson } = row
  return { entityType, entitySyncId, entityGeneration, fieldId, versionToken, valueJson,
    causalContextJson: row.causalContextJson ?? null, logicalClock: row.logicalClock ?? null }
}

/** AUTH 与 CORE_META 的实体只能来自本端。授权对象必须先由正式账本接受。 */
export function mergeLegacyFields(input: {
  space: string; lane: SyncReplicationLane; now: number; deleted: SnapshotTombstoneRow[]
  local: SyncSnapshotShardWire; localBaselineId: string; target: SyncSnapshotShardWire; targetBaselineId: string
}): LanePayload {
  const { lane } = input
  const local = indexSide({ ...input, baselineId: input.localBaselineId }, input.local)
  const core = lane === 'AUTH' || lane === 'CORE_META'
  const target = core ? new Map<string, Side>() : indexSide({ ...input, baselineId: input.targetBaselineId }, input.target)
  const deleted = new Map(input.deleted.map(row => [row.entityType + ':' + row.entitySyncId, row.generation]))
  const entities: GenesisEntity[] = []
  const fieldVersions: GenesisFieldVersionSnapshot[] = []
  for (const key of new Set([...local.keys(), ...target.keys()])) {
    const left = local.get(key), right = target.get(key)
    if (!core && isDeleted(deleted.get(key), left, right)) continue
    const side = survivingSide(lane, left, right)
    entities.push(side.entity)
    for (const rows of side.fields.values()) {
      for (const row of rows.values()) fieldVersions.push(toWire(row))
    }
  }
  return { entities, fieldVersions }
}

/** 双方都已持有的证据不得相互冲突，规范 JSON 相同的历史编码仍可复用。 */
function requireSameEvidence(before: Version, row: Version): void {
  if (before.valueJson !== row.valueJson && canonicalJson(before.valueJson) !== canonicalJson(row.valueJson)) {
    throw new Error('GENESIS_VERSION_COLLISION for ' + row.versionToken)
  }
  if (before.causalContextJson && row.causalContextJson && canonicalJson(before.causalContextJson) !== canonicalJson(row.causalContextJson)) {
    throw new Error('REBASE_UNSAFE: conflicting causal metadata for ' + row.versionToken)
  }
  if (before.logicalClock != null && row.logicalClock != null && before.logicalClock !== row.logicalClock) {
    throw new Error('REBASE_UNSAFE: conflicting logical clock for ' + row.versionToken)
  }
}

/** 解码一次来源向量，并先核对候选归属，不让跨域 Dot 参与裁决。 */
function operationCandidates(candidates: Candidates, lane: SyncReplicationLane) {
  const reader = new SyncSnapshotCausalFactsReader()
  const operations = []
  for (const row of candidates.values()) {
    if (SyncVersionToken.source(row.versionToken) !== 'OPERATION') continue
    const dot = parseOperationVersionToken(row.versionToken)
    if (dot?.replicationLaneId !== lane) throw new Error('REBASE_UNSAFE: Snapshot field winner belongs to another replication lane')
    operations.push({ ...row, ...reader.read(row.causalContextJson ?? null)?.context,
      actor: dot.actorIncarnationId, logicalClock: row.logicalClock ?? undefined })
  }
  return operations
}

/** 先淘汰被墓碑覆盖的两边，已删除的旧字段不再参与裁决。 */
function isDeleted(deleted: number | undefined, a?: Side, b?: Side): boolean {
  return deleted !== undefined && deleted >= Math.max(a?.entity.generation ?? -1, b?.entity.generation ?? -1)
}
