import { requireEffect, type LegacySources } from './sync-legacy-working-evidence'
import { REVERSIBLE_FIELDS } from './sync-business-components'
import type { SyncSnapshotShardWire } from '../../shared/sync-protocol'
import type { SyncReplicationLane } from '../../shared/sync-runtime'
import { SYNC_ARTICLE_FULL_CONTENT_FIELD } from './sync-blob-payload'
import { resolveCapturedField } from './sync-business-history'
import { type GenesisEntity, type LanePayload, type SnapshotTombstoneRow, stableJson } from './sync-genesis-model'
import type { GenesisFieldVersionSnapshot } from './sync-genesis-field-capture'
import { legacyEntityField } from './sync-legacy-alias-fields'
import { decodedRegisters, decodeLegacyShard } from './sync-legacy-install-codec'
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
interface Context {
  space: string; now: number; lane: SyncReplicationLane; baselineId: string
  aliases?: ReadonlySet<string>; verified?: LegacySources
}

/** 只为已核验的旧令牌表恢复原操作时钟；禁止借同一 Dot 给未签名字段赋予时序。 */
function withEvidence(versions: ReadonlyMap<string, Version>, verified?: LegacySources): Candidates {
  const result = new Map(versions)
  if (!verified?.size) return result
  for (const [token, field] of versions) {
    const op = verified.get(token)
    if (!op) continue
    requireEffect(field, op)
    result.set(token, { ...field, logicalClock: op.logicalClock, causalContextJson: op.causalContextJson })
  }
  return result
}

/** 只为旧包实际持有、但尚未引入寄存器的字段补 Genesis，不能捏造空正文版本。 */
function missingVersions(context: Context, entity: GenesisEntity, existing: Fields): Fields {
  const { entityType, entitySyncId, generation, fields } = entity
  const result = new Map(existing)
  // 同代成员可以共用显示行，不能从显示列伪造另一成员的永久候选。
  const shared = context.aliases?.has(JSON.stringify([entityType, entitySyncId, generation]))
    ? REVERSIBLE_FIELDS.get(entityType) : undefined
  const represented = new Set([...existing.keys()].map(name => legacyEntityField(entityType, name)))
  for (const [name, value] of Object.entries(fields)) {
    const body = entityType === 'article' && name === 'fullContentHash'
    if (value === undefined || (body && value == null)) continue
    const fieldId = body ? SYNC_ARTICLE_FULL_CONTENT_FIELD : name
    const column = legacyEntityField(entityType, fieldId)
    if (represented.has(column) || shared?.includes(column)) continue
    const versionToken = SyncVersionToken.genesis(context.baselineId, { lane: context.lane, entitySyncId, fieldId })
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
  const decoded = decodedRegisters({ syncSpaceId: context.space, now: context.now }, raw, entities)
  const verified = decoded?.map ? context.verified : undefined
  const byEntity = new Map<string, Fields>()
  for (const versions of decoded?.registers.values() ?? []) {
    const first = versions.values().next().value!
    const key = first.entityType + ':' + first.entitySyncId
    const fields = byEntity.get(key) ?? new Map<string, Candidates>()
    fields.set(first.fieldId, withEvidence(versions, verified))
    byEntity.set(key, fields)
  }
  return indexEntities(context, entities, byEntity)
}

/** 每个原始身份只允许一行实体，声明版本缺席时才按旧包规则补全初始字段。 */
function indexEntities(context: Context, entities: ReturnType<typeof decodeLegacyShard>['entities'], byEntity: Map<string, Fields>) {
  const result = new Map<string, Side>()
  for (const rawEntity of entities) {
    const entity = { ...rawEntity, generation: rawEntity.generation ?? 0 }
    const key = entity.entityType + ':' + entity.entitySyncId
    const current = byEntity.get(key) ?? new Map<string, Candidates>()
    const fields = context.lane === 'AUTH' || context.lane === 'CORE_META' ? current : missingVersions(context, entity, current)
    if (result.has(key)) throw new Error('SNAPSHOT_CORRUPTED: duplicate recovery entity ' + key)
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

/** 两侧共同按原始字段和 token 归并，再以业务列聚合选胜，防止旧 groupId 被 groupSyncId 遮挡。 */
function logicalFields(type: string, fields: Fields): Fields {
  const grouped: Fields = new Map()
  for (const [name, rows] of fields) {
    const field = legacyEntityField(type, name)
    const prior = grouped.get(field)
    grouped.set(field, prior ? combine(prior, rows) : rows)
  }
  return grouped
}

/** 正文和父引用都取最终版本的值，不能把旧业务行与新引用索引拼接。 */
function projectSide(lane: SyncReplicationLane, local: Side, target?: Side): Side {
  if (lane === 'CORE_META' || lane === 'AUTH') return local
  const fields = new Map(local.fields)
  for (const [field, rows] of target?.fields ?? []) {
    const previous = fields.get(field)
    fields.set(field, previous ? combine(previous, rows) : rows)
  }
  const type = local.entity.entityType
  const logical = logicalFields(type, fields)
  const winners = new Map<string, Version>()
  const values = { ...local.entity.fields, ...target?.entity.fields }
  for (const field of Object.keys(values)) if (legacyEntityField(type, field) !== field) delete values[field]
  for (const [field, candidates] of logical) {
    requireEvidence(candidates, lane)
    const winner = resolveCapturedField(candidates, field)
    winners.set(field, winner)
    values[field] = JSON.parse(winner.valueJson)
  }
  const parent = pinParent(type, winners, logical)
  return { entity: { ...local.entity, fields: { ...values, ...parent } }, fields }
}

/** 高代次胜过旧代；单侧同样可能有多条候选。 */
function survivingSide(lane: SyncReplicationLane, a: Side | undefined, b: Side | undefined): Side {
  if (!a) return projectSide(lane, b!)
  if (!b || a.entity.generation > b.entity.generation) return projectSide(lane, a)
  if (b.entity.generation > a.entity.generation) return projectSide(lane, b)
  return projectSide(lane, a, b)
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
  verified?: LegacySources; aliases?: { local: ReadonlySet<string>; target: ReadonlySet<string> }
  local: SyncSnapshotShardWire; localBaselineId: string; target: SyncSnapshotShardWire; targetBaselineId: string
}): LanePayload {
  const { lane } = input
  const local = indexSide({ ...input, aliases: input.aliases?.local, verified: undefined, baselineId: input.localBaselineId }, input.local)
  const core = lane === 'AUTH' || lane === 'CORE_META'
  const target = core ? new Map<string, Side>() : indexSide({ ...input, aliases: input.aliases?.target, baselineId: input.targetBaselineId }, input.target)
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
