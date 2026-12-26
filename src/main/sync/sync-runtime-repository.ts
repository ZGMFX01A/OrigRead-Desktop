import { forgetAccountParents } from './sync-evicted-article-parent'
import { compareAuth, computeActiveGrant, type ActiveAuthGrant } from './sync-active-grant'
import { SyncSnapshotCatalog } from './sync-snapshot-catalog'
import { SyncWriterJournal } from './sync-writer-journal'
import { frozenSnapshotDatabase } from './sync-frozen-database-context'
import type { DatabaseSync } from 'node:sqlite'
import type {
  SyncActorStatus,
  SyncOperationRecord,
  SyncReplicationLane,
  SyncSpaceLifecycleState
} from '../../shared/sync-runtime'
import { cloneSyncCoverage, type SyncAuthProtocolObject, type SyncCoverage, type SyncRange } from '../../shared/sync-protocol'

/** 构建后按状态读取的本地签名任务批量。 */
const SIGNING_BATCH = 100
/** 本地签名历史查询的默认返回上限。 */
const SIGNED_HISTORY_LIMIT = 10_000
/** 推送端按合格操作计数的默认页大小。 */
const PUSH_BATCH = 500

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

export interface SyncAppliedFrontierRecord {
  syncSpaceId: string
  replicationLaneId: SyncReplicationLane
  actorIncarnationId: string
  appliedPrefix: number
  updatedAt: number
}

/** 负责账号绑定、设备身份、操作日志和同库事务；快照与写者按当前事务视图直接操作各自的数据。 */
export class SyncRuntimeRepository {
  /** 冻结转换只读取当前 cut 的副本，正常业务使用注入的数据库。 */
  private readonly liveDatabase: DatabaseSync
  private get database(): DatabaseSync { return frozenSnapshotDatabase(this.liveDatabase) }

  /** 验证已登记的 Actor 和作者绑定，不能仅凭设备的当前授权推断。 */
  actorBelongsTo(syncSpaceId: string, actorIncarnationId: string, authorDeviceId: string): boolean {
    return Boolean(this.database.prepare(`SELECT 1 FROM sync_actor_author
      WHERE sync_space_id=? AND actor_incarnation_id=? AND author_device_id=?`)
      .get(syncSpaceId, actorIncarnationId, authorDeviceId))
  }
  private savepointCounter = 0

  readonly snapshots: SyncSnapshotCatalog
  readonly outbox: SyncWriterJournal

  constructor(database: DatabaseSync) {
    this.liveDatabase = database
    const connection = () => this.database
    this.snapshots = new SyncSnapshotCatalog(connection, work => this.transaction(work))
    this.outbox = new SyncWriterJournal(connection)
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

  /** 账号切换时只恢复该账号的同步绑定与安装阶段。 */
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

  /** 接收端从空间反查本机绑定，避免跨账号写入。 */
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

  /** 仅查本机已不存在对应账号的绑定，供显式回收。 */
  listOrphanBindings(): SyncLocalSpaceBindingRecord[] {
    const rows = this.database.prepare(`
      SELECT b.* FROM sync_local_space_binding b
      LEFT JOIN accounts a ON a.id=b.local_account_id
      WHERE a.id IS NULL
      ORDER BY b.local_account_id
    `).all() as unknown as Array<Record<string, unknown>>
    return rows.map(toBinding)
  }

  /** 按账号更新空间和生成会话，保留原始创建时间。 */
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

  /** 清除该账号入组时的临时引导状态。 */
  clearSpaceJoinBootstrap(localAccountId: number): void {
    this.database.prepare('DELETE FROM sync_space_join_bootstrap WHERE local_account_id=?')
      .run(localAccountId)
  }

  /** 读取设备和回滚见证的持久身份。 */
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

  /** 将设备与其见证一同切换，避免混用不同世代。 */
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

  /** 只选择仍可写入的 Actor，已退休的序列不能重新分配。 */
  findActiveActor(syncSpaceId: string): SyncActorRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_actor_incarnation
      WHERE sync_space_id=? AND status='ACTIVE'
      ORDER BY created_at DESC,actor_incarnation_id DESC LIMIT 1
    `).get(syncSpaceId) as Record<string, unknown> | undefined
    return row ? toActor(row) : null
  }

  /** 读取空间内全部 Actor，包括历史写者。 */
  listActors(syncSpaceId: string): SyncActorRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM sync_actor_incarnation
      WHERE sync_space_id=?
      ORDER BY created_at ASC,actor_incarnation_id ASC
    `).all(syncSpaceId) as unknown as Array<Record<string, unknown>>
    return rows.map(toActor)
  }

  /** 按写者身份核对所属设备和状态。 */
  findActor(actorIncarnationId: string): SyncActorRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_actor_incarnation WHERE actor_incarnation_id=? LIMIT 1
    `).get(actorIncarnationId) as Record<string, unknown> | undefined
    return row ? toActor(row) : null
  }

  /** 新写者只能插入，不能覆盖旧序列。 */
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

  /** 只退休活跃写者，重复调用保留最初退休时间。 */
  retireActor(actorIncarnationId: string, retiredAt: number): void {
    this.database.prepare(`
      UPDATE sync_actor_incarnation SET status='RETIRED',retired_at=?
      WHERE actor_incarnation_id=? AND status='ACTIVE'
    `).run(retiredAt, actorIncarnationId)
  }

  /** 返回已应用的连续前缀，不把仅已收到的操作计入因果上下文。 */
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

  /** 由上层在同一事务内区分幂等重放与真实 Dot 冲突。 */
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

  /** 按操作 ID 读取完整签名原件。 */
  findOperation(operationId: string): SyncOperationRecord | null {
    const row = this.database.prepare('SELECT * FROM sync_operation_log WHERE operation_id=? LIMIT 1')
      .get(operationId) as Record<string, unknown> | undefined
    return row ? toOperation(row) : null
  }

  /** 按 Dot 核对已持久化的原件，防止同一序号被替换。 */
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

  /** 按写者顺序取签名任务；已纳入 Genesis 切点的不再单独处理。 */
  listOperationsByStatus(
    syncSpaceId: string,
    buildStatus: SyncOperationRecord['buildStatus'],
    limit = SIGNING_BATCH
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

  /** 按域及写者顺序读取签名日志，用于本地历史核对。 */
  listSignedOperations(syncSpaceId: string, limit = SIGNED_HISTORY_LIMIT): SyncOperationRecord[] {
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

  /** 远端前缀表只绑定一次，按域、写者、序号流式读到足量合格操作。恢复旧包时也不再一次载入全部原始行。 */
  listPushableOperations(syncSpaceId: string, remoteReceived: SyncCoverage,
    options: { limit?: number; include?: (operation: SyncOperationRecord) => boolean } = {}): SyncOperationRecord[] {
    const { limit = PUSH_BATCH, include } = options
    if (limit <= 0) return []
    const rows = this.database.prepare(`WITH remote(lane,actor,prefix) AS MATERIALIZED (
        SELECT lanes.key, actors.key, actors.value FROM json_each(?) lanes, json_each(lanes.value) actors
      )
        SELECT log.* FROM sync_operation_log log LEFT JOIN remote
          ON remote.lane=log.replication_lane_id AND remote.actor=log.actor_incarnation_id
        WHERE log.sync_space_id=? AND log.build_status='SIGNED' AND log.sequence>COALESCE(remote.prefix,0)
          AND NOT EXISTS(SELECT 1 FROM sync_inbox_operation i WHERE i.operation_id=log.operation_id AND i.state='REJECTED')
          AND NOT EXISTS(SELECT 1 FROM sync_actor_isolation q WHERE q.sync_space_id=log.sync_space_id AND q.actor_incarnation_id=log.actor_incarnation_id)
        ORDER BY log.replication_lane_id,log.actor_incarnation_id,log.sequence`)
      .iterate(JSON.stringify(remoteReceived), syncSpaceId)
    const result: SyncOperationRecord[] = []
    for (const row of rows) {
      const operation = toOperation(row)
      if (include && !include(operation)) continue
      result.push(operation)
      if (result.length === limit) break
    }
    return result
  }

  /** 只允许同一摘要的待签记录转为已签，防止覆盖并发签名。 */
  markOperationSigned(
    target: Pick<SyncOperationRecord, 'operationId' | 'signingDigest'>,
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
    `).run(authorSignature, updatedAt, target.operationId, target.signingDigest)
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
   * 读取指定 Sync Space 下所有已持久化的 AUTH 协议对象，按任期、授权序号排列，同序时保留对象 ID 顺序。
   */
  listAuthObjects(syncSpaceId: string): SyncAuthProtocolObject[] {
    const rows = this.database.prepare(`
      SELECT auth_object_json FROM sync_auth_ledger
      WHERE sync_space_id = ?
      ORDER BY auth_epoch ASC, auth_object_id ASC
    `).all(syncSpaceId) as unknown as Array<{ auth_object_json: string }>
    return rows.map((r) => JSON.parse(r.auth_object_json) as SyncAuthProtocolObject)
      .sort(compareAuth)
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

/** 恢复账号绑定及可空的生成会话。 */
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

/** 保留退休时间为空的活跃写者。 */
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

/** 保留日志原始载荷与签名，未签与已签记录共用映射。 */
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
