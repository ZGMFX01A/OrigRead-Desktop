import { createPublicKey, randomUUID, verify as cryptoVerify } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrateServer } from './server-schema'
import type {
  SyncBlobChunk,
  SyncBlobPersistedAck,
  SyncBlobStatus,
  SyncCoverage,
  SyncCoverageVector,
  SyncCursor,
  SyncOperationBatchResult,
  SyncOperationEnvelope,
  SyncOperationsPage,
  SyncAuthLedgerPage,
  SyncAuthProtocolObject,
  SyncPeerCapabilities,
  SyncSnapshotBundleWire,
  SyncStateVectorResponse,
  SyncRange,
  SyncReplicationPolicy
} from '../../../shared/sync-protocol'
import { SYNC_PROTOCOL_VERSION, emptySyncCoverageVector, coveragePrefix, normalizeSyncCoverage, coverageDominates, mergeSyncCoverage } from '../../../shared/sync-protocol'
import { canonicalJson, sha256Hex } from '../sync-operation-canonicalizer'
import { validateSyncOperationEnvelope, verifySyncOperationSignature } from '../sync-operation-wire'
import { validateSyncAuthProtocolObject, verifySyncAuthSignature } from '../sync-auth-wire'
import { ServerAuthLedger, parseAuthPayload, parseCoverage, type SyncServerMember } from './server-auth-ledger'
export type { SyncServerMember } from './server-auth-ledger'
import { assertSnapshotIntegrity, snapshotSigningMaterial } from '../sync-snapshot-wire'

import { SyncServerError } from './server-error'
import { ServerBlobStore } from './server-blob-store'
export { SyncServerError } from './server-error'

export interface SyncServerStoreOptions {
  databasePath: string
  blobDirectory?: string
  serverEpoch?: string
}

export const SYNC_SERVER_CAPABILITIES: SyncPeerCapabilities = {
  protocolVersions: [SYNC_PROTOCOL_VERSION],
  replicationLanes: ['CORE_META', 'LIBRARY', 'ARTICLE_STATE', 'CONFIG', 'AI_HISTORY', 'AUTH'],
  snapshotClasses: ['WORKING', 'GC_BASELINE', 'BOOTSTRAP_RECOVERY'],
  blobTransfer: true,
  maxOperationBatch: 500,
  maxBlobChunkBytes: 4 * 1024 * 1024,
  supportsRangeResume: true
}

export class SyncServerStore {
  readonly database: DatabaseSync
  private readonly auth: ServerAuthLedger
  private readonly blobs: ServerBlobStore
  serverEpoch: string
  readonly serverReplicaId: string

  constructor(options: SyncServerStoreOptions) {
    if (options.databasePath !== ':memory:') mkdirSync(dirname(options.databasePath), { recursive: true })
    this.database = new DatabaseSync(options.databasePath)
    migrateServer(this.database)
    this.auth = new ServerAuthLedger(this.database)
    const persistedEpoch = this.database.prepare('SELECT value FROM sync_server_meta WHERE key=\'server_epoch\'').get() as { value: string } | undefined
    this.serverEpoch = persistedEpoch?.value ?? options.serverEpoch ?? randomUUID()
    this.database.prepare(`INSERT INTO sync_server_meta(key,value) VALUES('server_epoch',?) ON CONFLICT(key) DO NOTHING`).run(this.serverEpoch)
    const persistedReplica = this.database.prepare('SELECT value FROM sync_server_meta WHERE key=\'server_replica_id\'').get() as { value: string } | undefined
    this.serverReplicaId = persistedReplica?.value ?? `server:${randomUUID()}`
    const root = options.blobDirectory ?? join(dirname(options.databasePath), 'blobs')
    this.blobs = new ServerBlobStore(this.database, root, this.serverReplicaId)
    this.database.prepare(`INSERT INTO sync_server_meta(key,value) VALUES('server_replica_id',?) ON CONFLICT(key) DO NOTHING`).run(this.serverReplicaId)
  }

  /** 只在验签成功后消费随机数；签名在时间窗口边界仍然有效，不能提前删除。 */
  consumeNonce(input: { space: string; device: string; nonce: string; expiresAt: number }, now: number): boolean {
    if (input.expiresAt < now) throw new SyncServerError(401, 'REQUEST_EXPIRED', 'Request expired during verification')
    this.database.prepare('DELETE FROM sync_request_nonce WHERE expires_at<?').run(now)
    const result = this.database.prepare(`INSERT INTO sync_request_nonce(space,device,nonce,expires_at)
      VALUES(?,?,?,?) ON CONFLICT(space,device,nonce) DO NOTHING`).run(input.space, input.device, input.nonce, input.expiresAt)
    return result.changes === 1
  }

  close(): void { if (this.database.isOpen) this.database.close() }

  /** Atomically starts a new transport history generation after a restore/rewind event. */
  rewindHistory(syncSpaceId: string): SyncCursor {
    const nextEpoch = randomUUID()
    this.database.exec('BEGIN IMMEDIATE')
    try {
      this.database.prepare('UPDATE sync_server_meta SET value=? WHERE key=\'server_epoch\'').run(nextEpoch)
      this.database.exec('COMMIT')
      this.serverEpoch = nextEpoch
      return this.currentCursor(syncSpaceId)
    } catch (error) {
      try { this.database.exec('ROLLBACK') } catch { /* preserve original error */ }
      throw error
    }
  }

  initializeSpace(root: SyncAuthProtocolObject): void { this.auth.initializeSpace(root) }
  registerMember(member: SyncServerMember): void { this.auth.registerMember(member) }
  revokeMember(space: string, device: string, epoch: number): void { this.auth.revokeMember(space, device, epoch) }
  findMember(space: string, device: string): SyncServerMember | null { return this.auth.findMember(space, device) }
  authLedger(space: string): SyncAuthLedgerPage { return this.auth.authLedger(space) }
  appendAuthObjects(space: string, objects: SyncAuthProtocolObject[]): SyncAuthLedgerPage {
    return this.auth.appendAuthObjects(space, objects)
  }

  state(syncSpaceId: string): SyncStateVectorResponse {
    return { coverage: this.coverage(syncSpaceId), policyByLane: defaultPolicies(), serverCursor: this.currentCursor(syncSpaceId) }
  }

  /** 连续前缀按 actor 计算，同一身份不能拼入其它作者的签名历史。 */
  private requireActorOwner(operation: SyncOperationEnvelope): void {
    const first = this.database.prepare(`SELECT json_extract(operation_json,'$.authorDeviceId') AS author
      FROM sync_server_operations WHERE sync_space_id=? AND actor_incarnation_id=? LIMIT 1`)
      .get(operation.syncSpaceId, operation.actorIncarnationId)
    if (first && first.author !== operation.authorDeviceId) {
      throw new SyncServerError(409, 'DOT_COLLISION', 'Actor is bound to a different author')
    }
  }

  putOperations(syncSpaceId: string, operations: SyncOperationEnvelope[]): SyncOperationBatchResult {
    const acceptedOperationIds: string[] = []
    const duplicateOperationIds: string[] = []
    const rejected: SyncOperationBatchResult['rejected'] = []
    for (const operation of operations) {
      try {
        validateSyncOperationEnvelope(operation)
        if (operation.syncSpaceId !== syncSpaceId) throw new SyncServerError(400, 'INVALID_OPERATION', 'Operation Sync Space does not match endpoint')
        if (defaultPolicies()[operation.replicationLaneId] !== 'ENABLED') {
          throw new SyncServerError(409, 'PAUSED_LANE', `Replication lane ${operation.replicationLaneId} is paused by server policy`)
        }
        const member = this.findMember(syncSpaceId, operation.authorDeviceId)
        if (!member) throw new SyncServerError(403, 'AUTH_FAILED', 'Author device is not a registered member')
        if (!verifySyncOperationSignature(operation, member.publicKeySpkiBase64)) throw new SyncServerError(400, 'INVALID_OPERATION', 'Author signature verification failed')
        const canonical = canonicalOperationJson(operation)
        const existing = this.database.prepare('SELECT * FROM sync_server_operations WHERE operation_id=?').get(operation.operationId) as Record<string, unknown> | undefined
        const dot = this.database.prepare('SELECT * FROM sync_server_operations WHERE actor_incarnation_id=? AND replication_lane_id=? AND sequence=?').get(operation.actorIncarnationId, operation.replicationLaneId, operation.sequence) as Record<string, unknown> | undefined
        if (existing || dot) {
          const same = String((existing ?? dot)!.operation_json) === canonical
          if (!same) throw new SyncServerError(409, 'DOT_COLLISION', 'Immutable Dot differs from stored operation')
          const prior = (existing ?? dot)!
          if (prior.state === 'REJECTED') {
            const rejectionDigest = String(prior.rejection_digest)
            const code = this.auth.operationRejectionCode(operation, member, rejectionDigest)
            rejected.push({ operationId: operation.operationId, code, message: 'Previously rejected operation', rejectionDigest })
          } else duplicateOperationIds.push(operation.operationId)
          continue
        }
        this.requireActorOwner(operation)
        const rejectionDigest = this.auth.operationRejectionDigest(syncSpaceId, operation, member)
        const revoked = rejectionDigest != null
        this.database.prepare(`
          INSERT INTO sync_server_operations(
            operation_id,sync_space_id,actor_incarnation_id,replication_lane_id,sequence,state,rejection_digest,operation_json,created_at
          ) VALUES(?,?,?,?,?,?,?,?,?)
        `).run(operation.operationId, syncSpaceId, operation.actorIncarnationId, operation.replicationLaneId, operation.sequence, revoked ? 'REJECTED' : 'ACCEPTED', rejectionDigest, canonical, Date.now())
        if (revoked) {
          const code = this.auth.operationRejectionCode(operation, member, rejectionDigest!)
          rejected.push({
            operationId: operation.operationId,
            code,
            message: code === 'AUTH_REVOKED'
              ? 'Operation is outside the accepted member revoke cutoff'
              : code === 'AUTH_EPOCH_CUT'
                ? 'Operation is outside the accepted owner epoch cutoff'
                : 'Operation has invalid or stale authorization',
            rejectionDigest: rejectionDigest!
          })
        } else acceptedOperationIds.push(operation.operationId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const code = error instanceof SyncServerError ? error.code : message.includes('AUTH') ? 'AUTH_FAILED' : 'INVALID_OPERATION'
        rejected.push({ operationId: typeof operation?.operationId === 'string' ? operation.operationId : null, code, message })
      }
    }
    return { acceptedOperationIds, duplicateOperationIds, rejected, coverage: this.coverage(syncSpaceId), serverCursor: this.currentCursor(syncSpaceId) }
  }

  requestOperations(syncSpaceId: string, ranges: SyncRange[], cursor?: SyncCursor | null, limit = 500): SyncOperationsPage {
    if (cursor && cursor.serverEpoch !== this.serverEpoch) throw new SyncServerError(409, 'SERVER_HISTORY_REWIND', 'Cursor belongs to a previous server history epoch')
    if (cursor) {
      if (!this.isCursorValid(syncSpaceId, cursor)) {
        throw new SyncServerError(409, 'CURSOR_REWIND', 'Cursor no longer matches the retained server history')
      }
    }
    const operations: SyncOperationEnvelope[] = []
    const coverage = this.coverage(syncSpaceId)
    const baseline = coverage.snapshot
    for (const range of ranges) {
      if (defaultPolicies()[range.replicationLaneId] !== 'ENABLED') continue
      if (range.fromSequence <= 0 || range.toSequence < range.fromSequence) throw new SyncServerError(400, 'INVALID_RANGE', 'Invalid operation range')
      const rows = this.database.prepare(`
        SELECT operation_json FROM sync_server_operations
        WHERE sync_space_id=? AND actor_incarnation_id=? AND replication_lane_id=?
          AND state = 'ACCEPTED'
          AND sequence BETWEEN ? AND ?
        ORDER BY sequence LIMIT ?
      `).all(syncSpaceId, range.actorIncarnationId, range.replicationLaneId, range.fromSequence, range.toSequence, Math.max(0, limit - operations.length)) as unknown as Array<{ operation_json: string }>
      const first = rows[0] ? JSON.parse(rows[0].operation_json).sequence : undefined
      if (range.fromSequence <= coveragePrefix(baseline, range.replicationLaneId, range.actorIncarnationId) &&
          first !== range.fromSequence && operations.length === 0) {
        throw new SyncServerError(409, 'BASELINE_REQUIRED', 'Install the accepted snapshot before requesting its tail')
      }
      for (const row of rows) {
        if (operations.length >= limit) break
        operations.push(JSON.parse(row.operation_json) as SyncOperationEnvelope)
      }
      if (operations.length >= limit) break
    }
    return { operations, nextCursor: null, coverage, serverCursor: this.currentCursor(syncSpaceId) }
  }

  /** Prunes server operations strictly dominated by the given coverage (e.g. after GC_BASELINE snapshot promotion). */
  pruneOperations(syncSpaceId: string, beforeCoverage: SyncCoverage): number {
    normalizeSyncCoverage(beforeCoverage)
    // A caller-provided frontier is not evidence of a stable, recoverable baseline.
    throw new SyncServerError(409, 'GC_UNSAFE', `Verified recovery and Blob retention proofs are required before pruning ${syncSpaceId}`)
  }

  putSnapshot(snapshot: SyncSnapshotBundleWire): void {
    if (!snapshot.snapshotBundleId.trim() || !snapshot.syncSpaceId.trim() || !snapshot.rootHash.trim() || !snapshot.policyHash.trim()) {
      throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot manifest is missing an identity or commitment')
    }
    if (!['WORKING', 'GC_BASELINE', 'BOOTSTRAP_RECOVERY'].includes(snapshot.snapshotClass)) {
      throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Unknown Snapshot class')
    }
    const lanes = new Set<string>()
    for (const shard of snapshot.shards) {
      if (!shard.replicationLaneId || lanes.has(shard.replicationLaneId) || !shard.contentHash?.trim()) {
        throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot shards must have unique lanes and hashes')
      }
      lanes.add(shard.replicationLaneId)

      if (defaultPolicies()[shard.replicationLaneId] !== 'ENABLED' ||
        [shard.frontierJson, shard.entityStateJson, shard.fieldVersionStateJson,
          shard.causalMetadataJson, shard.genesisCoverageJson, shard.deletionGenerationSummaryJson]
          .some((value) => typeof value !== 'string')) {
        throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot requires complete enabled shard payloads')
      }
    }

    try {
      assertSnapshotIntegrity(snapshot)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = message.includes('CORRUPTED') ? 'SNAPSHOT_CORRUPTED' : 'SNAPSHOT_INCOMPATIBLE'
      throw new SyncServerError(400, code, message)
    }

    if (!snapshot.authorDeviceId || !snapshot.authorSignature) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Snapshot requires an author signature')
    }
    const authorMember = this.findMember(snapshot.syncSpaceId, snapshot.authorDeviceId)
    if (!authorMember || authorMember.status !== 'ACTIVE') {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Snapshot author is not an active member')
    }
    const authorSignature = snapshot.authorSignature
    const signingMaterial = snapshotSigningMaterial(snapshot)
    if (!cryptoVerify('sha256', Buffer.from(signingMaterial),
      createPublicKey({ key: Buffer.from(authorMember.publicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' }),
      Buffer.from(authorSignature, 'base64'))) {
      throw new SyncServerError(400, 'SNAPSHOT_CORRUPTED', 'Snapshot author signature verification failed')
    }
    const retained = this.coverage(snapshot.syncSpaceId).retained
    const enabledCoverage = filterCoverageByPolicy(normalizeSyncCoverage(snapshot.coverage), defaultPolicies())
    let state: 'CANDIDATE' | 'ACCEPTED' = 'ACCEPTED'
    if (snapshot.snapshotClass === 'WORKING') {
      if (!coverageDominates(retained, enabledCoverage)) {
        throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Normal Snapshot coverage exceeds the server retained history')
      }
    } else {
      const ledger = this.authLedger(snapshot.syncSpaceId)
      if (!snapshot.authStabilityCheckpoint ||
        snapshot.authStabilityCheckpoint !== ledger.authStabilityCheckpointId) {
        throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Stable/Recovery Snapshot must reference the current AuthStabilityCheckpoint')
      }
      const checkpoint = ledger.objects.find((object) => object.authObjectId === snapshot.authStabilityCheckpoint)
      if (!checkpoint || checkpoint.objectType !== 'AUTH_STABILITY_CHECKPOINT') {
        throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Referenced AuthStabilityCheckpoint is unavailable')
      }
      const checkpointCoverage = parseCoverage(parseAuthPayload(checkpoint.payloadJson).acceptedPrefixByActorLane)
      if (!coverageDominates(checkpointCoverage, enabledCoverage)) {
        throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot coverage exceeds stable authorized history')
      }
      if (snapshot.snapshotClass === 'GC_BASELINE') {
        if (!coverageDominates(retained, enabledCoverage)) {
          throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'GC baseline cannot claim history the server has never retained')
        }
      } else {
        const expectedCommitment = sha256Hex(canonicalJson(JSON.stringify(enabledCoverage)))
        if (!snapshot.coverageCommitment || snapshot.coverageCommitment !== expectedCommitment) {
          throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Bootstrap recovery coverage commitment is missing or invalid')
        }
        state = 'CANDIDATE'
      }
    }
    const canonical = canonicalJson(JSON.stringify(snapshot))

    // Snapshot Identity 不可变性校验（R12-08）：严禁任何篡改或覆盖已有同 ID 快照
    const existing = this.database.prepare('SELECT root_hash, snapshot_json FROM sync_server_snapshots WHERE snapshot_bundle_id=? LIMIT 1')
      .get(snapshot.snapshotBundleId) as { root_hash: string; snapshot_json: string } | undefined
    if (existing) {
      if (existing.root_hash !== snapshot.rootHash || existing.snapshot_json !== canonical) {
        throw new SyncServerError(409, 'SNAPSHOT_COLLISION', 'Snapshot identity is immutable and differs from stored snapshot')
      }
      return
    }

    // 候选及其接受状态必须同时可见，崩溃重试不能留下无状态的孤立清单。
    this.database.exec('BEGIN IMMEDIATE')
    try {
      this.database.prepare(`
        INSERT INTO sync_server_snapshots(snapshot_bundle_id,sync_space_id,snapshot_class,captured_at,root_hash,snapshot_json,created_at)
        VALUES(?,?,?,?,?,?,?)
      `).run(snapshot.snapshotBundleId, snapshot.syncSpaceId, snapshot.snapshotClass, snapshot.capturedAt, snapshot.rootHash, canonical, Date.now())
      this.database.prepare(`
        INSERT INTO sync_server_snapshot_state(snapshot_bundle_id,state,updated_at) VALUES(?,?,?)
      `).run(snapshot.snapshotBundleId, state, Date.now())
      this.database.exec('COMMIT')
    } catch (error) {
      // 两表任一写入失败均不返回已持久化。
      this.database.exec('ROLLBACK')
      throw error
    }
  }

  promoteRecoverySnapshot(syncSpaceId: string, snapshotBundleId: string, acceptance: SyncAuthProtocolObject): void {
    const row = this.database.prepare('SELECT snapshot_class FROM sync_server_snapshots WHERE sync_space_id=? AND snapshot_bundle_id=? LIMIT 1').get(syncSpaceId, snapshotBundleId) as { snapshot_class: string } | undefined
    if (!row || row.snapshot_class !== 'BOOTSTRAP_RECOVERY') throw new SyncServerError(404, 'SNAPSHOT_INCOMPATIBLE', 'Recovery Snapshot candidate was not found')
    validateSyncAuthProtocolObject(acceptance)
    if (acceptance.syncSpaceId !== syncSpaceId || acceptance.objectType !== 'AUTH_STABILITY_CHECKPOINT') throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Recovery acceptance must be an AUTH stability checkpoint')
    const ledger = this.authLedger(syncSpaceId)
    if (acceptance.authorDeviceId !== ledger.ownerDeviceId || acceptance.authObjectId !== ledger.authStabilityCheckpointId) throw new SyncServerError(403, 'AUTH_FAILED', 'Recovery acceptance is not signed by the current owner checkpoint')
    const owner = this.findMember(syncSpaceId, acceptance.authorDeviceId)
    if (!owner || owner.status !== 'ACTIVE' || !verifySyncAuthSignature(acceptance, owner.publicKeySpkiBase64)) throw new SyncServerError(403, 'AUTH_FAILED', 'Recovery acceptance signature is invalid')
    const payload = parseAuthPayload(acceptance.payloadJson)
    if (payload.acceptedSnapshotBundleId !== snapshotBundleId) throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Owner acceptance does not name this Snapshot candidate')
    this.database.prepare('UPDATE sync_server_snapshot_state SET state=\'ACCEPTED\',updated_at=? WHERE snapshot_bundle_id=?').run(Date.now(), snapshotBundleId)
  }

  latestSnapshot(syncSpaceId: string, snapshotClass?: SyncSnapshotBundleWire['snapshotClass'], lanes?: string[]): SyncSnapshotBundleWire | null {
    const classFilter = snapshotClass ? ' AND snapshot_class=?' : ''
    const params = snapshotClass ? [syncSpaceId, snapshotClass] : [syncSpaceId]
    const rows = this.database.prepare(`
      SELECT snapshot_json FROM sync_server_snapshots
      WHERE sync_space_id=?${classFilter}
        AND (snapshot_class<>'BOOTSTRAP_RECOVERY' OR EXISTS(SELECT 1 FROM sync_server_snapshot_state WHERE snapshot_bundle_id=sync_server_snapshots.snapshot_bundle_id AND state='ACCEPTED'))
      ORDER BY captured_at DESC
    `).all(...params) as unknown as Array<{ snapshot_json: string }>
    if (rows.length === 0) return null
    // Never filter a signed manifest: doing so invalidates its signature and root.
    // A selective-sync request may only receive a pre-signed Snapshot with exactly the
    // requested lane scope; a wider Snapshot would relay paused lane payloads.
    const requestedLanes = new Set(lanes ?? [])
    const snapshots = rows.map((row) => JSON.parse(row.snapshot_json) as SyncSnapshotBundleWire)
      .filter((snapshot) => {
        if (!snapshot.authorSignature) return false
        if (requestedLanes.size === 0) return true
        const snapshotLanes = new Set(snapshot.shards.map((shard) => shard.replicationLaneId))
        return snapshotLanes.size === requestedLanes.size &&
          [...requestedLanes].every((lane) => snapshotLanes.has(lane))
      })
    if (!snapshots.length) return null
    const heads = snapshots.filter((candidate, index) => !snapshots.some((other, otherIndex) => otherIndex !== index && strictlyCoverageDominates(other.coverage, candidate.coverage)))
    const distinctHeads = heads.filter((candidate, index) => !heads.slice(0, index).some((other) => other.rootHash === candidate.rootHash && other.policyHash === candidate.policyHash && canonicalJson(JSON.stringify(other.coverage)) === canonicalJson(JSON.stringify(candidate.coverage))))
    if (distinctHeads.length > 1) throw new SyncServerError(409, 'SNAPSHOT_HEADS_INCOMPARABLE', 'Multiple Snapshot heads require a client merge')
    return heads[0] ?? null
  }

  putCoverage(syncSpaceId: string, deviceId: string, kind: 'received' | 'applied' | 'retained', coverage: SyncCoverage): void {
    if (!syncSpaceId.trim() || !deviceId.trim()) throw new SyncServerError(400, 'INVALID_COVERAGE', 'Coverage requires authenticated Space and device identity')
    const incoming = normalizeSyncCoverage(coverage)
    const existing = this.database.prepare(
      'SELECT coverage_json FROM sync_server_peer_coverage WHERE sync_space_id=? AND device_id=? AND coverage_kind=? LIMIT 1'
    ).get(syncSpaceId, deviceId, kind) as { coverage_json: string } | undefined
    const previous = existing ? normalizeSyncCoverage(JSON.parse(existing.coverage_json) as SyncCoverage) : {}
    const merged = mergeSyncCoverage(previous, incoming)
    this.database.prepare(`
      INSERT INTO sync_server_peer_coverage(sync_space_id,device_id,coverage_kind,coverage_json,updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(sync_space_id,device_id,coverage_kind) DO UPDATE SET coverage_json=excluded.coverage_json,updated_at=excluded.updated_at
    `).run(syncSpaceId, deviceId, kind, canonicalJson(JSON.stringify(merged)), Date.now())
  }

  putBlob(space: string, chunk: SyncBlobChunk): SyncBlobPersistedAck | null {
    return this.blobs.putBlob(space, chunk)
  }

  blobStatus(space: string, hash: string): SyncBlobStatus | null {
    return this.blobs.blobStatus(space, hash)
  }

  getBlob(space: string, hash: string, offset = 0, length?: number): SyncBlobChunk {
    return this.blobs.getBlob(space, hash, { offset, length })
  }

  /** 游标只描述当前空间的传输位置，不泄露其它空间的最新事件。 */
  currentCursor(space: string): SyncCursor {
    const last = this.database.prepare(`SELECT log_offset,operation_id FROM sync_server_operations
      WHERE sync_space_id=? ORDER BY log_offset DESC LIMIT 1`).get(space)
    return this.cursorAt(space, Number(last?.log_offset ?? 0), String(last?.operation_id ?? ''))
  }

  /** 身份、代次、策略或锚点变化都要求客户端重新协商，不能当成空增量。 */
  private cursorAt(space: string, logOffset: number, anchor: string): SyncCursor {
    const scope = [this.serverReplicaId, this.serverEpoch, space, defaultPolicies(), logOffset, anchor]
    return { serverEpoch: this.serverEpoch, logOffset, checkpointHash: sha256Hex(canonicalJson(JSON.stringify(scope))) }
  }

  /** 验证旧锚点时同样限定空间，包含还没有操作的空历史。 */
  isCursorValid(space: string, cursor: SyncCursor): boolean {
    if (cursor.serverEpoch !== this.serverEpoch || !Number.isSafeInteger(cursor.logOffset) || cursor.logOffset < 0) return false
    const row = cursor.logOffset === 0 ? { operation_id: '' } : this.database.prepare(
      'SELECT operation_id FROM sync_server_operations WHERE sync_space_id=? AND log_offset=?'
    ).get(space, cursor.logOffset)
    return !!row && cursor.checkpointHash === this.cursorAt(space, cursor.logOffset, String(row.operation_id)).checkpointHash
  }

  private coverage(syncSpaceId: string): SyncCoverageVector {
    const result = emptySyncCoverageVector()
    // 只有接受后的不可变快照可作为补齐缺口的证据，不能用来伪装日志已接收。
    const snapshots = this.database.prepare(`SELECT s.snapshot_class,json_extract(s.snapshot_json,'$.coverage') AS coverage
      FROM sync_server_snapshots s JOIN sync_server_snapshot_state st USING(snapshot_bundle_id)
      WHERE s.sync_space_id=? AND st.state='ACCEPTED'`).iterate(syncSpaceId)
    for (const row of snapshots) {
      const prefix = parseCoverage(JSON.parse(String(row.coverage)))
      result.snapshot = mergeSyncCoverage(result.snapshot, prefix)
      // 只有 OWNER 接受的恢复基线能锚定缺失日志之后的连续 tail。Received 仍从零计算。
      if (row.snapshot_class === 'BOOTSTRAP_RECOVERY') result.retained = mergeSyncCoverage(result.retained, prefix)
    }
    const rows = this.database.prepare(`
      SELECT replication_lane_id,actor_incarnation_id,sequence,state FROM sync_server_operations
      WHERE sync_space_id=? ORDER BY replication_lane_id,actor_incarnation_id,sequence
    `).iterate(syncSpaceId) as unknown as Iterable<{ replication_lane_id: string; actor_incarnation_id: string; sequence: number; state: string }>
    for (const row of rows) {
      result.received[row.replication_lane_id] ??= {}
      const currentReceived = coveragePrefix(result.received, row.replication_lane_id, row.actor_incarnation_id)
      if (row.sequence === currentReceived + 1) {
        result.received[row.replication_lane_id]![row.actor_incarnation_id] = row.sequence
      }

      result.retained[row.replication_lane_id] ??= {}
      const currentRetained = coveragePrefix(result.retained, row.replication_lane_id, row.actor_incarnation_id)
      if (row.sequence === currentRetained + 1 && row.state === 'ACCEPTED') {
        result.retained[row.replication_lane_id]![row.actor_incarnation_id] = row.sequence
      }
    }
    return result
  }
}

function canonicalOperationJson(operation: SyncOperationEnvelope): string {
  const value = { ...operation }
  delete value.authorPublicKeySpkiBase64
  return canonicalJson(JSON.stringify(value))
}

function filterCoverageByPolicy(coverage: SyncCoverage, policy: Record<string, SyncReplicationPolicy>): SyncCoverage {
  return Object.fromEntries(Object.entries(coverage).filter(([lane]) => policy[lane] === 'ENABLED').map(([lane, actors]) => [lane, { ...actors }]))
}

function strictlyCoverageDominates(left: SyncCoverage, right: SyncCoverage): boolean {
  return coverageDominates(left, right) && !coverageDominates(right, left)
}

function defaultPolicies(): Record<string, SyncReplicationPolicy> {
  return Object.fromEntries(SYNC_SERVER_CAPABILITIES.replicationLanes.map((lane) => [lane, 'ENABLED']))
}
