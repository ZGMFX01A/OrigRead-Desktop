import type { DatabaseSync } from 'node:sqlite'
import type { SyncOutboxRecord, SyncReplicationLane } from '../../shared/sync-runtime'
import type { SyncCoverage } from '../../shared/sync-protocol'

/** 空队列探测和锁内构建使用同一范围，已归入 Genesis 的变更不再单独出站。 */
const PENDING_OUTBOX = `FROM sync_outbox WHERE sync_space_id=? AND status='PENDING_BUILD' AND genesis_included_at IS NULL`
/** 构建器默认每批处理的本地变更数，不限制总量。 */
const OUTBOX_BATCH = 100

export interface SyncLaneWriterStateRecord {
  syncSpaceId: string
  actorIncarnationId: string
  replicationLaneId: SyncReplicationLane
  lastSequence: number
  updatedAt: number
}

/** 写者序号、变更和切点归属必须共用业务写入或冻结事务；此处不另行提交记录。 */
export class SyncWriterJournal {
  constructor(private readonly connection: () => DatabaseSync) {}

  private get database(): DatabaseSync { return this.connection() }

  /** 批次冻结需要包含退休 Actor 的已提交序号；见证校验仍只读取指定 Actor。 */
  listWriterStates(syncSpaceId: string, actorIncarnationId?: string): SyncLaneWriterStateRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM sync_lane_writer_state
      WHERE sync_space_id=? AND (? IS NULL OR actor_incarnation_id=?)
      ORDER BY replication_lane_id ASC
    `).all(syncSpaceId, actorIncarnationId ?? null, actorIncarnationId ?? null) as unknown as Array<Record<string, unknown>>
    return rows.map(toWriterState)
  }

  /** 读取单条写入序列，供分配器和见证核对。 */
  findWriterState(syncSpaceId: string, actorIncarnationId: string, lane: SyncReplicationLane): SyncLaneWriterStateRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_lane_writer_state
      WHERE sync_space_id=? AND actor_incarnation_id=? AND replication_lane_id=?
    `).get(syncSpaceId, actorIncarnationId, lane) as Record<string, unknown> | undefined
    return row ? toWriterState(row) : null
  }

  /** 与对应变更在同一事务中保存已分配的序号。 */
  upsertWriterState(value: SyncLaneWriterStateRecord): void {
    this.database.prepare(`
      INSERT INTO sync_lane_writer_state(
        sync_space_id,actor_incarnation_id,replication_lane_id,last_sequence,updated_at
      ) VALUES(?,?,?,?,?)
      ON CONFLICT(sync_space_id,actor_incarnation_id,replication_lane_id) DO UPDATE SET
        last_sequence=excluded.last_sequence,updated_at=excluded.updated_at
    `).run(value.syncSpaceId, value.actorIncarnationId, value.replicationLaneId, value.lastSequence, value.updatedAt)
  }

  /** 与业务写入共用事务，保留变更时冻结的上下文。 */
  insertOutbox(value: SyncOutboxRecord): void {
    this.database.prepare(`
      INSERT INTO sync_outbox(
        outbox_id,sync_space_id,actor_incarnation_id,replication_lane_id,sequence,
        entity_type,entity_sync_id,entity_generation,mutation_type,payload_schema_version,
        payload_json,causal_context_json,observed_entity_version_json,status,created_at,updated_at
        ,genesis_included_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      value.outboxId,
      value.syncSpaceId,
      value.actorIncarnationId,
      value.replicationLaneId,
      value.sequence,
      value.entityType,
      value.entitySyncId,
      value.entityGeneration,
      value.mutationType,
      value.payloadSchemaVersion,
      value.payloadJson,
      value.causalContextJson,
      value.observedEntityVersionJson,
      value.status,
      value.createdAt,
      value.updatedAt,
      value.genesisIncludedAt
    )
  }

  /** 抢占写槽前只探测存在性，不排序或读取正文。 */
  hasPendingOutbox(syncSpaceId: string): boolean {
    return Boolean(this.database.prepare(`SELECT 1 ${PENDING_OUTBOX} LIMIT 1`).get(syncSpaceId))
  }

  /** 按构建顺序只读未被 Genesis 吸收的待建记录。 */
  listPendingOutbox(syncSpaceId: string, limit = OUTBOX_BATCH): SyncOutboxRecord[] {
    const rows = this.database.prepare(`
      SELECT * ${PENDING_OUTBOX}
      ORDER BY created_at,actor_incarnation_id,replication_lane_id,sequence LIMIT ?
    `).all(syncSpaceId, limit) as unknown as Array<Record<string, unknown>>
    return rows.map(toOutbox)
  }

  /** 字段合并只需要当前实体代次尚未纳入 Genesis 的本地候选。 */
  listGenesisCandidatesForEntity(
    input: Pick<SyncOutboxRecord, 'syncSpaceId' | 'entityType' | 'entitySyncId' | 'entityGeneration'>
  ): SyncOutboxRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM sync_outbox
      WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND entity_generation=?
        AND status IN ('PENDING_BUILD','BUILT') AND genesis_included_at IS NULL
      ORDER BY created_at,actor_incarnation_id,replication_lane_id,sequence
    `).all(input.syncSpaceId, input.entityType, input.entitySyncId, input.entityGeneration) as unknown as Array<Record<string, unknown>>
    return rows.map(toOutbox)
  }

  /** 构建完成后推进出站状态。 */
  markOutboxBuilt(outboxId: string, updatedAt: number): boolean {
    const result = this.database.prepare(`
      UPDATE sync_outbox SET status='BUILT',updated_at=?
      WHERE outbox_id=? AND status='PENDING_BUILD'
    `).run(updatedAt, outboxId)
    return Number(result.changes) === 1
  }

  /** 和快照登记共用提交边界。按 Dot 范围批量写入已签日志证据，缺失或未构建时整笔回滚。 */
  includeGenesisCut(cut: { syncSpaceId: string; genesisSessionId: string; laneFrontiers: SyncCoverage }, now: number): void {
    const eligible = `sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?
      AND sequence<=? AND genesis_included_at IS NULL`
    const record = this.database.prepare(`INSERT INTO sync_genesis_operation_coverage(operation_id,genesis_session_id,included_at)
      SELECT log.operation_id,?,? FROM (SELECT actor_incarnation_id,replication_lane_id,sequence,sync_space_id
        FROM sync_outbox WHERE ${eligible} AND status='BUILT') box
      JOIN sync_operation_log log USING(sync_space_id,actor_incarnation_id,replication_lane_id,sequence)
      WHERE log.build_status='SIGNED' AND log.author_signature IS NOT NULL AND log.author_signature<>''
      ON CONFLICT(operation_id) DO UPDATE SET genesis_session_id=excluded.genesis_session_id,included_at=excluded.included_at`)
    const include = this.database.prepare(`UPDATE sync_outbox SET genesis_included_at=?,updated_at=? WHERE ${eligible}`)
    for (const [lane, actors] of Object.entries(cut.laneFrontiers)) {
      for (const [actor, prefix] of Object.entries(actors)) {
        const range = [cut.syncSpaceId, lane, actor, prefix] as const
        const logged = record.run(cut.genesisSessionId, now, ...range)
        const included = include.run(now, now, ...range)
        if (included.changes !== logged.changes) throw new Error(`Genesis cut has no signed operation for ${lane}/${actor}<=${prefix}`)
      }
    }
  }
}

/** 将数据库序号还原为域内写者状态。 */
function toWriterState(row: Record<string, unknown>): SyncLaneWriterStateRecord {
  return {
    syncSpaceId: String(row.sync_space_id),
    actorIncarnationId: String(row.actor_incarnation_id),
    replicationLaneId: String(row.replication_lane_id) as SyncReplicationLane,
    lastSequence: Number(row.last_sequence),
    updatedAt: Number(row.updated_at)
  }
}

/** 还原业务变更发生时的上下文和 Genesis 归属。 */
function toOutbox(row: Record<string, unknown>): SyncOutboxRecord {
  return {
    outboxId: String(row.outbox_id),
    syncSpaceId: String(row.sync_space_id),
    actorIncarnationId: String(row.actor_incarnation_id),
    replicationLaneId: String(row.replication_lane_id) as SyncReplicationLane,
    sequence: Number(row.sequence),
    entityType: String(row.entity_type),
    entitySyncId: String(row.entity_sync_id),
    entityGeneration: Number(row.entity_generation),
    mutationType: String(row.mutation_type) as SyncOutboxRecord['mutationType'],
    payloadSchemaVersion: Number(row.payload_schema_version),
    payloadJson: String(row.payload_json),
    causalContextJson: String(row.causal_context_json),
    observedEntityVersionJson: row.observed_entity_version_json == null ? null : String(row.observed_entity_version_json),
    status: String(row.status) as SyncOutboxRecord['status'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    genesisIncludedAt: row.genesis_included_at == null ? null : Number(row.genesis_included_at)
  }
}
