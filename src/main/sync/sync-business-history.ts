import type { DatabaseSync } from 'node:sqlite'
import type { SyncMutationType, SyncOperationRecord, SyncReplicationLane } from '../../shared/sync-runtime'
import { fieldJson, mutationFields, payloadObject, type Changes } from './sync-business-payload'
import { expandFeedFields, sameRelationOrigin } from './sync-signed-fields'
import { liveMembers, memberStatement } from './sync-business-components'
import { resolveMaximalField } from './sync-paged-field-resolver'
import { SyncFieldCausalIndex } from './sync-field-causal-index'
import { operationId } from './sync-operation-canonicalizer'
import { SyncSnapshotCausalFactsReader, type SnapshotCausalFacts } from './sync-snapshot-causal-facts'
import type { SyncFieldVersionRecord as Version, SyncStateRepository } from './sync-state-repository'
import { parseOperationVersionToken, SyncVersionToken, type SyncFieldCandidate } from './sync-version-token'

export type Subject = Pick<Version, 'syncSpaceId' | 'entityType' | 'entitySyncId' | 'entityGeneration'>
type Candidates = Map<string, Version>
type History = Map<string, Candidates>
type Source = Pick<Version, 'versionToken' | 'sourceOperationId' | 'causalContextJson' | 'logicalClock'>
interface MutationRow {
  sourceId: string | null
  actor: string
  lane: SyncReplicationLane
  sequence: number
  clock: number
  mutation: SyncMutationType
  payload: string
  context: string
}

/** 只复制业务主键，防止大载荷或签名被每个字段长期持有。 */
export function subjectOf(input: Subject): Subject {
  const { syncSpaceId, entityType, entitySyncId, entityGeneration } = input
  return { syncSpaceId, entityType, entitySyncId, entityGeneration }
}

/** 同一操作的所有字段共用真实 Dot 和因果证据。 */
function operationSource(op: SyncOperationRecord): Source {
  const { syncSpaceId, actorIncarnationId, replicationLaneId, sequence, causalContextJson, logicalClock } = op
  return {
    versionToken: SyncVersionToken.operation(actorIncarnationId, replicationLaneId, sequence),
    sourceOperationId: operationId(syncSpaceId, actorIncarnationId, replicationLaneId, sequence),
    causalContextJson, logicalClock
  }
}

/** 历史查询属于当前投影连接，重复应用时只重新绑定实体键，不保留上次的内容。 */
function historyStatement(database: DatabaseSync) {
  return database.prepare(`
    SELECT o.operation_id AS sourceId, o.actor_incarnation_id AS actor, o.replication_lane_id AS lane,
      o.sequence, o.logical_clock AS clock, o.operation_type AS mutation, o.payload_json AS payload,
      o.causal_context_json AS context
    FROM sync_operation_log o LEFT JOIN sync_inbox_operation i ON i.operation_id=o.operation_id
    WHERE o.sync_space_id=? AND o.entity_type=? AND o.entity_sync_id=? AND o.entity_generation=?
      AND (i.operation_id IS NULL OR i.state='APPLIED') AND o.build_status!='REJECTED'
    UNION ALL
    SELECT NULL,actor_incarnation_id,replication_lane_id,sequence,sequence,mutation_type,payload_json,causal_context_json
    FROM sync_outbox WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND entity_generation=?
      AND status='PENDING_BUILD' AND genesis_included_at IS NULL
  `)
}

/** 限定到本代实体，日志和离线队列各扫描一次；已撤销来源必须在解析载荷之前排除。 */
function* mutations(statement: ReturnType<typeof historyStatement>, entity: Subject, excluded: ReadonlySet<string>) {
  const { syncSpaceId, entityType, entitySyncId, entityGeneration } = entity
  const args = [syncSpaceId, entityType, entitySyncId, entityGeneration]
  const rows = statement.iterate(...args, ...args)
  for (const item of rows) {
    const row = item as unknown as MutationRow
    const id = row.sourceId ?? operationId(syncSpaceId, row.actor, row.lane, row.sequence)
    if (excluded.has(id) || row.mutation === 'GLOBAL_DELETE') continue
    const payload = payloadObject(JSON.parse(row.payload), 'Retained mutation ' + id)
    const fields = mutationFields(row.mutation, payload, entity)
    const changes = entityType === 'feed' ? expandFeedFields(fields, row.mutation === 'RELATION_SET') : fields
    const source = {
      versionToken: SyncVersionToken.operation(row.actor, row.lane, row.sequence),
      sourceOperationId: id, causalContextJson: row.context, logicalClock: row.clock
    }
    yield { source, changes }
  }
}

/** 相同因果向量在多字段之间复用，只在当前实体的本次应用中存活。 */
class CausalEvidence {
  private readonly facts = new Map<string, SnapshotCausalFacts>()
  private readonly reader = new SyncSnapshotCausalFactsReader()

  /** 没有来源向量的旧候选仅以其 token 参与，不能补造观察证据。 */
  read(raw: string | null | undefined): SnapshotCausalFacts | undefined {
    if (!raw) return undefined
    const known = this.facts.get(raw)
    if (known) return known
    const decoded = this.reader.read(raw)!
    this.facts.set(raw, decoded)
    return decoded
  }
}

/** 计算极大候选后继续使用正式比较规则，避免对整个历史逐对计算因果关系。 */
function select(candidates: ReadonlyMap<string, Version>, field: string, evidence: CausalEvidence): Version {
  if (candidates.size === 1) {
    const only = candidates.values().next().value!
    SyncVersionToken.source(only.versionToken)
    evidence.read(only.causalContextJson)
    return only
  }
  const index = new SyncFieldCausalIndex()
  const values: SyncFieldCandidate[] = []
  for (const row of candidates.values()) {
    const facts = evidence.read(row.causalContextJson)
    const value = { versionToken: row.versionToken, valueJson: row.valueJson, ...facts?.context,
      source: SyncVersionToken.source(row.versionToken), logicalClock: row.logicalClock ?? undefined }
    values.push(value)
    index.add(value, facts)
  }
  const maximal = values.filter(candidate => !index.dominated(candidate))
  const winner = resolveMaximalField(field, maximal)
  return candidates.get(winner.versionToken)!
}

/** 单包恢复也需要跨身份的完整因果极大集，不能用实体顺序决定共享行的值。 */
export function resolveCapturedField(candidates: ReadonlyMap<string, Version>, field: string): Version {
  return select(candidates, field, new CausalEvidence())
}

/** 用相同实体的可见候选、原始操作和待构建 Outbox 重建字段寄存器。 */
export class BusinessHistory {
  private readonly historyQuery: ReturnType<typeof historyStatement>
  private readonly memberQuery: ReturnType<typeof memberStatement>

  constructor(private readonly database: DatabaseSync, private readonly state: SyncStateRepository) {
    this.memberQuery = memberStatement(database)
    this.historyQuery = historyStatement(database)
  }

  /** 组件查询只复用语句，不缓存别名图或当前代次。 */
  members(entity: Subject): readonly string[] {
    return liveMembers(this.memberQuery, entity)
  }

  /** 只留存新增或证据发生变化的败者；胜者由 upsertFieldVersion 同时保留，不再重复写。 */
  merge(op: SyncOperationRecord, changes: Changes, current: ReadonlyMap<string, Version>): Map<string, Version> {
    const entity = subjectOf(op)
    const source = operationSource(op)
    const fields = Object.keys(changes)
    const stored = this.retained(entity, fields, new Set())
    const legacy = this.legacySources(op.syncSpaceId, current)
    const results = new Map<string, Version>()
    const now = Date.now()
    const evidence = new CausalEvidence()
    const history = this.logged(entity, fields, new Set())
    for (const fieldId of fields) {
      const prior = stored.get(fieldId)!
      const candidates = new Map(prior)
      const active = current.get(fieldId)
      if (active) candidates.set(active.versionToken, { ...active, ...legacy.get(active.versionToken) })
      for (const [token, row] of history.get(fieldId)!) candidates.set(token, row)
      candidates.set(source.versionToken, { ...entity, ...source, fieldId, valueJson: fieldJson(changes[fieldId]), updatedAt: now })
      const winner = select(candidates, fieldId, evidence)
      for (const row of candidates.values()) {
        if (row !== winner && changedEvidence(row, prior.get(row.versionToken))) this.state.retainFieldCandidate(row)
      }
      const next = { ...winner, updatedAt: now }
      this.state.upsertFieldVersion(next)
      results.set(fieldId, next)
    }
    return results
  }

  /** 跨身份联合裁决只用于共享业务行，不把其它身份的胜者搬进本逻辑寄存器。 */
  project(entity: Subject, fields: string[], input: {
    members: readonly string[]; pending?: { operation: SyncOperationRecord; changes: Changes }; excluded?: ReadonlySet<string>
  }): Map<string, Version> {
    const excluded = input.excluded ?? new Set<string>()
    const combined: History = new Map(fields.map(field => [field, new Map()]))
    for (const entitySyncId of input.members) {
      this.collect({ ...subjectOf(entity), entitySyncId }, combined, excluded)
    }
    if (input.pending) {
      const { operation, changes } = input.pending
      const source = operationSource(operation)
      for (const [fieldId, value] of Object.entries(changes)) {
        combined.get(fieldId)!.set(source.versionToken, { ...subjectOf(operation), ...source, fieldId,
          valueJson: fieldJson(value), updatedAt: Date.now() })
      }
    }
    const evidence = new CausalEvidence()
    const result = new Map<string, Version>()
    for (const [field, candidates] of combined) {
      if (candidates.size) result.set(field, select(candidates, field, evidence))
    }
    return result
  }

  /** 删除前按真实同代组件选中来源，再从同一身份、同一操作或 Genesis 取代次，不能独立选两个胜者。 */
  articleParent(entity: Subject, members: readonly string[]): { id: Version; generation?: Version } | undefined {
    const ids: Candidates = new Map()
    const generations: Candidates = new Map()
    const combined: History = new Map([['feedSyncId', ids], ['feedGeneration', generations]])
    const excluded = new Set<string>()
    for (const entitySyncId of members) this.collect({ ...entity, entitySyncId }, combined, excluded)
    if (!ids.size) return
    const id = resolveCapturedField(ids, 'feedSyncId')
    const generation = [...generations.values()].find(candidate => candidate.entitySyncId === id.entitySyncId
      && sameRelationOrigin(candidate.versionToken, id.versionToken))
    return { id, generation }
  }

  /** 目标身份的局部胜者可能已被另一个成员覆盖，延迟回填只看真实组件胜者。 */
  acceptsBody(entity: Subject, field: string, hash: string): boolean {
    const members = this.members(entity)
    // 旧引用仍属于最后一次已提交的版本；新正文缺件时不能经常规补件再次展示它。
    const waiting = this.database.prepare(`SELECT 1 FROM sync_operation_log o
      JOIN sync_inbox_operation i ON i.operation_id=o.operation_id
      WHERE o.sync_space_id=? AND o.entity_type='article' AND o.entity_generation=?
        AND o.entity_sync_id IN (SELECT value FROM json_each(?))
        AND i.state='PENDING' AND i.last_error LIKE 'BLOB_MISSING:%' LIMIT 1`)
      .get(entity.syncSpaceId, entity.entityGeneration, JSON.stringify(members))
    if (waiting) return false
    if (members.length === 1) return true
    const winner = this.project(entity, [field], { members }).get(field)
    return !winner || JSON.parse(winner.valueJson) === hash
  }

  /** 各身份合并全部候选，而不是仅比较各自的胜者；GC 后的版本和未构建的本机修改也参与。 */
  private collect(entity: Subject, combined: History, excluded: ReadonlySet<string>): void {
    const fields = [...combined.keys()]
    const retained = this.retained(entity, fields, excluded)
    const logged = this.logged(entity, fields, excluded)
    const current = this.state.currentFields(entity, fields)
    const legacy = this.legacySources(entity.syncSpaceId, current)
    for (const [field, candidates] of combined) {
      for (const [token, row] of retained.get(field)!) candidates.set(token, row)
      const active = current.get(field)
      if (active && !(active.sourceOperationId && excluded.has(active.sourceOperationId))) {
        candidates.set(active.versionToken, { ...active, ...legacy.get(active.versionToken) })
      }
      for (const [token, row] of logged.get(field)!) candidates.set(token, row)
    }
  }

  /** 已构建或已纳入 Genesis 的旧 Outbox 不参与增量枚举，但仍能证明现有寄存器缺失的因果上下文。 */
  private legacySources(space: string, current: ReadonlyMap<string, Version>) {
    const dots = new Map<string, NonNullable<ReturnType<typeof parseOperationVersionToken>>>()
    for (const row of current.values()) {
      if (row.causalContextJson != null && row.logicalClock != null) continue
      const dot = parseOperationVersionToken(row.versionToken)
      if (dot) dots.set(row.versionToken, dot)
    }
    const result = new Map<string, Pick<Version, 'logicalClock' | 'causalContextJson'>>()
    if (!dots.size) return result
    const rows = this.database.prepare(`SELECT d.key AS token,o.sequence,o.causal_context_json
      FROM json_each(?) d JOIN sync_outbox o ON o.sync_space_id=?
        AND o.actor_incarnation_id=json_extract(d.value,'$.actorIncarnationId')
        AND o.replication_lane_id=json_extract(d.value,'$.replicationLaneId')
        AND o.sequence=json_extract(d.value,'$.sequence')`).iterate(JSON.stringify(Object.fromEntries(dots)), space)
    for (const row of rows) {
      result.set(String(row.token), { logicalClock: Number(row.sequence), causalContextJson: String(row.causal_context_json) })
    }
    return result
  }

  /** 撤销仍允许 GC 后的稳定候选参与，已拒绝的整个尾段不再成为候选。 */
  replacements(entity: Subject, fields: string[], excluded: ReadonlySet<string>): Map<string, Version> {
    const history = this.logged(entity, fields, excluded)
    const retained = this.retained(entity, fields, excluded)
    const evidence = new CausalEvidence()
    const results = new Map<string, Version>()
    for (const [field, candidates] of history) {
      for (const [token, row] of retained.get(field)!) {
        if (!candidates.has(token)) candidates.set(token, row)
      }
      if (candidates.size) results.set(field, select(candidates, field, evidence))
    }
    return results
  }

  /** 逐条解析而非将原始大载荷与其解码结果同时保存在内存中。 */
  private logged(entity: Subject, fields: string[], excluded: ReadonlySet<string>): History {
    const result: History = new Map(fields.map(field => [field, new Map()]))
    const updatedAt = Date.now()
    for (const { source, changes } of mutations(this.historyQuery, entity, excluded)) {
      for (const [fieldId, values] of result) {
        if (!Object.hasOwn(changes, fieldId)) continue
        values.set(source.versionToken, { ...entity, ...source, fieldId, valueJson: fieldJson(changes[fieldId]), updatedAt })
      }
    }
    return result
  }

  /** 按修改字段筛选候选，星标或已读更新不加载历史正文。 */
  private retained(entity: Subject, fields: string[], excluded: ReadonlySet<string>): History {
    const result: History = new Map(fields.map(field => [field, new Map()]))
    for (const row of this.state.visibleFieldCandidates(entity, fields)) {
      if (row.sourceOperationId && excluded.has(row.sourceOperationId)) continue
      result.get(row.fieldId)!.set(row.versionToken, row)
    }
    return result
  }
}

/** 原候选的值受 token 固定；只补齐缺失的元数据，避免每次触碰整代候选。 */
function changedEvidence(row: Version, prior?: Version): boolean {
  return !prior || row.sourceOperationId !== prior.sourceOperationId ||
    row.logicalClock !== prior.logicalClock || row.causalContextJson !== prior.causalContextJson
}
