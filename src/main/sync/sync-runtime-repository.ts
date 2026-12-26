import { forgetAccountParents } from './sync-evicted-article-parent'
import { legacyGenesisObservations } from './sync-legacy-genesis'
import { EXPORTABLE_PAGED_HEAD, PAGED_HEAD_ORDER, PAGED_HEAD_ORIGIN } from './sync-paged-export-catalog'
import { frozenSnapshotDatabase } from './sync-frozen-database-context'
import type { DatabaseSync } from 'node:sqlite'
import type {
  SyncActorStatus,
  SyncGenesisSessionRecord,
  SyncOperationRecord,
  SyncOutboxRecord,
  SyncReplicationLane,
  SyncSnapshotBundleRecord,
  SyncSnapshotShardRecord,
  SyncSpaceLifecycleState
} from '../../shared/sync-runtime'
import { cloneSyncCoverage, type SyncAuthProtocolObject, type SyncCoverage, type SyncRange } from '../../shared/sync-protocol'

/** 空队列探测和锁内构建使用同一范围，已归入 Genesis 的变更不再单独出站。 */
const PENDING_OUTBOX = `FROM sync_outbox WHERE sync_space_id=? AND status='PENDING_BUILD' AND genesis_included_at IS NULL`

/** 稳定证明、LAN 公告和取页共用日志条件，基线分别由授权账本和传输层提供。 */
const SIGNED_LOG = `FROM sync_operation_log log
  WHERE log.sync_space_id=? AND log.build_status='SIGNED' AND log.replication_lane_id=? AND log.actor_incarnation_id=?
    AND log.author_signature IS NOT NULL AND log.author_signature<>''
    AND NOT EXISTS (SELECT 1 FROM sync_inbox_operation inbox WHERE inbox.operation_id=log.operation_id AND inbox.state='REJECTED')`

/** 撤销补签只能使用目标成员实际入站的日志，不能仅凭签名表有同一个 Dot。 */
const INBOUND_AUTHOR = `AND log.author_device_id=? AND EXISTS (
  SELECT 1 FROM sync_inbox_operation inbox WHERE inbox.operation_id=log.operation_id)`

interface TailInspection {
  types: readonly string[]
  check(record: Pick<SyncOperationRecord, 'entityType' | 'operationType' | 'payloadJson'>): void
}

export interface SyncLocalSpaceBindingRecord {
  localAccountId: number
  syncSpaceId: string
  lifecycleState: SyncSpaceLifecycleState
  genesisSessionId: string | null
  createdAt: number
  updatedAt: number
}

export interface SyncDeviceIdentityRecord {
  deviceId: string
  witnessId: string
  createdAt: number
  updatedAt: number
}

export interface SyncActorRecord {
  actorIncarnationId: string
  syncSpaceId: string
  deviceId: string
  status: SyncActorStatus
  createdAt: number
  retiredAt: number | null
}

export interface SyncLaneWriterStateRecord {
  syncSpaceId: string
  actorIncarnationId: string
  replicationLaneId: SyncReplicationLane
  lastSequence: number
  updatedAt: number
}

export interface SyncAppliedFrontierRecord {
  syncSpaceId: string
  replicationLaneId: SyncReplicationLane
  actorIncarnationId: string
  appliedPrefix: number
  updatedAt: number
}

export interface ActiveAuthGrant {
  authGrantId: string
  authEpoch: number
  isOwner: boolean
}

export class SyncRuntimeRepository {
  /** 冻结转换只读取当前 cut 的副本，正常业务使用注入的数据库。 */
  private readonly liveDatabase: DatabaseSync
  private get database(): DatabaseSync { return frozenSnapshotDatabase(this.liveDatabase) }
  actorBelongsTo(syncSpaceId: string, actorIncarnationId: string, authorDeviceId: string): boolean {
    return Boolean(this.database.prepare(`SELECT 1 FROM sync_actor_author
      WHERE sync_space_id=? AND actor_incarnation_id=? AND author_device_id=?`)
      .get(syncSpaceId, actorIncarnationId, authorDeviceId))
  }
  private savepointCounter = 0

  constructor(database: DatabaseSync) {
    this.liveDatabase = database
  }

  /** Internal Sync Core handle; business repositories must not depend on this. */
  databaseHandle(): DatabaseSync { return this.database }

  /** 先读后写的同步操作须在建立 WAL 读视图前取得写锁，避免被其他连接的提交打断。 */
  writeTransaction<T>(work: () => T): T {
    const database = this.database
    // 配对、快照安装等外层事务拥有提交权，内部失败只回滚本次保存点。
    if (database.isTransaction) return this.transaction(work)
    database.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      database.exec('COMMIT')
      return result
    } catch (error) {
      // SQLite 可能已因存储错误自动回滚，不能用二次回滚异常覆盖原始错误。
      if (database.isTransaction) database.exec('ROLLBACK')
      throw error
    }
  }

  /** 保留延迟事务和嵌套保存点，读取固定视图时不抢占其他连接的写锁。 */
  transaction<T>(work: () => T): T {
    const database = this.database
    const savepoint = `origread_sync_${++this.savepointCounter}`
    database.exec(`SAVEPOINT ${savepoint}`)
    try {
      const result = work()
      database.exec(`RELEASE SAVEPOINT ${savepoint}`)
      return result
    } catch (error) {
      // 整个事务被 SQLite 自动回滚后，保存点也已消失，应直接保留最初的存储错误。
      if (database.isTransaction) {
        database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`)
        database.exec(`RELEASE SAVEPOINT ${savepoint}`)
      }
      throw error
    }
  }

  findBinding(localAccountId: number): SyncLocalSpaceBindingRecord | null {
    const row = this.database.prepare(`
      SELECT b.* FROM sync_local_space_binding b
      INNER JOIN accounts a ON a.id=b.local_account_id
      WHERE b.local_account_id=?
      LIMIT 1
    `)
      .get(localAccountId) as Record<string, unknown> | undefined
    return row ? toBinding(row) : null
  }

  findBindingBySpace(syncSpaceId: string): SyncLocalSpaceBindingRecord | null {
    const row = this.database.prepare(`
      SELECT b.* FROM sync_local_space_binding b
      INNER JOIN accounts a ON a.id=b.local_account_id
      WHERE b.sync_space_id=?
      LIMIT 1
    `)
      .get(syncSpaceId) as Record<string, unknown> | undefined
    return row ? toBinding(row) : null
  }

  listOrphanBindings(): SyncLocalSpaceBindingRecord[] {
    const rows = this.database.prepare(`
      SELECT b.* FROM sync_local_space_binding b
      LEFT JOIN accounts a ON a.id=b.local_account_id
      WHERE a.id IS NULL
      ORDER BY b.local_account_id
    `).all() as unknown as Array<Record<string, unknown>>
    return rows.map(toBinding)
  }

  upsertBinding(value: SyncLocalSpaceBindingRecord): void {
    this.database.prepare(`
      INSERT INTO sync_local_space_binding(
        local_account_id,sync_space_id,lifecycle_state,genesis_session_id,created_at,updated_at
      ) VALUES(?,?,?,?,?,?)
      ON CONFLICT(local_account_id) DO UPDATE SET
        sync_space_id=excluded.sync_space_id,
        lifecycle_state=excluded.lifecycle_state,
        genesis_session_id=excluded.genesis_session_id,
        updated_at=excluded.updated_at
    `).run(
      value.localAccountId,
      value.syncSpaceId,
      value.lifecycleState,
      value.genesisSessionId,
      value.createdAt,
      value.updatedAt
    )
  }

  /** 解绑前仍可按账户精确找到空间，一并回收其本机驱逐见证。 */
  deleteBinding(localAccountId: number): void {
    forgetAccountParents(this.database, localAccountId)
    this.clearSpaceJoinBootstrap(localAccountId)
    this.database.prepare('DELETE FROM sync_local_space_binding WHERE local_account_id=?')
      .run(localAccountId)
  }

  clearSpaceJoinBootstrap(localAccountId: number): void {
    this.database.prepare('DELETE FROM sync_space_join_bootstrap WHERE local_account_id=?')
      .run(localAccountId)
  }

  findDeviceIdentity(): SyncDeviceIdentityRecord | null {
    const row = this.database.prepare('SELECT * FROM sync_device_identity WHERE singleton_id=1')
      .get() as Record<string, unknown> | undefined
    return row ? {
      deviceId: String(row.device_id),
      witnessId: String(row.witness_id),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    } : null
  }

  replaceDeviceIdentity(value: SyncDeviceIdentityRecord): void {
    this.database.prepare(`
      INSERT INTO sync_device_identity(singleton_id,device_id,witness_id,created_at,updated_at)
      VALUES(1,?,?,?,?)
      ON CONFLICT(singleton_id) DO UPDATE SET
        device_id=excluded.device_id,
        witness_id=excluded.witness_id,
        created_at=excluded.created_at,
        updated_at=excluded.updated_at
    `).run(value.deviceId, value.witnessId, value.createdAt, value.updatedAt)
  }

  findActiveActor(syncSpaceId: string): SyncActorRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_actor_incarnation
      WHERE sync_space_id=? AND status='ACTIVE'
      ORDER BY created_at DESC,actor_incarnation_id DESC LIMIT 1
    `).get(syncSpaceId) as Record<string, unknown> | undefined
    return row ? toActor(row) : null
  }

  listActors(syncSpaceId: string): SyncActorRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM sync_actor_incarnation
      WHERE sync_space_id=?
      ORDER BY created_at ASC,actor_incarnation_id ASC
    `).all(syncSpaceId) as unknown as Array<Record<string, unknown>>
    return rows.map(toActor)
  }

  findActor(actorIncarnationId: string): SyncActorRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_actor_incarnation WHERE actor_incarnation_id=? LIMIT 1
    `).get(actorIncarnationId) as Record<string, unknown> | undefined
    return row ? toActor(row) : null
  }

  insertActor(value: SyncActorRecord): void {
    this.database.prepare(`
      INSERT INTO sync_actor_incarnation(
        actor_incarnation_id,sync_space_id,device_id,status,created_at,retired_at
      ) VALUES(?,?,?,?,?,?)
    `).run(
      value.actorIncarnationId,
      value.syncSpaceId,
      value.deviceId,
      value.status,
      value.createdAt,
      value.retiredAt
    )
  }

  retireActor(actorIncarnationId: string, retiredAt: number): void {
    this.database.prepare(`
      UPDATE sync_actor_incarnation SET status='RETIRED',retired_at=?
      WHERE actor_incarnation_id=? AND status='ACTIVE'
    `).run(retiredAt, actorIncarnationId)
  }

  /** 批次冻结需要包含退休 Actor 的已提交序号；见证校验仍只读取指定 Actor。 */
  listWriterStates(syncSpaceId: string, actorIncarnationId?: string): SyncLaneWriterStateRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM sync_lane_writer_state
      WHERE sync_space_id=? AND (? IS NULL OR actor_incarnation_id=?)
      ORDER BY replication_lane_id ASC
    `).all(syncSpaceId, actorIncarnationId ?? null, actorIncarnationId ?? null) as unknown as Array<Record<string, unknown>>
    return rows.map(toWriterState)
  }

  findWriterState(syncSpaceId: string, actorIncarnationId: string, lane: SyncReplicationLane): SyncLaneWriterStateRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_lane_writer_state
      WHERE sync_space_id=? AND actor_incarnation_id=? AND replication_lane_id=?
    `).get(syncSpaceId, actorIncarnationId, lane) as Record<string, unknown> | undefined
    return row ? toWriterState(row) : null
  }

  upsertWriterState(value: SyncLaneWriterStateRecord): void {
    this.database.prepare(`
      INSERT INTO sync_lane_writer_state(
        sync_space_id,actor_incarnation_id,replication_lane_id,last_sequence,updated_at
      ) VALUES(?,?,?,?,?)
      ON CONFLICT(sync_space_id,actor_incarnation_id,replication_lane_id) DO UPDATE SET
        last_sequence=excluded.last_sequence,updated_at=excluded.updated_at
    `).run(value.syncSpaceId, value.actorIncarnationId, value.replicationLaneId, value.lastSequence, value.updatedAt)
  }

  listAppliedFrontiers(syncSpaceId: string): SyncAppliedFrontierRecord[] {
    const rows = this.database.prepare(`
      SELECT sync_space_id,replication_lane_id,actor_incarnation_id,applied_prefix,updated_at
      FROM sync_coverage WHERE sync_space_id=?
      ORDER BY replication_lane_id ASC,actor_incarnation_id ASC
    `).all(syncSpaceId) as unknown as Array<Record<string, unknown>>
    return rows.map((row) => ({
      syncSpaceId: String(row.sync_space_id),
      replicationLaneId: String(row.replication_lane_id) as SyncReplicationLane,
      actorIncarnationId: String(row.actor_incarnation_id),
      appliedPrefix: Number(row.applied_prefix),
      updatedAt: Number(row.updated_at)
    }))
  }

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

  listPendingOutbox(syncSpaceId: string, limit = 100): SyncOutboxRecord[] {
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

  upsertGenesisSession(value: SyncGenesisSessionRecord): void {
    this.database.prepare(`
      INSERT INTO sync_genesis_session(
        genesis_session_id,sync_space_id,genesis_baseline_id,cross_db_cut_id,stage,
        captured_at,lane_frontiers_json,error_message,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(genesis_session_id) DO UPDATE SET
        sync_space_id=excluded.sync_space_id,
        genesis_baseline_id=excluded.genesis_baseline_id,
        cross_db_cut_id=excluded.cross_db_cut_id,
        stage=excluded.stage,
        captured_at=excluded.captured_at,
        lane_frontiers_json=excluded.lane_frontiers_json,
        error_message=excluded.error_message,
        updated_at=excluded.updated_at
    `).run(
      value.genesisSessionId,
      value.syncSpaceId,
      value.genesisBaselineId,
      value.crossDbCutId,
      value.stage,
      value.capturedAt,
      value.laneFrontiersJson,
      value.errorMessage,
      value.createdAt,
      value.updatedAt
    )
  }

  findGenesisSession(genesisSessionId: string): SyncGenesisSessionRecord | null {
    const row = this.database.prepare(
      'SELECT * FROM sync_genesis_session WHERE genesis_session_id=? LIMIT 1'
    ).get(genesisSessionId) as Record<string, unknown> | undefined
    return row ? toGenesisSession(row) : null
  }

  findLatestGenesisSession(syncSpaceId: string): SyncGenesisSessionRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_genesis_session
      WHERE sync_space_id=?
      ORDER BY updated_at DESC,genesis_session_id DESC LIMIT 1
    `).get(syncSpaceId) as Record<string, unknown> | undefined
    return row ? toGenesisSession(row) : null
  }

  /** 本地捕获与已安装分页基线都必须进入后续操作的因果上下文。 */
  observedGenesisBaselinesByLane(syncSpaceId: string): Record<string, string[]> {
    const observed = new Map<string, Set<string>>()
    const latest = this.findLatestGenesisSession(syncSpaceId)
    if (latest && ['SNAPSHOT_BUILT', 'TAIL_REPLAY', 'ACTIVE'].includes(latest.stage)) {
      for (const lane of ['CORE_META', 'LIBRARY', 'ARTICLE_STATE', 'CONFIG', 'AI_HISTORY', 'AUTH']) {
        observed.set(lane, new Set([latest.genesisBaselineId]))
      }
    }
    for (const row of this.genesisObservations(syncSpaceId)) {
      const lane = String(row.replication_lane_id)
      const values = observed.get(lane) ?? new Set<string>()
      values.add(String(row.baseline))
      observed.set(lane, values)
    }
    return Object.fromEntries(
      [...observed.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([lane, values]) => [lane, [...values].sort()])
    )
  }

  /** 分片和分页共用空间范围；独立的存储证据决定每个域实际观察到的基线。 */
  private *genesisObservations(space: string) {
    yield* legacyGenesisObservations(this.database, space)
    yield* this.pagedGenesisObservations(space)
  }

  /** 旧库父关系只从本机已观察过的文章域取证，不能读取下载中或其它空间的快照。 */
  observedArticleBundles(space: string): { paged: string[]; legacy: string[] } {
    const paged = new Set<string>()
    const legacy = new Set<string>()
    for (const row of this.pagedGenesisObservations(space)) {
      if (row.replication_lane_id === 'ARTICLE_STATE') paged.add(String(row.snapshot_bundle_id))
    }
    for (const row of legacyGenesisObservations(this.database, space)) {
      if (row.replication_lane_id === 'ARTICLE_STATE') legacy.add(String(row.snapshot_bundle_id))
    }
    return { paged: [...paged], legacy: [...legacy] }
  }

  /** 目录可比分页对象活得更久。必须是原空间、原根的已发布页面，且已由本机切点或同根安装回执观察。 */
  private pagedGenesisObservations(space: string) {
    return this.database.prepare(`SELECT r.snapshot_bundle_id,r.replication_lane_id,
      json_extract(r.record_json,'$.value.genesisBaselineId') AS baseline
      FROM sync_snapshot_bundle b JOIN sync_paged_snapshot p ON p.snapshot_bundle_id=b.snapshot_bundle_id
        AND p.sync_space_id=b.sync_space_id AND p.state='VERIFIED'
      JOIN sync_paged_snapshot_record r ON r.snapshot_bundle_id=p.snapshot_bundle_id
      WHERE b.sync_space_id=? AND r.kind='GENESIS'
        AND json_extract(p.manifest_json,'$.snapshotBundleId')=b.snapshot_bundle_id
        AND json_extract(p.manifest_json,'$.syncSpaceId')=b.sync_space_id
        AND json_extract(p.manifest_json,'$.rootHash')=b.root_hash AND (
        EXISTS(SELECT 1 FROM sync_genesis_session g WHERE g.genesis_session_id=b.genesis_session_id
          AND g.sync_space_id=b.sync_space_id AND g.genesis_baseline_id=b.genesis_baseline_id
          AND b.snapshot_bundle_id NOT LIKE 'snapshot:merge:%')
        OR EXISTS(SELECT 1 FROM sync_recovery_capsule c WHERE c.sync_space_id=b.sync_space_id
          AND c.target_snapshot_bundle_id=b.snapshot_bundle_id AND c.reason IN ('SNAPSHOT_BASELINE_READY','SNAPSHOT_INSTALL_READY')
          AND json_extract(c.recovery_state_json,'$.rootHash')=b.root_hash
          AND r.replication_lane_id IN (SELECT value FROM json_each(c.recovery_state_json,'$.installedLanes'))))
      ORDER BY r.replication_lane_id,r.record_key`).iterate(space)
  }

  upsertSnapshotBundle(value: SyncSnapshotBundleRecord): void {
    this.database.prepare(`
      INSERT INTO sync_snapshot_bundle(
        snapshot_bundle_id,sync_space_id,genesis_session_id,genesis_baseline_id,
        snapshot_class,auth_stability_checkpoint_id,root_hash,policy_hash,captured_at,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(snapshot_bundle_id) DO UPDATE SET
        sync_space_id=excluded.sync_space_id,
        genesis_session_id=excluded.genesis_session_id,
        genesis_baseline_id=excluded.genesis_baseline_id,
        snapshot_class=excluded.snapshot_class,
        auth_stability_checkpoint_id=excluded.auth_stability_checkpoint_id,
        root_hash=excluded.root_hash,
        policy_hash=excluded.policy_hash,
        captured_at=excluded.captured_at,
        created_at=excluded.created_at
    `).run(
      value.snapshotBundleId,
      value.syncSpaceId,
      value.genesisSessionId,
      value.genesisBaselineId,
      value.snapshotClass,
      value.authStabilityCheckpointId ?? null,
      value.rootHash,
      value.policyHash,
      value.capturedAt,
      value.createdAt
    )
  }

  findSnapshotBundle(snapshotBundleId: string): SyncSnapshotBundleRecord | null {
    const row = this.database.prepare(
      'SELECT * FROM sync_snapshot_bundle WHERE snapshot_bundle_id=? LIMIT 1'
    ).get(snapshotBundleId) as Record<string, unknown> | undefined
    return row ? toSnapshotBundle(row) : null
  }

  findLatestSnapshotBundle(
    syncSpaceId: string,
    snapshotClass?: SyncSnapshotBundleRecord['snapshotClass']
  ): SyncSnapshotBundleRecord | null {
    const row = snapshotClass
      ? this.database.prepare(
          'SELECT * FROM sync_snapshot_bundle WHERE sync_space_id=? AND snapshot_class=? ' +
          'ORDER BY created_at DESC,snapshot_bundle_id DESC LIMIT 1'
        ).get(syncSpaceId, snapshotClass) as Record<string, unknown> | undefined
      : this.database.prepare(
          'SELECT * FROM sync_snapshot_bundle WHERE sync_space_id=? ' +
          'ORDER BY created_at DESC,snapshot_bundle_id DESC LIMIT 1'
        ).get(syncSpaceId) as Record<string, unknown> | undefined
    return row ? toSnapshotBundle(row) : null
  }

  findLatestExportableSnapshotBundle(
    syncSpaceId: string,
    snapshotClass?: SyncSnapshotBundleRecord['snapshotClass']
  ): SyncSnapshotBundleRecord | null {
    const classClause = snapshotClass ? 'AND b.snapshot_class=?' : ''
    const sql =
      'SELECT b.* FROM sync_snapshot_bundle b ' +
      'INNER JOIN sync_genesis_session g ON g.genesis_session_id=b.genesis_session_id ' +
      'WHERE b.sync_space_id=? ' + classClause +
      ' ORDER BY b.created_at DESC,b.snapshot_bundle_id DESC LIMIT 1'
    const row = (snapshotClass
      ? this.database.prepare(sql).get(syncSpaceId, snapshotClass)
      : this.database.prepare(sql).get(syncSpaceId)) as Record<string, unknown> | undefined
    return row ? toSnapshotBundle(row) : null
  }

  /** LAN 只从本机已发布的同根分页目录选头。先匹配协商域再排序，避免旧分片或同刻的核心变体遮挡完整包。 */
  latestPagedExport(input: { space: string; snapshotClass: string | null; required: readonly string[];
    enabled: readonly string[] }): string | null {
    const row = this.database.prepare(`SELECT p.manifest_json FROM sync_snapshot_bundle b
      JOIN sync_paged_snapshot p ON p.snapshot_bundle_id=b.snapshot_bundle_id AND p.sync_space_id=b.sync_space_id
        AND p.state='VERIFIED' AND json_extract(p.manifest_json,'$.rootHash')=b.root_hash
      ${PAGED_HEAD_ORIGIN}
      WHERE b.sync_space_id=? AND (? IS NULL OR b.snapshot_class=?)
        AND json_extract(p.manifest_json,'$.snapshotBundleId')=b.snapshot_bundle_id
        AND json_extract(p.manifest_json,'$.syncSpaceId')=b.sync_space_id
        AND ${EXPORTABLE_PAGED_HEAD}
        AND NOT EXISTS(SELECT value FROM json_each(?)
          EXCEPT SELECT json_extract(value,'$.replicationLaneId') FROM json_each(p.manifest_json,'$.lanes'))
        AND (b.snapshot_class<>'BOOTSTRAP_RECOVERY' OR NOT EXISTS(
          SELECT json_extract(value,'$.replicationLaneId') FROM json_each(p.manifest_json,'$.lanes')
          EXCEPT SELECT value FROM json_each(?)))
      ORDER BY ${PAGED_HEAD_ORDER},
        (json_array_length(p.manifest_json,'$.lanes')=?) DESC,
        json_array_length(p.manifest_json,'$.lanes') DESC,b.rowid DESC LIMIT 1`)
      .get(input.space, input.snapshotClass, input.snapshotClass, JSON.stringify(input.required), JSON.stringify(input.enabled),
        input.enabled.length)
    return row ? String(row.manifest_json) : null
  }

  /** 按 ID 请求也不得绕过最新头的安装证明；派生范围引用的是收窄前已安装的原始合并根。 */
  installedMerge(space: string, bundleId: string): boolean {
    const row = this.database.prepare(`SELECT 1 FROM sync_snapshot_bundle b JOIN sync_paged_snapshot p
      ON p.snapshot_bundle_id=b.snapshot_bundle_id AND p.sync_space_id=b.sync_space_id AND p.state='VERIFIED'
        AND json_extract(p.manifest_json,'$.rootHash')=b.root_hash
      ${PAGED_HEAD_ORIGIN}
      WHERE b.sync_space_id=? AND b.snapshot_bundle_id=? AND ${EXPORTABLE_PAGED_HEAD}
        AND json_extract(p.manifest_json,'$.snapshotBundleId')=b.snapshot_bundle_id
        AND json_extract(p.manifest_json,'$.syncSpaceId')=b.sync_space_id`).get(space, bundleId)
    return Boolean(row)
  }

  upsertSnapshotShard(value: SyncSnapshotShardRecord): void {
    this.database.prepare(`
      INSERT INTO sync_snapshot_shard(
        snapshot_bundle_id,sync_space_id,replication_lane_id,frontier_json,entity_state_json,
        field_version_state_json,causal_metadata_json,genesis_coverage_json,
        deletion_generation_summary_json,blob_manifest_index_json,blob_reference_index_json,content_hash,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(snapshot_bundle_id,replication_lane_id) DO UPDATE SET
        sync_space_id=excluded.sync_space_id,
        frontier_json=excluded.frontier_json,
        entity_state_json=excluded.entity_state_json,
        field_version_state_json=excluded.field_version_state_json,
        causal_metadata_json=excluded.causal_metadata_json,
        genesis_coverage_json=excluded.genesis_coverage_json,
        deletion_generation_summary_json=excluded.deletion_generation_summary_json,
        blob_manifest_index_json=excluded.blob_manifest_index_json,
        blob_reference_index_json=excluded.blob_reference_index_json,
        content_hash=excluded.content_hash,
        created_at=excluded.created_at
    `).run(
      value.snapshotBundleId,
      value.syncSpaceId,
      value.replicationLaneId,
      value.frontierJson,
      value.entityStateJson,
      value.fieldVersionStateJson,
      value.causalMetadataJson,
      value.genesisCoverageJson,
      value.deletionGenerationSummaryJson,
      value.blobManifestIndexJson,
      value.blobReferenceIndexJson,
      value.contentHash,
      value.createdAt
    )
  }

  /** 收窄的旧分片直接在 SQLite 内复制，晋升事务不把文章正文搬回主进程。 */
  copySnapshotShards(source: string, target: string, lanes: string[]): void {
    const result = this.database.prepare(`INSERT OR REPLACE INTO sync_snapshot_shard(
        snapshot_bundle_id,sync_space_id,replication_lane_id,frontier_json,entity_state_json,
        field_version_state_json,causal_metadata_json,genesis_coverage_json,deletion_generation_summary_json,
        blob_manifest_index_json,blob_reference_index_json,content_hash,created_at)
      SELECT ?,sync_space_id,replication_lane_id,frontier_json,entity_state_json,
        field_version_state_json,causal_metadata_json,genesis_coverage_json,deletion_generation_summary_json,
        blob_manifest_index_json,blob_reference_index_json,content_hash,created_at
      FROM sync_snapshot_shard WHERE snapshot_bundle_id=? AND replication_lane_id IN (SELECT value FROM json_each(?))`)
      .run(target, source, JSON.stringify(lanes))
    if (Number(result.changes) !== lanes.length) throw new Error('SNAPSHOT_CORRUPTED: promotion source shard disappeared')
  }

  listSnapshotShards(snapshotBundleId: string): SyncSnapshotShardRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM sync_snapshot_shard
      WHERE snapshot_bundle_id=?
      ORDER BY replication_lane_id ASC
    `).all(snapshotBundleId) as unknown as Array<Record<string, unknown>>
    return rows.map(toSnapshotShard)
  }

  listSnapshotShardDescriptors(snapshotBundleId: string): Array<{
    replicationLaneId: SyncReplicationLane
    frontierJson: string
    contentHash: string
  }> {
    const rows = this.database.prepare(`
      SELECT replication_lane_id,frontier_json,content_hash
      FROM sync_snapshot_shard
      WHERE snapshot_bundle_id=?
      ORDER BY replication_lane_id ASC
    `).all(snapshotBundleId) as unknown as Array<Record<string, unknown>>
    return rows.map((row) => ({
      replicationLaneId: String(row.replication_lane_id) as SyncReplicationLane,
      frontierJson: String(row.frontier_json),
      contentHash: String(row.content_hash)
    }))
  }

  findSnapshotShard(snapshotBundleId: string, lane: SyncReplicationLane | string): SyncSnapshotShardRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_snapshot_shard
      WHERE snapshot_bundle_id=? AND replication_lane_id=?
      LIMIT 1
    `).get(snapshotBundleId, lane) as Record<string, unknown> | undefined
    return row ? toSnapshotShard(row) : null
  }

  upsertSnapshotStreamStage(value: {
    syncSpaceId: string
    snapshotBundleId: string
    sourceSnapshotBundleId: string
    transportPeerDeviceId: string
    manifestJson: string
    state: string
    createdAt: number
    updatedAt: number
  }): void {
    this.database.prepare(`
      INSERT INTO sync_snapshot_stream_stage(
        sync_space_id,snapshot_bundle_id,source_snapshot_bundle_id,transport_peer_device_id,
        manifest_json,state,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,snapshot_bundle_id) DO UPDATE SET
        source_snapshot_bundle_id=excluded.source_snapshot_bundle_id,
        transport_peer_device_id=excluded.transport_peer_device_id,
        manifest_json=excluded.manifest_json,
        state=excluded.state,
        updated_at=excluded.updated_at
    `).run(
      value.syncSpaceId,
      value.snapshotBundleId,
      value.sourceSnapshotBundleId,
      value.transportPeerDeviceId,
      value.manifestJson,
      value.state,
      value.createdAt,
      value.updatedAt
    )
  }

  findSnapshotStreamStage(syncSpaceId: string, snapshotBundleId: string): {
    syncSpaceId: string
    snapshotBundleId: string
    sourceSnapshotBundleId: string
    transportPeerDeviceId: string
    manifestJson: string
    state: string
    createdAt: number
    updatedAt: number
  } | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_snapshot_stream_stage
      WHERE sync_space_id=? AND snapshot_bundle_id=?
      LIMIT 1
    `).get(syncSpaceId, snapshotBundleId) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      syncSpaceId: String(row.sync_space_id),
      snapshotBundleId: String(row.snapshot_bundle_id),
      sourceSnapshotBundleId: String(row.source_snapshot_bundle_id),
      transportPeerDeviceId: String(row.transport_peer_device_id),
      manifestJson: String(row.manifest_json),
      state: String(row.state),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }
  }

  upsertSnapshotStreamShard(value: {
    syncSpaceId: string
    snapshotBundleId: string
    replicationLaneId: string
    contentHash: string
    shardJson: string
    updatedAt: number
  }): void {
    this.database.prepare(`
      INSERT INTO sync_snapshot_stream_shard(
        sync_space_id,snapshot_bundle_id,replication_lane_id,content_hash,shard_json,updated_at
      ) VALUES(?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,snapshot_bundle_id,replication_lane_id) DO UPDATE SET
        content_hash=excluded.content_hash,
        shard_json=excluded.shard_json,
        updated_at=excluded.updated_at
    `).run(
      value.syncSpaceId,
      value.snapshotBundleId,
      value.replicationLaneId,
      value.contentHash,
      value.shardJson,
      value.updatedAt
    )
  }

  findSnapshotStreamShard(syncSpaceId: string, snapshotBundleId: string, lane: string): {
    contentHash: string
    shardJson: string
    updatedAt: number
  } | null {
    const row = this.database.prepare(`
      SELECT content_hash,shard_json,updated_at
      FROM sync_snapshot_stream_shard
      WHERE sync_space_id=? AND snapshot_bundle_id=? AND replication_lane_id=?
      LIMIT 1
    `).get(syncSpaceId, snapshotBundleId, lane) as Record<string, unknown> | undefined
    return row
      ? {
          contentHash: String(row.content_hash),
          shardJson: String(row.shard_json),
          updatedAt: Number(row.updated_at)
        }
      : null
  }

  countSnapshotStreamShards(syncSpaceId: string, snapshotBundleId: string): number {
    const row = this.database.prepare(`
      SELECT COUNT(*) AS count
      FROM sync_snapshot_stream_shard
      WHERE sync_space_id=? AND snapshot_bundle_id=?
    `).get(syncSpaceId, snapshotBundleId) as { count: number | bigint }
    return Number(row.count)
  }

  deleteSnapshotStreamStage(syncSpaceId: string, snapshotBundleId: string): void {
    this.database.prepare(
      'DELETE FROM sync_snapshot_stream_shard WHERE sync_space_id=? AND snapshot_bundle_id=?'
    ).run(syncSpaceId, snapshotBundleId)
    this.database.prepare(
      'DELETE FROM sync_snapshot_stream_stage WHERE sync_space_id=? AND snapshot_bundle_id=?'
    ).run(syncSpaceId, snapshotBundleId)
  }

  deleteExpiredSnapshotStreamStages(cutoff: number): number {
    // 分页清单的续传 journal 随安装/恢复生命周期保留，不沿用旧整 shard 传输的 TTL。
    return this.transaction(() => {
      this.database.prepare(`
        DELETE FROM sync_snapshot_stream_shard
        WHERE EXISTS (
          SELECT 1 FROM sync_snapshot_stream_stage s
          WHERE s.sync_space_id = sync_snapshot_stream_shard.sync_space_id
            AND s.snapshot_bundle_id = sync_snapshot_stream_shard.snapshot_bundle_id
            AND s.updated_at < ?
            AND json_extract(s.manifest_json, '$.formatVersion') IS NOT 3
        )
      `).run(cutoff)
      const result = this.database.prepare(
        "DELETE FROM sync_snapshot_stream_stage WHERE updated_at < ? AND json_extract(manifest_json, '$.formatVersion') IS NOT 3"
      ).run(cutoff)
      return Number(result.changes)
    })
  }

  insertOperationIgnore(value: SyncOperationRecord): boolean {
    const result = this.database.prepare(`
      INSERT OR IGNORE INTO sync_operation_log(
        operation_id,sync_space_id,author_device_id,actor_incarnation_id,replication_lane_id,sequence,
        logical_clock,causal_context_json,dependency_dots_json,entity_type,entity_sync_id,entity_generation,
        operation_type,payload_schema_version,payload_json,schema_version,auth_grant_id,auth_epoch,
        created_wall_clock,payload_hash,signing_digest,author_signature,build_status,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      value.operationId, value.syncSpaceId, value.authorDeviceId, value.actorIncarnationId,
      value.replicationLaneId, value.sequence, value.logicalClock, value.causalContextJson,
      value.dependencyDotsJson, value.entityType, value.entitySyncId, value.entityGeneration,
      value.operationType, value.payloadSchemaVersion, value.payloadJson, value.schemaVersion,
      value.authGrantId, value.authEpoch, value.createdWallClock, value.payloadHash,
      value.signingDigest, value.authorSignature, value.buildStatus, value.createdAt, value.updatedAt
    )
    return Number(result.changes) === 1
  }

  findOperation(operationId: string): SyncOperationRecord | null {
    const row = this.database.prepare('SELECT * FROM sync_operation_log WHERE operation_id=? LIMIT 1')
      .get(operationId) as Record<string, unknown> | undefined
    return row ? toOperation(row) : null
  }

  findOperationByDot(
    actorIncarnationId: string,
    replicationLaneId: SyncReplicationLane,
    sequence: number
  ): SyncOperationRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_operation_log
      WHERE actor_incarnation_id=? AND replication_lane_id=? AND sequence=?
      LIMIT 1
    `).get(actorIncarnationId, replicationLaneId, sequence) as Record<string, unknown> | undefined
    return row ? toOperation(row) : null
  }

  listOperationsByStatus(
    syncSpaceId: string,
    buildStatus: SyncOperationRecord['buildStatus'],
    limit = 100
  ): SyncOperationRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM sync_operation_log
      WHERE sync_space_id=? AND build_status=?
        AND NOT EXISTS (
          SELECT 1 FROM sync_genesis_operation_coverage coverage
          WHERE coverage.operation_id=sync_operation_log.operation_id
        )
      ORDER BY actor_incarnation_id,replication_lane_id,sequence
      LIMIT ?
    `).all(syncSpaceId, buildStatus, limit) as unknown as Array<Record<string, unknown>>
    return rows.map(toOperation)
  }

  listSignedOperations(syncSpaceId: string, limit = 10_000): SyncOperationRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM sync_operation_log
      WHERE sync_space_id=? AND build_status='SIGNED'
      ORDER BY replication_lane_id,actor_incarnation_id,sequence
      LIMIT ?
    `).all(syncSpaceId, limit) as unknown as Array<Record<string, unknown>>
    return rows.map(toOperation)
  }

  /** 断点续装按胶囊中记录的顺序取回原操作，缺失的操作也保留位置交给安装器拒绝。 */
  recoveryOperations(syncSpaceId: string, ids: string[]): Array<SyncOperationRecord | null> {
    const rows = this.database.prepare(`SELECT o.* FROM json_each(?) ids
      LEFT JOIN sync_operation_log o ON o.sync_space_id=? AND o.operation_id=ids.value
      ORDER BY ids.key`).all(JSON.stringify(ids), syncSpaceId)
    return rows.map(row => row.operation_id == null ? null : toOperation(row))
  }

  /** 仅加载同代可见操作：本地日志没有 Inbox，远端日志必须已应用；未决或撤销的操作不能参与合并。 */
  listVisibleEntityOperations(
    input: Pick<SyncOperationRecord, 'syncSpaceId' | 'entityType' | 'entitySyncId' | 'entityGeneration'>
  ): SyncOperationRecord[] {
    const rows = this.database.prepare(`
      SELECT o.* FROM sync_operation_log o
      LEFT JOIN sync_inbox_operation i ON i.operation_id=o.operation_id
      WHERE o.sync_space_id=? AND o.entity_type=? AND o.entity_sync_id=? AND o.entity_generation=?
        AND o.build_status<>'REJECTED' AND (i.operation_id IS NULL OR i.state='APPLIED')
      ORDER BY o.replication_lane_id,o.actor_incarnation_id,o.sequence
    `).all(input.syncSpaceId, input.entityType, input.entitySyncId, input.entityGeneration) as unknown as Array<Record<string, unknown>>
    return rows.map(toOperation)
  }

  /** 固定视图捕获按游标读取历史，避免一次装载全部 operation payload。 */
  *iterateOperationsForSnapshot(syncSpaceId: string): Generator<SyncOperationRecord> {
    const rows = this.database.prepare(`SELECT log.* FROM sync_operation_log log
      LEFT JOIN sync_inbox_operation i ON i.operation_id=log.operation_id
      WHERE log.sync_space_id=? AND log.build_status<>'REJECTED' AND (i.operation_id IS NULL OR i.state='APPLIED')
      ORDER BY log.replication_lane_id,log.actor_incarnation_id,log.sequence`).iterate(syncSpaceId)
    for (const row of rows) yield toOperation(row)
  }

  /** AUTH 对象逐条导出，整个 ledger 不再作为不可拆的大型快照实体。 */
  *iterateAuthForSnapshot(syncSpaceId: string): Generator<SyncAuthProtocolObject> {
    const rows = this.database.prepare(`SELECT auth_object_json FROM sync_auth_ledger WHERE sync_space_id=?
      ORDER BY auth_epoch,json_extract(auth_object_json,'$.authSequence'),auth_object_id`).iterate(syncSpaceId)
    for (const row of rows) yield JSON.parse(String(row.auth_object_json)) as SyncAuthProtocolObject
  }

  /** 同一空间按 actor 隔离所有域；LAN 读取每次请求只取一次名单。 */
  isolatedActors(space: string): ReadonlySet<string> {
    const rows = this.database.prepare('SELECT actor_incarnation_id FROM sync_actor_isolation WHERE sync_space_id=?').all(space)
    return new Set(rows.map(row => String(row.actor_incarnation_id)))
  }

  /** 沿作者和域的签名索引读取连续尾巴。授权只取序号；LAN 仅将来源配置的载荷带回检查。 */
  signedTail(space: string, scope: { lane: string; actor: string; baseline: number; receivedFrom?: string },
    inspection?: TailInspection): number {
    const inbound = scope.receivedFrom === undefined ? [] : [scope.receivedFrom]
    const types = inspection?.types ?? []
    const fields = inspection ? `, log.entity_type, log.operation_type,
      CASE WHEN log.entity_type IN (${types.map(() => '?').join(',')}) THEN log.payload_json END AS config_payload` : ''
    const rows = this.database.prepare(`SELECT log.sequence ${fields} ${SIGNED_LOG} AND log.sequence>?
      ${inbound.length ? INBOUND_AUTHOR : ''} ORDER BY log.sequence`)
      .iterate(...types, space, scope.lane, scope.actor, scope.baseline, ...inbound)
    let last = scope.baseline
    for (const row of rows) {
      if (row.sequence !== last + 1) break
      if (row.config_payload != null) {
        inspection?.check({ entityType: String(row.entity_type), operationType: String(row.operation_type) as SyncOperationRecord['operationType'],
          payloadJson: String(row.config_payload) })
      }
      last++
    }
    return last
  }

  /** 已通过 LAN 策略和 actor 隔离检查后，只解码本页需要的签名日志。 */
  listRelayRange(space: string, range: SyncRange, limit: number): SyncOperationRecord[] {
    const rows = this.database.prepare(`SELECT log.* ${SIGNED_LOG}
      AND log.sequence BETWEEN ? AND ? ORDER BY log.sequence LIMIT ?`)
      .all(space, range.replicationLaneId, range.actorIncarnationId, range.fromSequence, range.toSequence, limit)
    return rows.map(toOperation)
  }

  /** 默认从零计算本地签名知识；只有授权签发方可以传入已验证的连续下限。 */
  getSignedCoverage(syncSpaceId: string, initial?: SyncCoverage): SyncCoverage {
    const result = cloneSyncCoverage(initial ?? {})
    // 签发授权不得延长隔离作者的历史；本机查缺仍须记得已知日志，避免重复拉回冲突。
    const isolated = initial === undefined ? undefined : this.isolatedActors(syncSpaceId)
    // 按覆盖索引枚举域和作者，已证明的历史不再逐条回表检查正文或收件状态。
    const rows = this.database.prepare(`SELECT DISTINCT replication_lane_id,actor_incarnation_id
      FROM sync_operation_log WHERE sync_space_id=? AND build_status='SIGNED'`).iterate(syncSpaceId)
    for (const row of rows) {
      const lane = String(row.replication_lane_id)
      const actor = String(row.actor_incarnation_id)
      if (isolated?.has(actor)) continue
      const baseline = result[lane]?.[actor] ?? 0
      const end = this.signedTail(syncSpaceId, { lane, actor, baseline })
      if (end === baseline) continue
      result[lane] ??= {}
      result[lane]![actor] = end
    }
    return result
  }

  /**
   * 按照远端已确认的覆盖度，查询本地尚未推送的已签名操作（支持大日志分批推进读取）。
   */
  listPushableOperations(syncSpaceId: string, remoteReceived: SyncCoverage, limit = 500, include: (operation: SyncOperationRecord) => boolean = () => true): SyncOperationRecord[] {
    const frontiers = Object.entries(remoteReceived).flatMap(([lane, actors]) => Object.entries(actors).map(([actor, prefix]) => [lane, actor, prefix]))
    const values = frontiers.length ? frontiers.map(() => '(?,?,?)').join(',') : "(NULL,NULL,0)"
    const result: SyncOperationRecord[] = []
    let cursor: [string, string, number] = ['', '', 0]
    while (result.length < limit) {
      const rows = this.database.prepare(`WITH remote(lane,actor,prefix) AS (VALUES ${values})
        SELECT log.* FROM sync_operation_log log LEFT JOIN remote
          ON remote.lane=log.replication_lane_id AND remote.actor=log.actor_incarnation_id
        WHERE log.sync_space_id=? AND log.build_status='SIGNED' AND log.sequence>COALESCE(remote.prefix,0)
          AND (log.replication_lane_id,log.actor_incarnation_id,log.sequence)>(?,?,?)
          AND NOT EXISTS(SELECT 1 FROM sync_inbox_operation i WHERE i.operation_id=log.operation_id AND i.state='REJECTED')
          AND NOT EXISTS(SELECT 1 FROM sync_actor_isolation q WHERE q.sync_space_id=log.sync_space_id AND q.actor_incarnation_id=log.actor_incarnation_id)
        ORDER BY log.replication_lane_id,log.actor_incarnation_id,log.sequence LIMIT ?`)
        .all(...frontiers.flat(), syncSpaceId, ...cursor, limit) as unknown as Array<Record<string, unknown>>
      if (!rows.length) break
      for (const row of rows) {
        const operation = toOperation(row)
        cursor = [operation.replicationLaneId, operation.actorIncarnationId, operation.sequence]
        if (include(operation)) result.push(operation)
        if (result.length === limit) return result
      }
    }
    return result
  }

  markOperationSigned(
    operationId: string,
    expectedSigningDigest: string,
    authorSignature: string,
    updatedAt: number
  ): boolean {
    const result = this.database.prepare(`
      UPDATE sync_operation_log
      SET author_signature=?,build_status='SIGNED',updated_at=?
      WHERE operation_id=?
        AND signing_digest=?
        AND build_status='AWAITING_SIGNATURE'
        AND author_signature IS NULL
    `).run(authorSignature, updatedAt, operationId, expectedSigningDigest)
    return Number(result.changes) === 1
  }

  /**
   * 持久化写入或更新 AUTH 协议对象到本地 sync_auth_ledger 表。
   */
  upsertAuthObject(object: SyncAuthProtocolObject, now = Date.now()): void {
    this.database.prepare(`
      INSERT INTO sync_auth_ledger (
        auth_object_id, sync_space_id, auth_epoch, auth_object_json, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(auth_object_id) DO UPDATE SET
        auth_object_json=excluded.auth_object_json,
        updated_at=excluded.updated_at
    `).run(object.authObjectId, object.syncSpaceId, object.authEpoch, JSON.stringify(object), now)
  }

  /**
   * 读取指定 Sync Space 下所有已持久化的 AUTH 协议对象，严格按 epoch 和 objectId 升序排列。
   */
  listAuthObjects(syncSpaceId: string): SyncAuthProtocolObject[] {
    const rows = this.database.prepare(`
      SELECT auth_object_json FROM sync_auth_ledger
      WHERE sync_space_id = ?
      ORDER BY auth_epoch ASC, auth_object_id ASC
    `).all(syncSpaceId) as unknown as Array<{ auth_object_json: string }>
    return rows.map((r) => JSON.parse(r.auth_object_json) as SyncAuthProtocolObject)
      .sort((a, b) => a.authEpoch - b.authEpoch || (a.authSequence ?? 0) - (b.authSequence ?? 0))
  }

  /**
   * 计算并返回指定设备在目标 Sync Space 下当前生效的活跃 AUTH Grant。
   *
   * @param syncSpaceId 同步空间 ID
   * @param deviceId 设备 ID
   * @return 若当前设备拥有合法活跃授权，返回 ActiveAuthGrant；若未授权或已被撤销，返回 null
   */
  findActiveGrant(syncSpaceId: string, deviceId: string): ActiveAuthGrant | null {
    const objects = this.listAuthObjects(syncSpaceId)
    return computeActiveGrant(objects, deviceId)
  }
}

function toBinding(row: Record<string, unknown>): SyncLocalSpaceBindingRecord {
  return {
    localAccountId: Number(row.local_account_id),
    syncSpaceId: String(row.sync_space_id),
    lifecycleState: String(row.lifecycle_state) as SyncSpaceLifecycleState,
    genesisSessionId: row.genesis_session_id == null ? null : String(row.genesis_session_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

function toActor(row: Record<string, unknown>): SyncActorRecord {
  return {
    actorIncarnationId: String(row.actor_incarnation_id),
    syncSpaceId: String(row.sync_space_id),
    deviceId: String(row.device_id),
    status: String(row.status) as SyncActorStatus,
    createdAt: Number(row.created_at),
    retiredAt: row.retired_at == null ? null : Number(row.retired_at)
  }
}

function toWriterState(row: Record<string, unknown>): SyncLaneWriterStateRecord {
  return {
    syncSpaceId: String(row.sync_space_id),
    actorIncarnationId: String(row.actor_incarnation_id),
    replicationLaneId: String(row.replication_lane_id) as SyncReplicationLane,
    lastSequence: Number(row.last_sequence),
    updatedAt: Number(row.updated_at)
  }
}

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

function toGenesisSession(row: Record<string, unknown>): SyncGenesisSessionRecord {
  return {
    genesisSessionId: String(row.genesis_session_id),
    syncSpaceId: String(row.sync_space_id),
    genesisBaselineId: String(row.genesis_baseline_id),
    crossDbCutId: String(row.cross_db_cut_id),
    stage: String(row.stage) as SyncGenesisSessionRecord['stage'],
    capturedAt: row.captured_at == null ? null : Number(row.captured_at),
    laneFrontiersJson: String(row.lane_frontiers_json),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

function toSnapshotBundle(row: Record<string, unknown>): SyncSnapshotBundleRecord {
  return {
    snapshotBundleId: String(row.snapshot_bundle_id),
    syncSpaceId: String(row.sync_space_id),
    genesisSessionId: String(row.genesis_session_id),
    genesisBaselineId: String(row.genesis_baseline_id),
    snapshotClass: String(row.snapshot_class) as SyncSnapshotBundleRecord['snapshotClass'],
    authStabilityCheckpointId: row.auth_stability_checkpoint_id == null ? null : String(row.auth_stability_checkpoint_id),
    rootHash: String(row.root_hash),
    policyHash: String(row.policy_hash),
    capturedAt: Number(row.captured_at),
    createdAt: Number(row.created_at)
  }
}

function toSnapshotShard(row: Record<string, unknown>): SyncSnapshotShardRecord {
  return {
    snapshotBundleId: String(row.snapshot_bundle_id),
    syncSpaceId: String(row.sync_space_id),
    replicationLaneId: String(row.replication_lane_id) as SyncReplicationLane,
    frontierJson: String(row.frontier_json),
    entityStateJson: String(row.entity_state_json),
    fieldVersionStateJson: String(row.field_version_state_json),
    causalMetadataJson: String(row.causal_metadata_json),
    genesisCoverageJson: String(row.genesis_coverage_json),
    deletionGenerationSummaryJson: String(row.deletion_generation_summary_json),
    blobManifestIndexJson: String(row.blob_manifest_index_json ?? '[]'),
    blobReferenceIndexJson: String(row.blob_reference_index_json ?? '[]'),
    contentHash: String(row.content_hash),
    createdAt: Number(row.created_at)
  }
}

function toOperation(row: Record<string, unknown>): SyncOperationRecord {
  return {
    operationId: String(row.operation_id),
    syncSpaceId: String(row.sync_space_id),
    authorDeviceId: String(row.author_device_id),
    actorIncarnationId: String(row.actor_incarnation_id),
    replicationLaneId: String(row.replication_lane_id) as SyncReplicationLane,
    sequence: Number(row.sequence),
    logicalClock: Number(row.logical_clock),
    causalContextJson: String(row.causal_context_json),
    dependencyDotsJson: String(row.dependency_dots_json),
    entityType: String(row.entity_type),
    entitySyncId: String(row.entity_sync_id),
    entityGeneration: Number(row.entity_generation),
    operationType: String(row.operation_type) as SyncOperationRecord['operationType'],
    payloadSchemaVersion: Number(row.payload_schema_version),
    payloadJson: String(row.payload_json),
    schemaVersion: Number(row.schema_version),
    authGrantId: row.auth_grant_id == null ? null : String(row.auth_grant_id),
    authEpoch: row.auth_epoch == null ? null : Number(row.auth_epoch),
    createdWallClock: Number(row.created_wall_clock),
    payloadHash: String(row.payload_hash),
    signingDigest: String(row.signing_digest),
    authorSignature: row.author_signature == null ? null : String(row.author_signature),
    buildStatus: String(row.build_status) as SyncOperationRecord['buildStatus'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

/**
 * 依据 R10-R13 AUTH 规范，从全量有序的 AUTH 协议对象历史中推导指定设备的生效 Grant。
 *
 * 核心规则：
 * 1. SPACE_ROOT: 设定初始 Owner 及其 Grant；
 * 2. MEMBER_GRANT: 授权新 Member 及其 Grant；
 * 3. OWNER_TRANSFER / OWNER_RECOVERY: 变更 Owner 及其生效 Grant；
 * 4. MEMBER_REVOKE: 撤销指定 Member 授权；
 * 5. 若目标设备当前被撤销或未被授权，返回 null。
 */
export function computeActiveGrant(objects: SyncAuthProtocolObject[], deviceId: string): ActiveAuthGrant | null {
  if (objects.length === 0) return null

  const sorted = [...objects].sort((a, b) => a.authEpoch - b.authEpoch || (a.authSequence ?? 0) - (b.authSequence ?? 0))

  let currentOwner = ''
  let currentOwnerGrantId = ''
  let currentEpoch = 0
  const activeGrants = new Map<string, { authGrantId: string; authEpoch: number }>()
  const revoked = new Set<string>()

  for (const obj of sorted) {
    currentEpoch = Math.max(currentEpoch, obj.authEpoch)

    switch (obj.objectType) {
      case 'SPACE_ROOT':
        currentOwner = obj.ownerDeviceId
        currentOwnerGrantId = obj.authObjectId
        activeGrants.set(obj.ownerDeviceId, { authGrantId: obj.authObjectId, authEpoch: obj.authEpoch })
        revoked.delete(obj.ownerDeviceId)
        break
      case 'OWNER_TRANSFER':
      case 'OWNER_RECOVERY':
        if (obj.targetDeviceId) {
          currentOwner = obj.targetDeviceId
          currentOwnerGrantId = obj.authObjectId
          activeGrants.set(obj.targetDeviceId, { authGrantId: obj.authObjectId, authEpoch: obj.authEpoch })
          revoked.delete(obj.targetDeviceId)
        }
        break
      case 'MEMBER_GRANT':
        if (obj.targetDeviceId) {
          activeGrants.set(obj.targetDeviceId, { authGrantId: obj.authObjectId, authEpoch: obj.authEpoch })
          revoked.delete(obj.targetDeviceId)
        }
        break
      case 'MEMBER_REVOKE':
        if (obj.targetDeviceId) {
          revoked.add(obj.targetDeviceId)
          activeGrants.delete(obj.targetDeviceId)
        }
        break
      case 'AUTH_STABILITY_CHECKPOINT':
        break
    }
  }

  if (revoked.has(deviceId)) {
    return null
  }

  if (deviceId === currentOwner && currentOwnerGrantId) {
    return {
      authGrantId: currentOwnerGrantId,
      authEpoch: currentEpoch,
      isOwner: true
    }
  }

  const memberGrant = activeGrants.get(deviceId)
  if (memberGrant) {
    return {
      authGrantId: memberGrant.authGrantId,
      authEpoch: currentEpoch,
      isOwner: false
    }
  }

  return null
}
