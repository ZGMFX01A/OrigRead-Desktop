import type { DatabaseSync } from 'node:sqlite'
import type { SyncSnapshotRecord } from '../../shared/sync-paged-snapshot'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { parentRelation, relationGeneration, resolveIndexedPagedField } from './sync-paged-field-resolver'
import { snapshotRecordKey } from './sync-snapshot-records'
import { canonicalJson } from './sync-operation-canonicalizer'
import { commitSnapshotBatch, snapshotBatchCursor } from './sync-snapshot-batch-progress'
import type { PreparedSnapshotRecord } from './sync-snapshot-record-persistence'
import { snapshotCheckpoint } from './sync-snapshot-execution'

/** 仅预取轻量身份与代次，候选和实体正文各自按字节预算提交。 */
const IDENTITY_BATCH_ROWS = 256
/** 计算结果按实际紧凑 DTO 字节提交，单个合法大实体独占一批。 */
const ENTITY_BATCH_BYTES = 2 * 1024 * 1024
/** SQL 形状只有身份页、代次和字段页，连接关闭后缓存随之回收。 */
const statements = new WeakMap<DatabaseSync, Map<string, ReturnType<DatabaseSync['prepare']>>>()

export interface RecoveryIndex {
  database: DatabaseSync
  store: SyncPagedSnapshotStore
  localId: string
  targetId: string
  workId: string
  lanes: readonly string[]
}

/** 轻量身份索引驱动每实体合并；代次、删除和字段候选都由两个完整输入决定。 */
export function mergePagedEntities(input: RecoveryIndex): void {
  for (const lane of input.lanes.filter(value => value !== 'AUTH')) mergeLane(input, lane)
}

interface Identity extends EntityFilter { deleted: boolean }
interface EntityBatch { lane: string; phase: string; identities: readonly Identity[] }

/** 同一身份页先提交双方候选，再裁决实体；旧版实体断点之前的级联删除不会被重新填回。 */
function mergeLane(input: RecoveryIndex, lane: string): void {
  const phase = `entities:${lane}`
  const saved = snapshotBatchCursor(input.database, { job: input.workId, phase })
  let after = saved ? JSON.parse(saved) as { type: string; id: string } : undefined
  for (;;) {
    snapshotCheckpoint()
    const seek = after ? ' AND (entity_type,entity_sync_id)>(?,?)' : ''
    const rows = query(input.database, `SELECT entity_type,entity_sync_id,MAX(generation) AS generation,
      MAX(generation) FILTER (WHERE kind='TOMBSTONE') AS deleted_generation
      FROM sync_paged_snapshot_record WHERE snapshot_bundle_id IN (?,?) AND replication_lane_id=?
        AND kind IN ('ENTITY','TOMBSTONE') AND (replication_lane_id<>'CORE_META' OR entity_type='alias_edge')
        ${seek} GROUP BY entity_type,entity_sync_id ORDER BY entity_type,entity_sync_id LIMIT ${IDENTITY_BATCH_ROWS}`).all(input.localId, input.targetId, lane, ...(after ? [after.type, after.id] : []))
    if (!rows.length) return
    // 未曾删除时 SQL 返回 NULL，不能转成第零代墓碑。
    const identities = rows.map(row => ({ lane, entityType: String(row.entity_type), entitySyncId: String(row.entity_sync_id),
      generation: Number(row.generation), deleted: row.deleted_generation === row.generation }))
    retainCandidates(input, lane, identities)
    writeEntities(input, { phase, lane, identities })
    const last = identities.at(-1)!
    after = { type: last.entityType, id: last.entitySyncId }
  }
}

/** 规范化、因果裁决和完整准备均在事务外；一批输出与最后的逻辑实体键共同提交。 */
function writeEntities(input: RecoveryIndex, batch: EntityBatch): void {
  let pending: PreparedSnapshotRecord[] = [], bytes = 0, cursor = ''
  // 实体和最后的逻辑键必须同批可见，不能越过未提交的候选。
  const flush = () => {
    if (!pending.length) return
    commitSnapshotBatch(input.database, { job: input.workId, phase: batch.phase, cursor,
      rows: pending.length, bytes, budget: input.store.lifecycle.budget }, () => {
      for (const record of pending) { snapshotCheckpoint(); input.store.writePrepared(record) }
    })
    pending = []; bytes = 0
  }
  for (const identity of batch.identities) {
    snapshotCheckpoint()
    const record = input.store.prepareRecord({ snapshotBundleId: input.workId, lane: batch.lane, record: mergeEntity(input, identity) })
    const size = Buffer.byteLength(record.stored) + Buffer.byteLength(record.source.encoded ?? '')
    if (pending.length && (pending.length === IDENTITY_BATCH_ROWS || bytes + size > ENTITY_BATCH_BYTES)) flush()
    pending.push(record); bytes += size
    cursor = JSON.stringify({ type: identity.entityType, id: identity.entitySyncId })
    if (bytes >= ENTITY_BATCH_BYTES) flush()
  }
  flush()
}

/** delete-wins 覆盖同一代次；重建的新代次不继承旧代次的字段候选或正文引用。 */
function mergeEntity(input: RecoveryIndex, filter: Identity): SyncSnapshotRecord {
  if (filter.deleted) return chooseDeletion(input, filter)
  const entity = firstEntity(input, filter)
  if (!entity) throw new Error('SNAPSHOT_CORRUPTED: current recovery generation has no entity or deletion')
  const fields = mergedFields(input, { ...filter, fields: entity.value.fields as Record<string, unknown> })
  const value = { ...entity.value, fields }
  return { kind: 'ENTITY', key: snapshotRecordKey('ENTITY', value), value }
}

interface EntityFilter { lane: string; entityType: string; entitySyncId: string; generation: number }

/** 多个同代次删除都保留 delete-wins 事实，代表见证使用 token/时间的确定性顺序。 */
function chooseDeletion(input: RecoveryIndex, filter: EntityFilter): SyncSnapshotRecord {
  let winner: SyncSnapshotRecord | undefined
  for (const id of [input.localId, input.targetId]) for (const record of input.store.records({ snapshotBundleId: id, ...filter, kind: 'TOMBSTONE' })) {
    if (!winner || canonicalJson(JSON.stringify(record)) > canonicalJson(JSON.stringify(winner))) winner = record
  }
  if (!winner) throw new Error('SNAPSHOT_CORRUPTED: current recovery deletion disappeared')
  return winner
}

/** 基础字段仅来自当前代次的真实 ENTITY；两侧不同值必须有完整字段候选来裁决。 */
function firstEntity(input: RecoveryIndex, filter: EntityFilter): SyncSnapshotRecord | undefined {
  for (const id of [input.localId, input.targetId]) {
    const record = input.store.records({ snapshotBundleId: id, ...filter, kind: 'ENTITY' }).next().value
    if (record) return record
  }
  return undefined
}

/** 只给当前存活代次复制候选；第二侧读到第一侧已提交证据，同 token 不同值仍是协议冲突。 */
function retainCandidates(input: RecoveryIndex, lane: string, identities: readonly Identity[]): void {
  const live = identities.filter(identity => !identity.deleted)
  if (!live.length) return
  for (const source of new Set([input.localId, input.targetId])) {
    input.store.copyCandidates({ source, target: input.workId, lane, live })
  }
}

/** 保留全部候选，以完整因果极大集重建 ENTITY 值；正文 Hash 字段使用产品投影名称。 */
function mergedFields(input: RecoveryIndex, filter: EntityFilter & { fields: Record<string, unknown> }): Record<string, unknown> {
  const fields = { ...filter.fields }
  const group = { snapshotBundleId: input.workId, lane: filter.lane, entityType: filter.entityType,
    entitySyncId: filter.entitySyncId, generation: filter.generation, kind: 'FIELD_VERSION' as const }
  const relation = parentRelation(filter.entityType)
  for (const fieldId of entityFieldIds(input, filter)) {
    if (fieldId === relation?.generation) continue
    const winner = resolveIndexedPagedField({ candidates: () => input.store.derived.fields({ ...group, fieldId }),
      fieldId, readWinner: field => input.store.fieldRecord(field) })
    const name = filter.entityType === 'article' && fieldId === 'fullContentHtml' ? 'fullContentHash' : fieldId
    fields[name] = JSON.parse(String(winner.value.valueJson))
    if (relation?.id === name) {
      const generation = relationGeneration(input.store, group, winner)
      if (generation == null) delete fields[relation.generation]
      else fields[relation.generation] = generation
    }
  }
  return fields
}

/** 身份批次游标在解析 winner 前关闭，避免将整个实体字段扫描挂在写事务期间。 */
function *entityFieldIds(input: RecoveryIndex, filter: EntityFilter): Generator<string> {
  let after: string | undefined
  for (;;) {
    const seek = after === undefined ? '' : ' AND field_id>?'
    const rows = query(input.database, `SELECT DISTINCT field_id FROM sync_paged_snapshot_record WHERE snapshot_bundle_id=?
      AND replication_lane_id=? AND entity_type=? AND entity_sync_id=? AND generation=? AND kind='FIELD_VERSION' ${seek}
      ORDER BY field_id LIMIT ${IDENTITY_BATCH_ROWS}`)
      .all(input.workId, filter.lane, filter.entityType, filter.entitySyncId, filter.generation, ...(after === undefined ? [] : [after]))
    if (!rows.length) return
    for (const row of rows) { after = String(row.field_id); yield after }
  }
}

/** 固定列查询复用原生语句，逐实体合并不积累数千份同形 SQL。 */
function query(database: DatabaseSync, sql: string): ReturnType<DatabaseSync['prepare']> {
  let queries = statements.get(database)
  if (!queries) { queries = new Map(); statements.set(database, queries) }
  let statement = queries.get(sql)
  if (!statement) { statement = database.prepare(sql); queries.set(sql, statement) }
  return statement
}
