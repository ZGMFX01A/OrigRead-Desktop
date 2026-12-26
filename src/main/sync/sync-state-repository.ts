import { SyncFieldRegisterStore } from './sync-field-register-store'
export type { SyncFieldVersionRecord } from './sync-field-register-store'
import { frozenSnapshotDatabase } from './sync-frozen-database-context'
import { acceptedPrefix, contiguousPrefix } from './sync-coverage-progress'
import { markInboxAppliedBatch, type AppliedInboxScope } from './sync-inbox-applied-batch'
import type { DatabaseSync } from 'node:sqlite'
import type {
  SyncCoverage,
  SyncCoverageVector,
  SyncCursor,
  SyncOperationEnvelope,
  SyncReplicationPolicy,
  SyncPolicyByLane
} from '../../shared/sync-protocol'
import { emptySyncCoverageVector } from '../../shared/sync-protocol'
import { canonicalJson } from './sync-operation-canonicalizer'
import type { SyncOperationRecord, SyncReplicationLane } from '../../shared/sync-runtime'

export type SyncInboxState = 'PENDING' | 'APPLIED' | 'REJECTED'

export interface SyncCoverageUpdate {
  receivedPrefix?: number
  appliedPrefix?: number
  retainedPrefix?: number
  snapshotPrefix?: number
  stableGcPrefix?: number
}

export interface SyncInboxRecord {
  operationId: string
  syncSpaceId: string
  actorIncarnationId: string
  replicationLaneId: string
  sequence: number
  state: SyncInboxState
  operationJson: string
  rejectionReason: string | null
  rejectionDigest: string | null
  receivedAt: number
  appliedAt: number | null
  lastError: string | null
  authorizationState: 'PROVISIONAL_AUTHORIZED' | 'STABLE_AUTHORIZED' | 'REVOKED'
  stabilizedByAuthObjectId: string | null
}

export type RevocationCut = { coverage: SyncCoverage } & ({ deviceId: string } | { newEpoch: number })

export type AppliedEffect = Pick<SyncOperationRecord,
  'operationId' | 'actorIncarnationId' | 'replicationLaneId' | 'sequence' | 'operationType' | 'authorDeviceId' | 'authEpoch'>

export interface SyncPeerIdentityRecord {
  syncSpaceId: string
  deviceId: string
  publicKeySpkiBase64: string
  status: 'ACTIVE' | 'REVOKED'
  authEpoch: number
  updatedAt: number
}

export interface SyncTrustedDeviceRecord {
  id: string
  syncSpaceId: string
  deviceId: string
  staticPublicKey: string
  fingerprint: string
  displayName: string
  platform: string
  trustState: 'TRUSTED' | 'REVOKED' | 'PROVISIONAL'
  pairedAt: number
  lastSeenAt: number
  authEpoch: number
}

export interface SyncEndpointConfigRecord {
  endpointId: string
  syncSpaceId: string
  kind: 'LAN' | 'SERVER' | 'MANUAL'
  url: string
  displayName: string
  enabled: boolean
  localBindAddress?: string | null
  createdAt: number
  updatedAt: number
  lastError: string | null
}

/** 待办按既有稳定顺序分页，不改变一轮同步中的处理总量。 */
const DEFAULT_INBOX_PAGE = 100
/** 沿用现有本机拒绝详情存储长度，不裁剪操作或协议证据。 */
const REJECTION_REASON_LENGTH = 1_000

/** 本机收件、连续前缀、信任目录与端点游标。字段版本按同一连接上下文独立维护。 */
export class SyncStateRepository {
  /** 冻结转换只读取当前 cut 的副本，正常业务使用注入的数据库。 */
  private readonly liveDatabase: DatabaseSync
  readonly fields: SyncFieldRegisterStore
  private readonly inboxStateStatements = new WeakMap<DatabaseSync, ReturnType<DatabaseSync['prepare']>>()
  private get database(): DatabaseSync { return frozenSnapshotDatabase(this.liveDatabase) }

  constructor(database: DatabaseSync) {
    this.liveDatabase = database
    this.fields = new SyncFieldRegisterStore(() => this.database)
  }

  insertInbox(operation: SyncOperationRecord, operationJson: string, receivedAt = Date.now()): 'INSERTED' | 'DUPLICATE' | 'DOT_COLLISION' {
    const existingById = this.database.prepare(
      'SELECT operation_id,actor_incarnation_id,replication_lane_id,sequence,operation_json FROM sync_inbox_operation WHERE operation_id=?'
    ).get(operation.operationId) as Record<string, unknown> | undefined
    if (existingById) {
      return String(existingById.operation_json) === operationJson ? 'DUPLICATE' : 'DOT_COLLISION'
    }
    const existingByDot = this.database.prepare(
      'SELECT operation_id,operation_json FROM sync_inbox_operation WHERE actor_incarnation_id=? AND replication_lane_id=? AND sequence=?'
    ).get(operation.actorIncarnationId, operation.replicationLaneId, operation.sequence) as Record<string, unknown> | undefined
    if (existingByDot) return String(existingByDot.operation_json) === operationJson ? 'DUPLICATE' : 'DOT_COLLISION'
    this.database.prepare(`
      INSERT INTO sync_inbox_operation(
        operation_id,sync_space_id,actor_incarnation_id,replication_lane_id,sequence,state,
        operation_json,rejection_reason,rejection_digest,received_at,applied_at,last_error,
        authorization_state,stabilized_by_auth_object_id
      ) VALUES(?,?,?,?,?,'PENDING',?,?,NULL,?,NULL,NULL,'PROVISIONAL_AUTHORIZED',NULL)
    `).run(
      operation.operationId,
      operation.syncSpaceId,
      operation.actorIncarnationId,
      operation.replicationLaneId,
      operation.sequence,
      operationJson,
      null,
      receivedAt
    )
    this.advanceReceivedCoverage(writerScope(operation), receivedAt)
    return 'INSERTED'
  }

  findInbox(operationId: string): SyncInboxRecord | null {
    const row = this.database.prepare('SELECT * FROM sync_inbox_operation WHERE operation_id=? LIMIT 1')
      .get(operationId) as Record<string, unknown> | undefined
    return row ? toInbox(row) : null
  }

  /** 状态过滤只读取轻列；语句按实际活库或固定 cut 连接分别复用，不解码完整 Inbox。 */
  findInboxState(operationId: string): SyncInboxState | null {
    const database = this.database
    let statement = this.inboxStateStatements.get(database)
    if (!statement) {
      statement = database.prepare('SELECT state FROM sync_inbox_operation WHERE operation_id=? LIMIT 1')
      this.inboxStateStatements.set(database, statement)
    }
    const row = statement.get(operationId)
    return row ? String(row.state) as SyncInboxState : null
  }

  /** 越过本次已延期的操作继续按 Dot 分页，暂停域不参与本批读取。 */
  listPendingInbox(syncSpaceId: string, options: {
    readonly limit?: number; readonly pausedLanes?: readonly string[]; readonly after?: SyncInboxRecord
  } = {}): SyncInboxRecord[] {
    const { limit = DEFAULT_INBOX_PAGE, pausedLanes = [], after } = options
    const rows = this.database.prepare(`
      SELECT * FROM sync_inbox_operation
      WHERE sync_space_id=? AND state='PENDING'
        AND (replication_lane_id,actor_incarnation_id,sequence)>(?,?,?)
        ${pausedLanes.length ? `AND replication_lane_id NOT IN (${pausedLanes.map(() => '?').join(',')})` : ''}
      ORDER BY replication_lane_id,actor_incarnation_id,sequence
      LIMIT ?
    `).all(syncSpaceId, after?.replicationLaneId ?? '', after?.actorIncarnationId ?? '', after?.sequence ?? 0,
      ...pausedLanes, limit) as unknown as Array<Record<string, unknown>>
    return rows.map(toInbox)
  }

  markApplied(operationId: string, completedAt = Date.now()): void {
    const inbox = this.findInbox(operationId)
    if (!inbox) throw new Error(`Inbox operation ${operationId} is missing`)
    this.database.prepare(`
      UPDATE sync_inbox_operation
      SET state='APPLIED',applied_at=?,last_error=NULL
      WHERE operation_id=? AND state='PENDING'
    `).run(completedAt, operationId)
    this.advanceAppliedCoverage(writerScope(inbox), completedAt)
  }

  /** 同库批次完成后按作者/域推进一次真实连续前缀，不按来源条数推算 Applied。 */
  markAppliedBatch(input: { readonly operationIds: readonly string[]; readonly completedAt: number }): void {
    for (const scope of markInboxAppliedBatch(this.database, input)) {
      this.advanceAppliedCoverage(scope, input.completedAt)
    }
  }

  /** 终态拒绝写入完成事实，但不能将其视作已经应用的增量。 */
  markRejected(operationId: string, evidence: { readonly reason: string; readonly digest: string | null }, receivedAt = Date.now()): void {
    const { reason, digest: rejectionDigest } = evidence
    const inbox = this.findInbox(operationId)
    if (!inbox) throw new Error(`Inbox operation ${operationId} is missing`)
    this.database.prepare(`
      UPDATE sync_inbox_operation
      SET state='REJECTED',rejection_reason=?,rejection_digest=?,applied_at=?,last_error=NULL
      WHERE operation_id=? AND state='PENDING'
    `).run(reason.slice(0, REJECTION_REASON_LENGTH), rejectionDigest, receivedAt, operationId)
    this.advanceAppliedCoverage(writerScope(inbox), receivedAt)
  }

  markRevoked(operationId: string, now = Date.now()): void {
    const result = this.database.prepare(`UPDATE sync_inbox_operation
      SET state='REJECTED',rejection_reason='AUTH_REVOKED',rejection_digest=?,applied_at=NULL,last_error=NULL,
          authorization_state='REVOKED',stabilized_by_auth_object_id=NULL
      WHERE operation_id=? AND state='APPLIED'`)
      .run(`rejected:${operationId}:revoked`, operationId)
    if (Number(result.changes) !== 1) throw new Error(`Applied operation ${operationId} changed during rollback at ${now}`)
  }

  markApplyFailure(operationId: string, message: string): void {
    this.database.prepare('UPDATE sync_inbox_operation SET last_error=? WHERE operation_id=? AND state=\'PENDING\'')
      .run(message.slice(0, 2_000), operationId)
  }

  getCoverage(syncSpaceId: string): SyncCoverageVector {
    const rows = this.database.prepare('SELECT * FROM sync_coverage WHERE sync_space_id=?')
      .all(syncSpaceId) as unknown as Array<Record<string, unknown>>
    const result = emptySyncCoverageVector()
    for (const row of rows) {
      const lane = String(row.replication_lane_id)
      const actor = String(row.actor_incarnation_id)
      const values = [
        ['received', Number(row.received_prefix)],
        ['applied', Number(row.applied_prefix)],
        ['retained', Number(row.retained_prefix)],
        ['snapshot', Number(row.snapshot_prefix)],
        ['stableGc', Number(row.stable_gc_prefix)]
      ] as const
      for (const [kind, prefix] of values) {
        if (prefix <= 0) continue
        result[kind][lane] ??= {}
        result[kind][lane]![actor] = prefix
      }
    }
    return result
  }

  getCoverageByKind(syncSpaceId: string, kind: keyof SyncCoverageVector): SyncCoverage {
    return this.getCoverage(syncSpaceId)[kind]
  }

  /** 接收进度只增不减，恢复声明的业务和保留前缀必须尊重本机的终态拒绝。 */
  upsertCoverage(scope: AppliedInboxScope, update: SyncCoverageUpdate, now = Date.now()): void {
    const { space: syncSpaceId, lane, actor } = scope
    const previous = this.database.prepare(`
      SELECT received_prefix,applied_prefix,retained_prefix,snapshot_prefix,stable_gc_prefix
      FROM sync_coverage WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?
    `).get(syncSpaceId, lane, actor) as Record<string, unknown> | undefined
    const stableGcPrefix = Math.max(Number(previous?.stable_gc_prefix ?? 0), update.stableGcPrefix ?? 0)
    // 安装 journal 可能在撤销前截取。恢复旧进度时不能重新认领已拒绝的应用或可转发日志。
    const restored = restoredPrefixes(this.database, scope, { stableGcPrefix, update })
    const value = {
      receivedPrefix: Math.max(Number(previous?.received_prefix ?? 0), update.receivedPrefix ?? 0),
      appliedPrefix: Math.max(Number(previous?.applied_prefix ?? 0), restored.applied),
      retainedPrefix: Math.max(Number(previous?.retained_prefix ?? 0), restored.retained),
      snapshotPrefix: Math.max(Number(previous?.snapshot_prefix ?? 0), update.snapshotPrefix ?? 0),
      stableGcPrefix
    }
    this.database.prepare(`
      INSERT INTO sync_coverage(
        sync_space_id,replication_lane_id,actor_incarnation_id,received_prefix,applied_prefix,
        retained_prefix,snapshot_prefix,stable_gc_prefix,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,replication_lane_id,actor_incarnation_id) DO UPDATE SET
        received_prefix=excluded.received_prefix,
        applied_prefix=excluded.applied_prefix,
        retained_prefix=excluded.retained_prefix,
        snapshot_prefix=excluded.snapshot_prefix,
        stable_gc_prefix=excluded.stable_gc_prefix,
        updated_at=excluded.updated_at
    `).run(syncSpaceId, lane, actor, value.receivedPrefix, value.appliedPrefix, value.retainedPrefix, value.snapshotPrefix, value.stableGcPrefix, now)
  }

  /**
   * 将本地覆盖度对齐至 Snapshot 边界（用于 Snapshot 安装与 GC baseline 恢复）。
   * 遵循 R10/R12 规范：快照记录原始边界，Applied 不越过拒绝，Retained 不能凭快照虚增。
   */
  rebaseSnapshotCoverage(syncSpaceId: string, snapshotCoverage: SyncCoverage, now = Date.now()): void {
    for (const [lane, actors] of Object.entries(snapshotCoverage)) {
      for (const [actor, prefix] of Object.entries(actors)) {
        const previous = this.database.prepare(`
          SELECT received_prefix,applied_prefix,retained_prefix,snapshot_prefix,stable_gc_prefix
          FROM sync_coverage WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?
        `).get(syncSpaceId, lane, actor) as Record<string, unknown> | undefined

        const prevRetained = Number(previous?.retained_prefix ?? 0)
        const prevReceived = Number(previous?.received_prefix ?? 0)
        const prevGc = Number(previous?.stable_gc_prefix ?? 0)

        const value = {
          receivedPrefix: Math.max(prevReceived, prefix),
          appliedPrefix: acceptedPrefix(this.database, { space: syncSpaceId, lane, actor }, { after: prevGc, through: prefix }),
          retainedPrefix: prevRetained,
          snapshotPrefix: prefix,
          stableGcPrefix: prevGc
        }

        this.database.prepare(`
          INSERT INTO sync_coverage(
            sync_space_id,replication_lane_id,actor_incarnation_id,received_prefix,applied_prefix,
            retained_prefix,snapshot_prefix,stable_gc_prefix,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(sync_space_id,replication_lane_id,actor_incarnation_id) DO UPDATE SET
            received_prefix=excluded.received_prefix,
            applied_prefix=excluded.applied_prefix,
            retained_prefix=excluded.retained_prefix,
            snapshot_prefix=excluded.snapshot_prefix,
            stable_gc_prefix=excluded.stable_gc_prefix,
            updated_at=excluded.updated_at
        `).run(syncSpaceId, lane, actor, value.receivedPrefix, value.appliedPrefix, value.retainedPrefix, value.snapshotPrefix, value.stableGcPrefix, now)
      }
    }
  }

  registerPeer(value: SyncPeerIdentityRecord): void {
    this.database.prepare(`
      INSERT INTO sync_peer_identity(sync_space_id,device_id,public_key_spki_base64,status,auth_epoch,updated_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,device_id) DO UPDATE SET
        public_key_spki_base64=excluded.public_key_spki_base64,
        status=excluded.status,auth_epoch=excluded.auth_epoch,updated_at=excluded.updated_at
    `).run(value.syncSpaceId, value.deviceId, value.publicKeySpkiBase64, value.status, value.authEpoch, value.updatedAt)
  }

  findPeer(syncSpaceId: string, deviceId: string): SyncPeerIdentityRecord | null {
    const row = this.database.prepare('SELECT * FROM sync_peer_identity WHERE sync_space_id=? AND device_id=? LIMIT 1')
      .get(syncSpaceId, deviceId) as Record<string, unknown> | undefined
    return row ? {
      syncSpaceId: String(row.sync_space_id), deviceId: String(row.device_id),
      publicKeySpkiBase64: String(row.public_key_spki_base64),
      status: String(row.status) as SyncPeerIdentityRecord['status'], authEpoch: Number(row.auth_epoch),
      updatedAt: Number(row.updated_at)
    } : null
  }

  upsertTrustedDevice(record: SyncTrustedDeviceRecord): void {
    this.database.prepare(`
      INSERT INTO sync_trusted_device(id,sync_space_id,device_id,static_public_key,fingerprint,display_name,platform,trust_state,paired_at,last_seen_at,auth_epoch)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,device_id) DO UPDATE SET
        static_public_key=excluded.static_public_key,
        fingerprint=excluded.fingerprint,
        display_name=excluded.display_name,
        platform=excluded.platform,
        trust_state=excluded.trust_state,
        paired_at=excluded.paired_at,
        last_seen_at=excluded.last_seen_at,
        auth_epoch=excluded.auth_epoch
    `).run(
      record.id, record.syncSpaceId, record.deviceId, record.staticPublicKey, record.fingerprint,
      record.displayName, record.platform, record.trustState, record.pairedAt, record.lastSeenAt, record.authEpoch
    )
  }

  listTrustedDevices(syncSpaceId: string): SyncTrustedDeviceRecord[] {
    const rows = this.database.prepare('SELECT * FROM sync_trusted_device WHERE sync_space_id=? ORDER BY last_seen_at DESC')
      .all(syncSpaceId) as unknown as Array<Record<string, unknown>>
    return rows.map((row) => ({
      id: String(row.id),
      syncSpaceId: String(row.sync_space_id),
      deviceId: String(row.device_id),
      staticPublicKey: String(row.static_public_key),
      fingerprint: String(row.fingerprint),
      displayName: String(row.display_name),
      platform: String(row.platform),
      trustState: String(row.trust_state) as SyncTrustedDeviceRecord['trustState'],
      pairedAt: Number(row.paired_at),
      lastSeenAt: Number(row.last_seen_at),
      authEpoch: Number(row.auth_epoch)
    }))
  }

  findTrustedDevice(syncSpaceId: string, deviceId: string): SyncTrustedDeviceRecord | null {
    const row = this.database.prepare('SELECT * FROM sync_trusted_device WHERE sync_space_id=? AND device_id=? LIMIT 1')
      .get(syncSpaceId, deviceId) as Record<string, unknown> | undefined
    return row ? {
      id: String(row.id),
      syncSpaceId: String(row.sync_space_id),
      deviceId: String(row.device_id),
      staticPublicKey: String(row.static_public_key),
      fingerprint: String(row.fingerprint),
      displayName: String(row.display_name),
      platform: String(row.platform),
      trustState: String(row.trust_state) as SyncTrustedDeviceRecord['trustState'],
      pairedAt: Number(row.paired_at),
      lastSeenAt: Number(row.last_seen_at),
      authEpoch: Number(row.auth_epoch)
    } : null
  }

  /** 设备状态、授权代次和最后一次观察时刻必须在同一语句写回。 */
  updateTrustedDeviceState(change: Pick<SyncTrustedDeviceRecord, 'syncSpaceId' | 'deviceId' | 'trustState' | 'authEpoch' | 'lastSeenAt'>): void {
    const { syncSpaceId, deviceId, trustState: state, authEpoch, lastSeenAt } = change
    this.database.prepare(`
      UPDATE sync_trusted_device
      SET trust_state=?, auth_epoch=?, last_seen_at=?
      WHERE sync_space_id=? AND device_id=?
    `).run(state, authEpoch, lastSeenAt, syncSpaceId, deviceId)
  }

  updateTrustedDeviceLastSeen(syncSpaceId: string, deviceId: string, lastSeenAt: number): void {
    this.database.prepare('UPDATE sync_trusted_device SET last_seen_at=? WHERE sync_space_id=? AND device_id=?')
      .run(lastSeenAt, syncSpaceId, deviceId)
  }

  deleteTrustedDevice(syncSpaceId: string, deviceId: string): void {
    this.database.prepare('DELETE FROM sync_trusted_device WHERE sync_space_id=? AND device_id=?')
      .run(syncSpaceId, deviceId)
  }

  recordPersistedAck(ack: { syncSpaceId: string; hash: string; replicaId: string; totalBytes: number; persistedAt: number; storageGeneration?: string | null; custodyState?: string | null }): void {
    this.database.prepare(`
      INSERT INTO sync_blob_persisted_ack(sync_space_id,hash,replica_id,total_bytes,persisted_at,storage_generation,custody_state)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,hash,replica_id) DO UPDATE SET
        total_bytes=excluded.total_bytes,persisted_at=excluded.persisted_at,storage_generation=excluded.storage_generation,custody_state=excluded.custody_state
    `).run(ack.syncSpaceId, ack.hash, ack.replicaId, ack.totalBytes, ack.persistedAt, ack.storageGeneration ?? null, ack.custodyState ?? null)
  }

  upsertEndpoint(value: SyncEndpointConfigRecord): void {
    this.database.prepare(`
      INSERT INTO sync_endpoint_config(endpoint_id,sync_space_id,kind,url,display_name,enabled,local_bind_address,created_at,updated_at,last_error)
      VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(endpoint_id) DO UPDATE SET
        sync_space_id=excluded.sync_space_id,kind=excluded.kind,url=excluded.url,display_name=excluded.display_name,
        enabled=excluded.enabled,local_bind_address=excluded.local_bind_address,
        updated_at=excluded.updated_at,last_error=excluded.last_error
    `).run(
      value.endpointId, value.syncSpaceId, value.kind, value.url, value.displayName, value.enabled ? 1 : 0,
      value.localBindAddress ?? null, value.createdAt, value.updatedAt, value.lastError
    )
  }

  listEndpoints(syncSpaceId: string): SyncEndpointConfigRecord[] {
    const rows = this.database.prepare('SELECT * FROM sync_endpoint_config WHERE sync_space_id=? ORDER BY created_at,endpoint_id')
      .all(syncSpaceId) as unknown as Array<Record<string, unknown>>
    return rows.map((row) => ({
      endpointId: String(row.endpoint_id), syncSpaceId: String(row.sync_space_id),
      kind: String(row.kind) as SyncEndpointConfigRecord['kind'], url: String(row.url),
      displayName: String(row.display_name), enabled: Number(row.enabled) === 1,
      localBindAddress: row.local_bind_address == null ? null : String(row.local_bind_address),
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      lastError: row.last_error == null ? null : String(row.last_error)
    }))
  }

  findEndpoint(endpointId: string): SyncEndpointConfigRecord | null {
    const row = this.database.prepare('SELECT * FROM sync_endpoint_config WHERE endpoint_id=? LIMIT 1').get(endpointId) as Record<string, unknown> | undefined
    return row ? {
      endpointId: String(row.endpoint_id), syncSpaceId: String(row.sync_space_id),
      kind: String(row.kind) as SyncEndpointConfigRecord['kind'], url: String(row.url), displayName: String(row.display_name),
      enabled: Number(row.enabled) === 1, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      localBindAddress: row.local_bind_address == null ? null : String(row.local_bind_address),
      lastError: row.last_error == null ? null : String(row.last_error)
    } : null
  }

  deleteEndpoint(endpointId: string): void {
    this.database.prepare('DELETE FROM sync_endpoint_config WHERE endpoint_id=?').run(endpointId)
  }

  listAppliedInbox(syncSpaceId: string): SyncInboxRecord[] {
    const rows = this.database.prepare(`
      SELECT * FROM sync_inbox_operation
      WHERE sync_space_id=? AND state='APPLIED'
      ORDER BY received_at ASC
    `).all(syncSpaceId) as unknown as Array<Record<string, unknown>>
    return rows.map(toInbox)
  }

  /** 撤销只需作者、代次和 Dot；不用反序列化 Inbox 和操作日志中的两份完整正文。 */
  provisionalEffects(space: string, cut: RevocationCut): AppliedEffect[] {
    const rows = this.database.prepare(`SELECT o.operation_id AS operationId, o.actor_incarnation_id AS actorIncarnationId,
      o.replication_lane_id AS replicationLaneId, o.sequence, o.operation_type AS operationType,
      o.author_device_id AS authorDeviceId, o.auth_epoch AS authEpoch
      FROM sync_inbox_operation i JOIN sync_operation_log o ON o.operation_id=i.operation_id
      WHERE i.sync_space_id=? AND i.state='APPLIED' AND i.authorization_state='PROVISIONAL_AUTHORIZED'
      ORDER BY i.received_at ASC`).all(space) as unknown as AppliedEffect[]
    return rows.filter(row => {
      const affected = 'deviceId' in cut ? row.authorDeviceId === cut.deviceId : (row.authEpoch ?? -1) < cut.newEpoch
      return affected && row.sequence > (cut.coverage[row.replicationLaneId]?.[row.actorIncarnationId] ?? 0)
    })
  }

  /** 所有终态拒绝都能截断旧进度；只有 REVOKED 可能还需要恢复业务字段。已纠正的直接拒绝不重复触发写事务。 */
  rejectedForRecovery(space: string) {
    return this.database.prepare(`SELECT i.operation_id AS operationId,i.replication_lane_id AS replicationLaneId,
      i.actor_incarnation_id AS actorIncarnationId,i.sequence,i.authorization_state AS authorizationState
      FROM sync_inbox_operation i LEFT JOIN sync_coverage c
        USING(sync_space_id,replication_lane_id,actor_incarnation_id)
      WHERE i.sync_space_id=? AND i.state='REJECTED'
        AND (i.authorization_state='REVOKED'
          OR (i.sequence>c.stable_gc_prefix AND i.sequence<=MAX(c.applied_prefix,c.retained_prefix)))
      ORDER BY i.replication_lane_id,i.actor_incarnation_id,i.sequence`).all(space) as unknown as
      Pick<SyncInboxRecord, 'operationId' | 'replicationLaneId' | 'actorIncarnationId' | 'sequence' | 'authorizationState'>[]
  }

  markAuthorizationStable(operationId: string, checkpointId: string): void {
    this.database.prepare(`
      UPDATE sync_inbox_operation
      SET authorization_state='STABLE_AUTHORIZED',stabilized_by_auth_object_id=?
      WHERE operation_id=? AND state IN ('PENDING','APPLIED') AND authorization_state='PROVISIONAL_AUTHORIZED'
    `).run(checkpointId, operationId)
  }

  promoteStableAuthorization(syncSpaceId: string, stableCoverage: SyncCoverage, checkpointId: string): void {
    for (const [lane, actors] of Object.entries(stableCoverage)) {
      for (const [actor, prefix] of Object.entries(actors)) {
        this.database.prepare(`
          UPDATE sync_inbox_operation
          SET authorization_state='STABLE_AUTHORIZED',stabilized_by_auth_object_id=?
          WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?
            AND sequence<=? AND state IN ('PENDING','APPLIED') AND authorization_state='PROVISIONAL_AUTHORIZED'
        `).run(checkpointId, syncSpaceId, lane, actor, prefix)
      }
    }
  }

  /** 按作者和域纠正已越过拒绝点的旧前缀，不能只依赖本次 SQL 触发器。 */
  recalculateAppliedCoverage(scope: AppliedInboxScope, firstRejected: number, now = Date.now()): void {
    this.advanceAppliedCoverage(scope, now, firstRejected)
  }

  /** 高代次优先；同代先保留真实来源，再遵循原令牌顺序。兼容旧包的本机标记不能夺取级联删除权。 */
  recordTombstone(row: {
    readonly syncSpaceId: string; readonly entityType: string; readonly entitySyncId: string
    readonly generation: number; readonly versionToken: string; readonly deletedAt?: number; readonly sourceOperationId?: string | null
  }): void {
    const { syncSpaceId, entityType, entitySyncId, generation, versionToken, deletedAt = Date.now(), sourceOperationId = null } = row
    this.database.prepare(`
      INSERT INTO sync_entity_tombstone(
        sync_space_id,entity_type,entity_sync_id,generation,version_token,deleted_at,source_operation_id
      )
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,entity_type,entity_sync_id) DO UPDATE SET
        generation=excluded.generation,version_token=excluded.version_token,
        deleted_at=excluded.deleted_at,source_operation_id=excluded.source_operation_id
      WHERE (excluded.generation, excluded.version_token NOT GLOB 'TOMBSTONE|*', excluded.version_token)
          > (sync_entity_tombstone.generation, sync_entity_tombstone.version_token NOT GLOB 'TOMBSTONE|*',
             sync_entity_tombstone.version_token)
    `).run(syncSpaceId, entityType, entitySyncId, generation, versionToken, deletedAt, sourceOperationId)
  }

  /** 仅使用本次会话匹配的端点及空间记录远端游标。 */
  saveCursor(target: Pick<SyncEndpointConfigRecord, 'endpointId' | 'syncSpaceId'>, cursor: SyncCursor | null, updatedAt = Date.now()): void {
    const { endpointId, syncSpaceId } = target
    this.database.prepare(`
      INSERT INTO sync_peer_cursor(endpoint_id,sync_space_id,cursor_json,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(endpoint_id) DO UPDATE SET sync_space_id=excluded.sync_space_id,cursor_json=excluded.cursor_json,updated_at=excluded.updated_at
    `).run(endpointId, syncSpaceId, cursor ? canonicalJson(JSON.stringify(cursor)) : null, updatedAt)
  }

  readCursor(endpointId: string, syncSpaceId?: string): SyncCursor | null {
    const row = this.database.prepare('SELECT cursor_json,sync_space_id FROM sync_peer_cursor WHERE endpoint_id=? LIMIT 1').get(endpointId) as { cursor_json: string | null; sync_space_id: string } | undefined
    if (syncSpaceId && row?.sync_space_id !== syncSpaceId) return null
    return row?.cursor_json ? JSON.parse(row.cursor_json) as SyncCursor : null
  }

  deleteCursor(endpointId: string): void {
    this.database.prepare('DELETE FROM sync_peer_cursor WHERE endpoint_id=?').run(endpointId)
  }

  /** Received 可跨终态拒绝，Retained 只能沿实际保留的有效日志前进。 */
  private advanceReceivedCoverage(scope: AppliedInboxScope, now: number, firstRejected?: number): void {
    const prefix = contiguousPrefix(this.database, { ...scope, kind: 'received' })
    const retained = contiguousPrefix(this.database, { ...scope, kind: 'retained', firstRejected })
    this.upsertCoverage(scope, { receivedPrefix: prefix }, now)
    this.database.prepare('UPDATE sync_coverage SET retained_prefix=? WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?')
      .run(retained, scope.space, scope.lane, scope.actor)
  }

  /** Applied 可因撤销回退，必须直接写回重算结果，不再走单调递增的进度合并。 */
  private advanceAppliedCoverage(scope: AppliedInboxScope, now: number, firstRejected?: number): void {
    const prefix = contiguousPrefix(this.database, { ...scope, kind: 'applied', firstRejected })
    this.advanceReceivedCoverage(scope, now, firstRejected)
    this.database.prepare('UPDATE sync_coverage SET applied_prefix=? WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?')
      .run(prefix, scope.space, scope.lane, scope.actor)
  }

  processedPrefix(space: string, lane: string, actor: string): number {
    return contiguousPrefix(this.database, { space, lane, actor, kind: 'processed' })
  }
}

/** 同一写入者在不同同步域独立推进。 */
function writerScope(row: Pick<SyncInboxRecord, 'syncSpaceId' | 'replicationLaneId' | 'actorIncarnationId'>): AppliedInboxScope {
  return { space: row.syncSpaceId, lane: row.replicationLaneId, actor: row.actorIncarnationId }
}

/** 只在外部恢复声明有新增应用或保留进度时核对拒绝边界，正常增量沿持久游标推进。 */
function restoredPrefixes(database: DatabaseSync, scope: AppliedInboxScope, input: { stableGcPrefix: number; update: SyncCoverageUpdate }) {
  const { appliedPrefix = 0, retainedPrefix = 0 } = input.update
  const limit = acceptedPrefix(database, scope, { after: input.stableGcPrefix, through: Math.max(appliedPrefix, retainedPrefix) })
  return { applied: Math.min(appliedPrefix, limit), retained: Math.min(retainedPrefix, limit) }
}

/** 历史记录没有授权状态列时沿用已迁移的临时授权语义，不能提高为稳定授权。 */
function toInbox(row: Record<string, unknown>): SyncInboxRecord {
  return {
    operationId: String(row.operation_id), syncSpaceId: String(row.sync_space_id),
    actorIncarnationId: String(row.actor_incarnation_id), replicationLaneId: String(row.replication_lane_id),
    sequence: Number(row.sequence), state: String(row.state) as SyncInboxState,
    operationJson: String(row.operation_json), rejectionReason: row.rejection_reason == null ? null : String(row.rejection_reason),
    rejectionDigest: row.rejection_digest == null ? null : String(row.rejection_digest), receivedAt: Number(row.received_at),
    appliedAt: row.applied_at == null ? null : Number(row.applied_at), lastError: row.last_error == null ? null : String(row.last_error),
    authorizationState: String(row.authorization_state ?? 'PROVISIONAL_AUTHORIZED') as SyncInboxRecord['authorizationState'],
    stabilizedByAuthObjectId: row.stabilized_by_auth_object_id == null ? null : String(row.stabilized_by_auth_object_id)
  }
}
