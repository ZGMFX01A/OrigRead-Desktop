import { EVICTED_PARENT_PREFIX } from './sync-evicted-article-parent'
import { frozenSnapshotDatabase } from './sync-frozen-database-context'
import { fieldVersionStatements } from './sync-field-version-statements'
import { acceptedPrefix, contiguousPrefix } from './sync-coverage-progress'
import { markInboxAppliedBatch, type AppliedInboxScope } from './sync-inbox-applied-batch'
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  SyncBlobManifest,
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

type FieldSubject = Pick<SyncFieldVersionRecord, 'syncSpaceId' | 'entityType' | 'entitySyncId' | 'entityGeneration'>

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

export interface SyncFieldVersionRecord {
  syncSpaceId: string
  entityType: string
  entitySyncId: string
  fieldId: string
  entityGeneration: number
  versionToken: string
  sourceOperationId: string | null
  valueJson: string
  causalContextJson?: string | null
  logicalClock?: number | null
  updatedAt: number
}

export class SyncStateRepository {
  /** 冻结转换只读取当前 cut 的副本，正常业务使用注入的数据库。 */
  private readonly liveDatabase: DatabaseSync
  private readonly fieldStatementCache = new WeakMap<DatabaseSync, ReturnType<typeof fieldVersionStatements>>()
  private readonly inboxStateStatements = new WeakMap<DatabaseSync, ReturnType<DatabaseSync['prepare']>>()
  private get database(): DatabaseSync { return frozenSnapshotDatabase(this.liveDatabase) }
  /** 先选择当前 cut 连接再复用语句，缓存不能绕过固定来源或执行时 fence。 */
  private get fieldStatements(): ReturnType<typeof fieldVersionStatements> {
    const database = this.database
    let statements = this.fieldStatementCache.get(database)
    if (!statements) { statements = fieldVersionStatements(database); this.fieldStatementCache.set(database, statements) }
    return statements
  }
  constructor(database: DatabaseSync) {
    this.liveDatabase = database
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

  listPendingInbox(syncSpaceId: string, limit = 100, pausedLanes: string[] = [], after?: SyncInboxRecord): SyncInboxRecord[] {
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

  markRejected(operationId: string, reason: string, rejectionDigest: string | null, receivedAt = Date.now()): void {
    const inbox = this.findInbox(operationId)
    if (!inbox) throw new Error(`Inbox operation ${operationId} is missing`)
    this.database.prepare(`
      UPDATE sync_inbox_operation
      SET state='REJECTED',rejection_reason=?,rejection_digest=?,applied_at=?,last_error=NULL
      WHERE operation_id=? AND state='PENDING'
    `).run(reason.slice(0, 1_000), rejectionDigest, receivedAt, operationId)
    // Recalculate from actual inbox state; a rejected dot is never business Applied.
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

  updateTrustedDeviceState(syncSpaceId: string, deviceId: string, state: 'TRUSTED' | 'REVOKED' | 'PROVISIONAL', authEpoch: number, lastSeenAt: number): void {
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

  findFieldVersion(syncSpaceId: string, entityType: string, entitySyncId: string, fieldId: string): SyncFieldVersionRecord | null {
    const row = this.fieldStatements.find.get(syncSpaceId, entityType, entitySyncId, fieldId) as Record<string, unknown> | undefined
    return row ? toFieldVersion(row) : null
  }

  /** 新的父字段和候选证据提交后，本代文章不再需要独立驱逐见证。 */
  upsertFieldVersion(value: SyncFieldVersionRecord): void {
    this.retainFieldCandidate(value)
    this.fieldStatements.upsert.run(
      value.syncSpaceId,
      value.entityType,
      value.entitySyncId,
      value.fieldId,
      value.entityGeneration,
      value.versionToken,
      value.sourceOperationId,
      value.valueJson,
      value.causalContextJson ?? null,
      value.logicalClock ?? null,
      value.updatedAt
    )
    if (value.entityType === 'article' && value.fieldId === 'feedSyncId') {
      this.forgetArticleParent(value.syncSpaceId, value.entitySyncId, value.entityGeneration)
    }
  }

  /** 本机已观察真实父字段或全局删除，使用复用的主键语句精确回收原代次见证。 */
  forgetArticleParent(space: string, article: string, generation: number): void {
    this.fieldStatements.forgetParent.run(EVICTED_PARENT_PREFIX, space, article, generation)
  }

  /** 只查找同空间、同代、同字段、同 token 且原操作 ID 和旧值都一致的历史转换。 */
  hasConvertedField(row: SyncFieldVersionRecord, old: string): boolean {
    const key = convertedFieldKey(row, old)
    const sql = `SELECT 1 FROM sync_field_candidate WHERE ${CONVERTED_FIELD}
      UNION ALL SELECT 1 FROM sync_field_version WHERE ${CONVERTED_FIELD} LIMIT 1`
    return Boolean(this.database.prepare(sql).get(...key, ...key))
  }

  /** 仅捕获路径可携带经原作者验签的转换证据；普通候选冲突仍不得覆盖旧值。 */
  retainCapturedField(row: SyncFieldVersionRecord & { readonly convertedValueJson?: string }): void {
    if (row.convertedValueJson !== undefined) {
      const key = convertedFieldKey(row, row.convertedValueJson)
      this.database.prepare(`UPDATE sync_field_candidate SET value_json=? WHERE ${CONVERTED_FIELD}`).run(row.valueJson, ...key)
      this.database.prepare(`UPDATE sync_field_version SET value_json=? WHERE ${CONVERTED_FIELD}`).run(row.valueJson, ...key)
    }
    this.retainFieldCandidate(row)
  }

  retainFieldCandidate(value: SyncFieldVersionRecord): void {
    this.fieldStatements.retain.run(value.syncSpaceId,value.entityType,value.entitySyncId,value.fieldId,value.entityGeneration,
        value.versionToken,value.sourceOperationId,value.valueJson,value.updatedAt,
        value.causalContextJson ?? null,value.logicalClock ?? null)
  }

  listFieldCandidates(syncSpaceId: string): SyncFieldVersionRecord[] {
    return (this.database.prepare(`SELECT c.* FROM sync_field_candidate c
      LEFT JOIN sync_inbox_operation i ON i.operation_id=c.source_operation_id
      WHERE c.sync_space_id=? AND (i.operation_id IS NULL OR i.state='APPLIED')
      ORDER BY c.entity_type,c.entity_sync_id,c.entity_generation,c.field_id,c.version_token`)
      .all(syncSpaceId) as Array<Record<string, unknown>>).map(toFieldVersion)
  }

  /** 单个实体只取本次需要的寄存器，旧代次字段不能污染已复活的同名实体。 */
  currentFields(entity: FieldSubject, fields: readonly string[]): Map<string, SyncFieldVersionRecord> {
    const rows = this.fieldStatements.current
      .iterate(entity.syncSpaceId, entity.entityType, entity.entitySyncId, entity.entityGeneration, JSON.stringify(fields))
    const result = new Map<string, SyncFieldVersionRecord>()
    for (const row of rows) {
      const version = toFieldVersion(row)
      result.set(version.fieldId, row.source_context == null ? version : {
        ...version, causalContextJson: String(row.source_context), logicalClock: Number(row.source_clock)
      })
    }
    return result
  }

  /** 多字段 UPSERT 共用一次候选读取；当前尚在 PENDING 的新值由本次应用单独提供。 */
  *visibleFieldCandidates(entity: FieldSubject, fields: readonly string[]): Generator<SyncFieldVersionRecord> {
    const rows = this.fieldStatements.visible
      .iterate(entity.syncSpaceId, entity.entityType, entity.entitySyncId, entity.entityGeneration, JSON.stringify(fields))
    for (const row of rows) yield toFieldVersion(row)
  }

  /** 关系代次只取同一代的可见来源。 */
  fieldCandidates(entity: FieldSubject, fieldId: string): SyncFieldVersionRecord[] {
    return [...this.visibleFieldCandidates(entity, [fieldId])]
  }

  /** 按当前实体代次读取完整候选，分页捕获和安装不能扫描整库候选再筛选。 */
  *iterateEntityFieldCandidates(input: { syncSpaceId: string; entityType: string; entitySyncId: string; generation: number }): Generator<SyncFieldVersionRecord> {
    const rows = this.database.prepare(`SELECT c.* FROM sync_field_candidate c
      LEFT JOIN sync_inbox_operation i ON i.operation_id=c.source_operation_id
      WHERE c.sync_space_id=? AND c.entity_type=? AND c.entity_sync_id=? AND c.entity_generation=?
        AND (i.operation_id IS NULL OR i.state='APPLIED') ORDER BY c.field_id,c.version_token`)
      .iterate(input.syncSpaceId, input.entityType, input.entitySyncId, input.generation)
    for (const row of rows) yield toFieldVersion(row)
  }

  /** 一次扫描定位整段受影响字段，并按原操作顺序恢复，不能对每个撤销 Dot 扫描整个空间。 */
  fieldsBySources(space: string, ids: readonly string[]): SyncFieldVersionRecord[] {
    const rows = this.database.prepare(`SELECT v.* FROM sync_field_version v
      WHERE v.sync_space_id=? AND v.source_operation_id IN (SELECT value FROM json_each(?)) AND ${LIVE_VERSION}`)
      .iterate(space, JSON.stringify(ids))
    const grouped = new Map<string, SyncFieldVersionRecord[]>()
    for (const row of rows) {
      const source = String(row.source_operation_id)
      const bucket = grouped.get(source) ?? []
      bucket.push(toFieldVersion(row))
      grouped.set(source, bucket)
    }
    return ids.flatMap(id => grouped.get(id) ?? [])
  }

  /** 败选操作也可能消解其他并发候选；按实体代次和字段定位所有受影响的当前寄存器。 */
  revocationFields(space: string, ids: readonly string[]): SyncFieldVersionRecord[] {
    // 物化撤销集合以建立临时索引；先按来源匹配，再定位寄存器，避免对每个候选展开一次 JSON。
    const rows = this.database.prepare(`WITH revoked AS MATERIALIZED (
        SELECT value AS id, key AS ordinal FROM json_each(?)
      ), affected AS (
        SELECT v.rowid AS target, r.ordinal FROM sync_field_version v
        JOIN revoked r ON r.id=v.source_operation_id WHERE v.sync_space_id=?
        UNION ALL
        SELECT v.rowid,r.ordinal FROM revoked r CROSS JOIN sync_operation_log o ON o.operation_id=r.id
        JOIN sync_field_version v ON v.sync_space_id=o.sync_space_id AND v.entity_type=o.entity_type
          AND v.entity_sync_id=o.entity_sync_id AND v.entity_generation=o.entity_generation
          AND v.field_id=json_extract(o.payload_json,'$.field')
        WHERE o.sync_space_id=? AND o.operation_type='FIELD_SET'
        UNION ALL
        SELECT v.rowid,r.ordinal FROM sync_field_candidate c JOIN revoked r ON r.id=c.source_operation_id
        CROSS JOIN sync_field_version v USING(sync_space_id,entity_type,entity_sync_id,entity_generation,field_id)
        WHERE c.sync_space_id=?
      )
      SELECT v.* FROM affected a CROSS JOIN sync_field_version v ON v.rowid=a.target
      WHERE ${LIVE_VERSION}
      GROUP BY v.rowid ORDER BY MIN(a.ordinal),v.rowid`).all(JSON.stringify(ids), space, space, space)
    return rows.map(toFieldVersion)
  }

  findFieldVersionsBySourceOperation(syncSpaceId: string, sourceOperationId: string): SyncFieldVersionRecord[] {
    return this.fieldsBySources(syncSpaceId, [sourceOperationId])
  }

  deleteFieldVersion(syncSpaceId: string, entityType: string, entitySyncId: string, fieldId: string): void {
    this.database.prepare(`
      DELETE FROM sync_field_version
      WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND field_id=?
    `).run(syncSpaceId, entityType, entitySyncId, fieldId)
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

  upsertAlias(syncSpaceId: string, entityType: string, aliasSyncId: string, canonicalSyncId: string, generation: number, now = Date.now()): void {
    this.database.prepare(`
      INSERT INTO sync_entity_alias(sync_space_id,entity_type,alias_sync_id,canonical_sync_id,generation,created_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,entity_type,alias_sync_id,generation)
      DO UPDATE SET canonical_sync_id=excluded.canonical_sync_id,created_at=excluded.created_at
    `).run(syncSpaceId, entityType, aliasSyncId, canonicalSyncId, generation, now)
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

  saveCursor(endpointId: string, syncSpaceId: string, cursor: SyncCursor | null, updatedAt = Date.now()): void {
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

  upsertBlobManifest(value: SyncBlobManifest, now = Date.now()): void {
    this.database.prepare(`
      INSERT INTO sync_blob_manifest(hash,total_bytes,media_type,durability,reference_count,persisted_at,last_accessed_at)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(hash) DO UPDATE SET
        total_bytes=excluded.total_bytes,media_type=COALESCE(excluded.media_type,sync_blob_manifest.media_type),
        durability=excluded.durability,reference_count=excluded.reference_count,
        persisted_at=excluded.persisted_at,last_accessed_at=excluded.last_accessed_at
    `).run(value.hash, value.totalBytes, value.mediaType, value.durability, value.referenceCount, now, now)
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

export class SyncBlobStore {
  constructor(private readonly root: string, private readonly state: SyncStateRepository) {
    mkdirSync(root, { recursive: true })
  }

  putChunk(chunk: { hash: string; offset: number; totalBytes: number; bytes: Uint8Array; isFinal: boolean }, now = Date.now()): void {
    if (!/^[a-f0-9]{64}$/.test(chunk.hash)) throw new Error('Blob hash must be a SHA-256 hex digest')
    if (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0 || !Number.isSafeInteger(chunk.totalBytes) || chunk.totalBytes < 0) throw new Error('Invalid Blob range')
    const path = join(this.root, chunk.hash)
    const currentLength = existsSync(path) ? statSync(path).size : 0
    if (chunk.offset !== currentLength) throw new Error(`Blob offset mismatch: expected ${currentLength}, got ${chunk.offset}`)
    const nextLength = chunk.offset + chunk.bytes.byteLength
    if (nextLength > chunk.totalBytes) throw new Error('Blob exceeds declared size')
    const fd = openSync(path, existsSync(path) ? 'r+' : 'w+')
    try {
      if (chunk.bytes.byteLength > 0) {
        const bytes = Buffer.from(chunk.bytes)
        const written = writeSync(fd, bytes, 0, bytes.byteLength, chunk.offset)
        if (written !== bytes.byteLength) throw new Error('Blob chunk write was incomplete')
      }
    } finally {
      closeSync(fd)
    }
    if (chunk.isFinal) {
      if (nextLength !== chunk.totalBytes) throw new Error('Final Blob chunk has an incomplete size')
      if (sha256FileHex(path) !== chunk.hash) throw new Error('Blob hash mismatch')
      this.state.upsertBlobManifest({ hash: chunk.hash, totalBytes: nextLength, mediaType: null, durability: 'SYNC_DURABLE', referenceCount: 0 }, now)
    }
  }

  getChunk(hash: string, offset = 0, length?: number): { hash: string; offset: number; totalBytes: number; bytes: Uint8Array; isFinal: boolean } {
    const path = join(this.root, hash)
    if (!existsSync(path)) throw new Error(`BLOB_MISSING ${hash}`)
    const totalBytes = statSync(path).size
    const end = length == null ? totalBytes : Math.min(totalBytes, offset + Math.max(0, length))
    if (offset > totalBytes) throw new Error(`Blob offset ${offset} is beyond durable bytes ${totalBytes}`)
    const selected = Buffer.allocUnsafe(Math.max(0, end - offset))
    if (selected.byteLength > 0) {
      const fd = openSync(path, 'r')
      try {
        const read = readSync(fd, selected, 0, selected.byteLength, offset)
        if (read !== selected.byteLength) throw new Error('Blob range read was incomplete')
      } finally {
        closeSync(fd)
      }
    }
    return { hash, offset, totalBytes, bytes: selected, isFinal: end >= totalBytes }
  }
}

function sha256FileHex(path: string): string {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024)
    while (true) {
      const read = readSync(fd, buffer, 0, buffer.byteLength, null)
      if (read <= 0) break
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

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

function toFieldVersion(row: Record<string, unknown>): SyncFieldVersionRecord {
  return {
    syncSpaceId: String(row.sync_space_id), entityType: String(row.entity_type), entitySyncId: String(row.entity_sync_id),
    fieldId: String(row.field_id), entityGeneration: Number(row.entity_generation), versionToken: String(row.version_token),
    sourceOperationId: row.source_operation_id == null ? null : String(row.source_operation_id),
    valueJson: String(row.value_json),
    causalContextJson: row.causal_context_json == null ? null : String(row.causal_context_json),
    logicalClock: row.logical_clock == null ? null : Number(row.logical_clock),
    updatedAt: Number(row.updated_at)
  }
}

/** 修复只命中旧转换留下的确切值；字段前任、其它来源、不同代次均不受影响。 */
const CONVERTED_FIELD = `sync_space_id=? AND entity_type=? AND entity_sync_id=? AND entity_generation=?
  AND field_id=? AND version_token=? AND source_operation_id=? AND value_json=?`

/** 预检与事务内更新采用完全相同的来源键及值条件。 */
function convertedFieldKey(row: SyncFieldVersionRecord, old: string) {
  return [row.syncSpaceId, row.entityType, row.entitySyncId, row.entityGeneration, row.fieldId,
    row.versionToken, row.sourceOperationId, old]
}

/** 覆盖墓碑和已复活的新代次均不能因首次撤销或重新启动而写回旧字段。 */
const LIVE_VERSION = `NOT EXISTS(SELECT 1 FROM sync_entity_tombstone t WHERE t.sync_space_id=v.sync_space_id
        AND t.entity_type=v.entity_type AND t.entity_sync_id=v.entity_sync_id AND t.generation>=v.entity_generation)
        AND NOT EXISTS(SELECT 1 FROM sync_identity_mapping m WHERE m.sync_space_id=v.sync_space_id
        AND m.entity_type=v.entity_type AND m.sync_id=v.entity_sync_id AND m.generation>v.entity_generation)`
