import { sameRelationOrigin } from './sync-signed-fields'
import { projectParentGeneration } from './sync-paged-entity-dependencies'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncSnapshotRecord } from '../../shared/sync-paged-snapshot'
import { createHash } from 'node:crypto'
import { SyncVersionResolver, SyncVersionToken, type SyncFieldCandidate, type SyncGenesisMergePolicy } from './sync-version-token'
import { SyncFieldCausalIndex } from './sync-field-causal-index'
import type { SnapshotFieldMetadata } from './sync-snapshot-derived-facts'
import type { SnapshotCausalFacts } from './sync-snapshot-causal-facts'

interface FieldDecision<T> { candidate: SyncFieldCandidate; digest: string; location: T; facts?: SnapshotCausalFacts }

/** 第一遍只保留轻量因果 metadata，第二遍仅取胜者的完整大字段。 */
export function resolvePagedField(input: { records(): Iterable<SyncSnapshotRecord>; fieldId: string }): SyncSnapshotRecord {
  const entries = function* () {
    for (const record of input.records()) {
      const candidate = fieldCandidate(record)
      yield { candidate, digest: createHash('sha256').update(candidate.valueJson).digest('hex'), location: candidate.versionToken }
    }
  }
  const token = selectFieldWinner(input.fieldId, entries())
  for (const record of input.records()) if (record.value.versionToken === token) return record
  throw new Error('SNAPSHOT_CORRUPTED: winner disappeared from immutable snapshot')
}

/** 页库调用只输入 P3 轻量承诺，因果胜者确定后按精确记录键取一次实际值。 */
export function resolveIndexedPagedField(input: { candidates(): Iterable<SnapshotFieldMetadata>; fieldId: string;
  readWinner(field: SnapshotFieldMetadata): SyncSnapshotRecord }): SyncSnapshotRecord {
  const fields = function* () {
    for (const field of input.candidates()) yield { candidate: fieldCandidate({ kind: 'FIELD_VERSION', key: field.key,
      value: { fieldId: field.fieldId, versionToken: field.versionToken, valueJson: field.preferenceValueJson,
        logicalClock: field.logicalClock, causalContextJson: field.causalContextJson } }, field.causalFacts),
      digest: field.valueDigest, location: field, facts: field.causalFacts }
  }
  return input.readWinner(selectFieldWinner(input.fieldId, fields()))
}

/** 两种正式输入沿用同一因果裁决器；相同 token 的不同承诺仍显式拒绝。 */
function selectFieldWinner<T>(fieldId: string, entries: Iterable<FieldDecision<T>>): T {
  const candidates = new Map<string, SyncFieldCandidate>()
  const digests = new Map<string, string>()
  const locations = new Map<string, T>()
  const index = new SyncFieldCausalIndex()
  for (const { candidate, digest, location, facts } of entries) {
    if (digests.has(candidate.versionToken) && digests.get(candidate.versionToken) !== digest) {
      throw new Error('GENESIS_VERSION_COLLISION: one token has different field values')
    }
    digests.set(candidate.versionToken, digest)
    if (!locations.has(candidate.versionToken)) locations.set(candidate.versionToken, location)
    const light = { ...candidate, valueJson: ['true', 'false'].includes(candidate.valueJson) ? candidate.valueJson : '' }
    candidates.set(light.versionToken, light)
    index.add(light, facts)
  }
  const maximal = [...candidates.values()].filter(candidate => !index.dominated(candidate))
  return locations.get(resolveMaximalField(fieldId, maximal).versionToken)!
}

/** 已由因果索引消解的极大候选只需线性决胜；Genesis 偏好由全体而非局部候选决定。 */
export function resolveMaximalField(fieldId: string, maximal: readonly SyncFieldCandidate[]): SyncFieldCandidate {
  const policy = maximal.every(candidate => SyncVersionToken.source(candidate.versionToken) === 'GENESIS') ? fieldPolicy(fieldId) : 'DETERMINISTIC'
  let winner: SyncFieldCandidate | undefined
  for (const candidate of maximal) winner = winner ? SyncVersionResolver.resolve([winner, candidate], policy) : candidate
  if (!winner) throw new Error('SNAPSHOT_CORRUPTED: field has no causally maximal candidate')
  return winner
}

/** wire 候选只恢复作者已承诺的因果证据，不添加推测的 observation。 */
function fieldCandidate(record: SyncSnapshotRecord, facts?: SnapshotCausalFacts): SyncFieldCandidate {
  const row = record.value
  if (facts || row.causalContextJson == null) return { versionToken: String(row.versionToken), valueJson: String(row.valueJson),
    logicalClock: Number(row.logicalClock ?? 0), ...facts?.context }
  const context = JSON.parse(String(row.causalContextJson ?? '{}'))
  return { versionToken: String(row.versionToken), valueJson: String(row.valueJson), logicalClock: Number(row.logicalClock ?? 0),
    observedGenesisBaselinesByLane: context.observedGenesisBaselinesByLane,
    causalContext: Object.fromEntries((context.lanes ?? []).map((lane: { replicationLaneId: string; actors: Array<{ actorIncarnationId: string; prefix: number }> }) =>
      [lane.replicationLaneId, Object.fromEntries(lane.actors.map(actor => [actor.actorIncarnationId, actor.prefix]))])) }
}

/** 已读/收藏的 Genesis 并发值使用产品偏好，其余字段使用确定性全序。 */
function fieldPolicy(field: string): SyncGenesisMergePolicy { return field === 'isUnread' ? 'READ_WINS' : field === 'isStarred' ? 'STARRED_WINS' : 'DETERMINISTIC' }

/** 阅读库关系的 ID 及其父代次必须来自同一个 Dot 或同一实体的同一 Genesis。 */
export function parentRelation(type: string) {
  if (type === 'feed') return { id: 'groupSyncId', generation: 'groupGeneration' }
  if (type === 'article' || type === 'filter_rule') return { id: 'feedSyncId', generation: 'feedGeneration' }
  return null
}

/** 只查胜出 ID 所属成员。无配对代次保留旧协议缺省语义，不用其他作者或旧关系的代次补齐。 */
export function relationGeneration(store: SyncPagedSnapshotStore, scope: { snapshotBundleId: string; lane: string },
  winner: SyncSnapshotRecord): number | undefined {
  const value = winner.value
  const entityType = String(value.entityType)
  const fieldId = parentRelation(entityType)!.generation
  const candidates = store.derived.fields({ snapshotBundleId: scope.snapshotBundleId, lane: scope.lane, fieldId, entityType,
    entitySyncId: String(value.entitySyncId), generation: Number(value.entityGeneration) })
  for (const row of candidates) {
    if (!sameRelationOrigin(row.versionToken, String(value.versionToken))) continue
    const raw = JSON.parse(String(store.fieldRecord(row).value.valueJson))
    const generation = projectParentGeneration(entityType, fieldId, raw)
    if (generation == null) return undefined
    if (!Number.isSafeInteger(generation) || Number(generation) < 0) throw new Error('SNAPSHOT_CORRUPTED: invalid parent generation')
    return Number(generation)
  }
  return undefined
}
