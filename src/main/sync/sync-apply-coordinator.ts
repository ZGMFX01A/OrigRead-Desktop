import { actorIsolated, isolateActor } from './sync-actor-integrity'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type {
  SyncBlobUploadReservation,
  SyncCoverage,
  SyncCoverageVector,
  SyncDiagnostic,
  SyncOperationEnvelope,
  SyncOperationBatchResult
} from '../../shared/sync-protocol'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository, type SyncFieldVersionRecord, type RevocationCut } from './sync-state-repository'
import {
  operationRecordFromWire,
  operationEnvelopeFromRecord,
  validateSyncOperationEnvelope,
  verifySyncOperationSignature,
  SyncWireValidationError
} from './sync-operation-wire'
import { canonicalJson } from './sync-operation-canonicalizer'
import { dependenciesSatisfied } from './sync-apply-dependencies'
import { decodeSnapshotSignature } from './sync-snapshot-signature-proof'

export class SyncApplyDeferredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SyncApplyDeferredError'
  }
}

/** 元数据事务必须回滚的正文缺件。回滚到保存点后，外层仅保存真实缺件和隐藏旧正文。 */
export class PendingArticleBody extends SyncApplyDeferredError {
  constructor(readonly request: SyncBlobUploadReservation, readonly suspend: () => void) {
    super('BLOB_MISSING:' + request.manifest.hash)
  }
}

interface PendingResult {
  appliedOperationIds: string[]
  deferredOperationIds: string[]
  failedOperationIds: string[]
  bodies: Map<string, SyncBlobUploadReservation>
}

export interface SyncPeerKey {
  publicKeySpkiBase64: string
  status: 'ACTIVE' | 'REVOKED'
  authEpoch: number
}

export interface SyncApplyHandler {
  apply(operation: SyncOperationRecord): void
  canApplyProvisionally?(operation: SyncOperationRecord): boolean
  rollbackFields?(fields: readonly SyncFieldVersionRecord[], revoked: ReadonlySet<string>): void
}

export interface SyncRevocationRollbackResult {
  revokedOperationIds: string[]
  rolledBackFields: string[]
}

export interface SyncIngestOptions {
  resolvePeerKey: (syncSpaceId: string, deviceId: string) => SyncPeerKey | null
  now?: number
}

export interface SyncIngestReport {
  acceptedOperationIds: string[]
  duplicateOperationIds: string[]
  rejected: Array<{ operationId: string | null; code: string; message: string; rejectionDigest?: string }>
  diagnostics: SyncDiagnostic[]
}

/**
 * The one local apply boundary for all transports. LAN and Server sessions only call ingest(); they
 * never merge business rows themselves. Received, Applied and Retained coverage are updated here.
 */
export class SyncApplyCoordinator {
  constructor(
    private readonly runtime: SyncRuntimeRepository,
    private readonly state: SyncStateRepository,
    private readonly handler: SyncApplyHandler = { apply: () => { throw new SyncApplyDeferredError('Business projection is not configured') } },
    private readonly options: { allowUnanchoredTestOperations?: boolean } = {}
  ) {}

  ingest(batch: SyncOperationEnvelope[], options: SyncIngestOptions): SyncIngestReport {
    const now = options.now ?? Date.now()
    const acceptedOperationIds: string[] = []
    const duplicateOperationIds: string[] = []
    const rejected: SyncIngestReport['rejected'] = []
    const diagnostics: SyncDiagnostic[] = []

    for (const envelope of batch) {
      try {
        validateSyncOperationEnvelope(envelope)
        const peer = options.resolvePeerKey(envelope.syncSpaceId, envelope.authorDeviceId)
        if (!peer) throw new SyncApplyRejection('AUTH_FAILED', `Unknown author device ${envelope.authorDeviceId}`)
        if (!verifySyncOperationSignature(envelope, peer.publicKeySpkiBase64)) {
          throw new SyncApplyRejection('AUTH_FAILED', 'Author signature verification failed')
        }
        const otherAuthor = this.runtime.databaseHandle().prepare(
          'SELECT 1 FROM sync_actor_author WHERE sync_space_id=? AND actor_incarnation_id=? AND author_device_id<>? LIMIT 1'
        ).get(envelope.syncSpaceId, envelope.actorIncarnationId, envelope.authorDeviceId)
        if (otherAuthor) throw new SyncApplyRejection('AUTH_FAILED', 'Actor belongs to another author')
        const operation = operationRecordFromWire(envelope, now)
        const existingOperation = this.runtime.findOperation(operation.operationId) ?? this.runtime.findOperationByDot(
          operation.actorIncarnationId,
          operation.replicationLaneId,
          operation.sequence
        )
        if (existingOperation && existingOperation.syncSpaceId === operation.syncSpaceId &&
          existingOperation.authorDeviceId === operation.authorDeviceId && existingOperation.signingDigest !== operation.signingDigest &&
          verifySyncOperationSignature(operationEnvelopeFromRecord(existingOperation), peer.publicKeySpkiBase64)) {
          isolateActor(this.runtime.databaseHandle(), { first: existingOperation, second: operation, now })
          throw new SyncApplyRejection('DOT_COLLISION', 'Authenticated actor history conflict; actor is isolated')
        }
        if (actorIsolated(this.runtime.databaseHandle(), { space: operation.syncSpaceId, actor: operation.actorIncarnationId })) {
          throw new SyncApplyRejection('DOT_COLLISION', 'Actor remains isolated after authenticated history conflict')
        }
        if (existingOperation) {
          this.assertExistingOperationMatches(operation)
          this.runtime.writeTransaction(() => {
            const existingInbox = this.state.findInbox(operation.operationId)
            if (!existingInbox) {
              const stored = this.state.insertInbox(operation, canonicalOperationJson(envelope), now)
              if (stored === 'DOT_COLLISION') {
                throw new SyncApplyRejection(
                  'DOT_COLLISION',
                  `Dot collision at ${operation.actorIncarnationId}/${operation.replicationLaneId}/${operation.sequence}`
                )
              }
              if (stored === 'INSERTED') this.confirmLocalOperation(operation, now)
            }
          })
          duplicateOperationIds.push(operation.operationId)
          continue
        }
        const authorization = this.authorizationRejection(envelope)
        const fallbackAuthorization =
          this.runtime.listAuthObjects(envelope.syncSpaceId).length === 0
            ? peer.status === 'REVOKED'
              ? 'AUTH_REVOKED'
              : envelope.authEpoch != null && envelope.authEpoch < peer.authEpoch
                ? 'AUTH_EPOCH_CUT'
                : null
            : null
        const rejectionCode = authorization ?? fallbackAuthorization
        if (rejectionCode) {
          const rejectionDigest = `rejected:${operation.operationId}:${peer.authEpoch}:${rejectionCode}`
          let stored: 'INSERTED' | 'DUPLICATE' | 'DOT_COLLISION' = 'DUPLICATE'
          this.runtime.writeTransaction(() => {
            const operationInserted = this.runtime.insertOperationIgnore(operation)
            if (!operationInserted) this.assertExistingOperationMatches(operation)
            stored = this.state.insertInbox(operation, canonicalOperationJson(envelope), now)
            if (stored === 'DOT_COLLISION') {
              throw new SyncApplyRejection(
                'DOT_COLLISION',
                `Dot collision at ${operation.actorIncarnationId}/${operation.replicationLaneId}/${operation.sequence}`
              )
            }
            if (stored === 'INSERTED') {
              this.state.markRejected(operation.operationId, { reason: rejectionCode, digest: rejectionDigest }, now)
            }
          })
          if (stored === 'DUPLICATE') {
            duplicateOperationIds.push(operation.operationId)
          } else {
            rejected.push({
              operationId: operation.operationId,
              code: rejectionCode,
              message: 'Operation is outside the accepted AUTH coverage',
              rejectionDigest
            })
          }
          continue
        }
        let inserted = false
        this.runtime.writeTransaction(() => {
          inserted = this.runtime.insertOperationIgnore(operation)
          if (!inserted) this.assertExistingOperationMatches(operation)
          const stored = this.state.insertInbox(operation, canonicalOperationJson(envelope), now)
          if (stored === 'DOT_COLLISION') throw new SyncApplyRejection('DOT_COLLISION', `Dot collision at ${operation.actorIncarnationId}/${operation.replicationLaneId}/${operation.sequence}`)
          if (stored === 'DUPLICATE') duplicateOperationIds.push(operation.operationId)
        })
        if (inserted || !duplicateOperationIds.includes(operation.operationId)) acceptedOperationIds.push(operation.operationId)
      } catch (error) {
        // 只有协议校验和业务拒绝能生成对端回执；锁冲突等本地故障必须终止本批接收。
        if (!(error instanceof SyncApplyRejection || error instanceof SyncWireValidationError)) throw error
        const { code, message } = error
        const operationId = typeof envelope?.operationId === 'string' ? envelope.operationId : null
        rejected.push({ operationId, code, message })
        diagnostics.push({ code, message, retryable: code === 'AUTH_FAILED', at: now })
      }
    }
    return { acceptedOperationIds, duplicateOperationIds, rejected, diagnostics }
  }

  applyPending(syncSpaceId: string, limit = 100, now = Date.now(), policyByLane: Record<string, string> = {}): PendingResult {
    this.resumeRejectedEffects(syncSpaceId, now)
    const appliedOperationIds: string[] = []
    const deferredOperationIds: string[] = []
    const bodies = new Map<string, SyncBlobUploadReservation>()
    const failedOperationIds: string[] = []
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Apply limit must be positive')
    let after: ReturnType<SyncStateRepository['listPendingInbox']>[number] | undefined
    // Scan past deferred pages; keyset pagination is stable as APPLIED rows leave the queue.
    while (appliedOperationIds.length < limit) {
        const pending = this.state.listPendingInbox(syncSpaceId, {
          limit, pausedLanes: Object.keys(policyByLane).filter(lane => policyByLane[lane] !== 'ENABLED'), after
        })
        if (!pending.length) break
        after = pending[pending.length - 1]!
        for (const inbox of pending) {
          if (actorIsolated(this.runtime.databaseHandle(), { space: syncSpaceId, actor: inbox.actorIncarnationId })) {
            deferredOperationIds.push(inbox.operationId)
            continue
          }
          if (appliedOperationIds.length >= limit) break
          const processedPrefix = this.state.processedPrefix(syncSpaceId, inbox.replicationLaneId, inbox.actorIncarnationId)
          const operation = this.runtime.findOperation(inbox.operationId)
          const localDeviceId = this.runtime.findDeviceIdentity()?.deviceId ?? null
          if (operation && localDeviceId && operation.authorDeviceId === localDeviceId) {
            this.runtime.writeTransaction(() => this.confirmLocalOperation(operation, now))
            appliedOperationIds.push(operation.operationId)
            continue
          }
          const appliedKnowledge = this.runtime.listAppliedFrontiers(syncSpaceId)
            .reduce<SyncCoverage>((result, row) => {
              result[row.replicationLaneId] ??= {}
              result[row.replicationLaneId]![row.actorIncarnationId] = row.appliedPrefix
              return result
            }, {})
          // Locally authored mutations are already materialized before their Builder runs.
          for (const row of this.runtime.databaseHandle().prepare('SELECT replication_lane_id,actor_incarnation_id,last_sequence FROM sync_lane_writer_state WHERE sync_space_id=?').all(syncSpaceId) as Array<{ replication_lane_id: string; actor_incarnation_id: string; last_sequence: number }>) {
            appliedKnowledge[row.replication_lane_id] ??= {}
            appliedKnowledge[row.replication_lane_id]![row.actor_incarnation_id] = Math.max(appliedKnowledge[row.replication_lane_id]![row.actor_incarnation_id] ?? 0, row.last_sequence)
          }
          if (inbox.sequence !== processedPrefix + 1 || !operation || !dependenciesSatisfied(operation.dependencyDotsJson, appliedKnowledge)) {
            deferredOperationIds.push(inbox.operationId)
            continue
          }
          try {
            this.runtime.writeTransaction(() => {
              const lifecycle = this.runtime.findBindingBySpace(syncSpaceId)?.lifecycleState
              if (lifecycle === 'GENESIS_CAPTURING') {
                throw new SyncApplyDeferredError(
                  'Genesis fixed-view capture is in progress; remote Apply is deferred'
                )
              }
              const authorization = this.authorizationRejection(operation)
              if (authorization) {
                this.state.markRejected(operation.operationId, {
                  reason: authorization, digest: `rejected:${operation.operationId}:${authorization}`
                }, now)
                return
              }
              if (operation.schemaVersion !== 1 || operation.payloadSchemaVersion !== 1 ||
                !['UPSERT', 'FIELD_SET', 'RELATION_SET', 'GLOBAL_DELETE'].includes(operation.operationType)) {
                throw new SyncApplyDeferredError('Unsupported operation schema; retained for a compatible client')
              }
              const authHistory = this.runtime.listAuthObjects(syncSpaceId)
              const stableCheckpointId = this.stabilityCheckpointFor(operation)
              const isProvisional =
                authHistory.length > 0 &&
                operation.authGrantId != null &&
                stableCheckpointId == null
              if (isProvisional && !this.handler.canApplyProvisionally?.(operation)) {
                throw new SyncApplyDeferredError(
                  'AUTH_PROVISIONAL: effect requires AuthStabilityCheckpoint before materialization'
                )
              }
              if (stableCheckpointId) this.state.markAuthorizationStable(operation.operationId, stableCheckpointId)
              const missing = this.materialize(operation)
              if (missing) {
                bodies.set(operation.operationId, missing)
                deferredOperationIds.push(operation.operationId)
                return
              }
              this.state.markApplied(operation.operationId, now)
            })
            if (this.state.findInbox(inbox.operationId)?.state === 'APPLIED') appliedOperationIds.push(inbox.operationId)
          } catch (error) {
            if (error instanceof SyncApplyDeferredError) {
              this.state.markApplyFailure(inbox.operationId, error.message)
              deferredOperationIds.push(inbox.operationId)
            } else {
              this.state.markApplyFailure(inbox.operationId, error instanceof Error ? error.message : String(error))
              failedOperationIds.push(inbox.operationId)
            }
          }
        }
    }
    return { appliedOperationIds, deferredOperationIds, failedOperationIds, bodies }
  }

  /** 在写锁内撤回未完成的文章更新，保留原始 PENDING 操作供崩溃后重裁，不推进 Applied。 */
  private materialize(operation: SyncOperationRecord): SyncBlobUploadReservation | undefined {
    if (operation.entityType !== 'article') {
      this.handler.apply(operation)
      return
    }
    try {
      this.runtime.transaction(() => this.handler.apply(operation))
    } catch (error) {
      // 只有真实胜者缺件需要在同一写事务中隐藏已过期正文，其他业务失败沿用原始回滚路径。
      if (!(error instanceof PendingArticleBody)) throw error
      error.suspend()
      this.state.markApplyFailure(operation.operationId, error.message)
      return error.request
    }
  }

  /** 直接拒绝的 Dot 从未应用，只修复前缀；已物化后撤销的 Dot 还要原子恢复业务和字段。 */
  private resumeRejectedEffects(space: string, now: number): void {
    const rejected = this.state.rejectedForRecovery(space)
    if (!rejected.length) return
    const revoked = rejected.filter(row => row.authorizationState === 'REVOKED').map(row => row.operationId)
    this.runtime.writeTransaction(() => {
      if (revoked.length) this.restoreFields(this.state.fields.bySources(space, revoked), revoked)
      this.rebuildPrefixes(space, rejected, now)
    })
  }

  /** 调用时所有撤销来源已被标记，重裁不能再次选中同一尾段。 */
  private restoreFields(fields: readonly SyncFieldVersionRecord[], revoked: readonly string[]): void {
    if (!this.handler.rollbackFields) throw new Error('REBASE_UNSAFE: rollback handler is unavailable')
    if (fields.length) this.handler.rollbackFields(fields, new Set(revoked))
  }

  /** 同一作者/域取最早拒绝点，不能把网络到达顺序当作序号顺序。 */
  private rebuildPrefixes(space: string,
    effects: readonly { actorIncarnationId: string; replicationLaneId: string; sequence: number }[], now: number
  ): void {
    const writers = new Map<string, { lane: string; actor: string; first: number }>()
    for (const { replicationLaneId: lane, actorIncarnationId: actor, sequence } of effects) {
      const key = JSON.stringify([lane, actor])
      const prior = writers.get(key)
      if (!prior || sequence < prior.first) writers.set(key, { lane, actor, first: sequence })
    }
    for (const { lane, actor, first } of writers.values()) {
      this.state.recalculateAppliedCoverage({ space, lane, actor }, first, now)
    }
  }

  /** 快照中的 effect 沿用原作者验签和当前 AUTH；转发者签名不能替代操作授权。 */
  verifySnapshotOperation(envelope: SyncOperationEnvelope, publicKeySpkiBase64: string): { operation: SyncOperationRecord; checkpointId: string | null } {
    const operation = decodeSnapshotSignature({ database: this.runtime.databaseHandle(), envelope, publicKey: publicKeySpkiBase64 })
    if (actorIsolated(this.runtime.databaseHandle(), { space: operation.syncSpaceId, actor: operation.actorIncarnationId })) {
      throw new Error('DOT_COLLISION: Snapshot actor remains isolated')
    }
    const existing = this.runtime.findOperationByDot(operation.actorIncarnationId, operation.replicationLaneId, operation.sequence)
    if (existing && existing.syncSpaceId === operation.syncSpaceId && existing.authorDeviceId === operation.authorDeviceId &&
      existing.signingDigest !== operation.signingDigest && verifySyncOperationSignature(operationEnvelopeFromRecord(existing), publicKeySpkiBase64)) {
      isolateActor(this.runtime.databaseHandle(), { first: existing, second: operation, now: Date.now() })
      throw new Error('DOT_COLLISION: authenticated Snapshot actor history conflict')
    }
    const rejection = this.authorizationRejection(envelope)
    if (rejection) throw new Error(rejection + ': Snapshot contains rejected original operation')
    const other = this.runtime.databaseHandle().prepare('SELECT 1 FROM sync_actor_author WHERE sync_space_id=? AND actor_incarnation_id=? AND author_device_id<>? LIMIT 1')
      .get(envelope.syncSpaceId, envelope.actorIncarnationId, envelope.authorDeviceId)
    if (other) throw new Error('AUTH_FAILED: Snapshot actor belongs to another author')
    const checkpointId = this.stabilityCheckpointFor(envelope)
    if (!checkpointId && !this.handler.canApplyProvisionally?.(operation)) throw new Error('AUTH_PROVISIONAL: Snapshot effect requires stable authorization')
    return { operation, checkpointId }
  }

  /** baseline 已完成物化后恢复真实 Inbox，未来撤销仍能定位这些已导入 effect。 */
  restoreSnapshotOperation(envelope: SyncOperationEnvelope, options: SyncIngestOptions): void {
    this.stageSnapshotOperation(envelope, options)
    this.state.markApplied(envelope.operationId, options.now ?? Date.now())
  }

  /** 来源恢复不代表整条业务操作已经完成，完成位由全部 effect 及正文验收后更新。 */
  stageSnapshotOperation(envelope: SyncOperationEnvelope, options: SyncIngestOptions): void {
    const peer = options.resolvePeerKey(envelope.syncSpaceId, envelope.authorDeviceId)
    if (!peer) throw new Error('AUTH_FAILED: unknown Snapshot operation author')
    const proof = this.verifySnapshotOperation(envelope, peer.publicKeySpkiBase64)
    const report = this.ingest([envelope], options)
    if (report.rejected.length || this.state.findInbox(envelope.operationId)?.state === 'REJECTED') throw new Error('AUTH_FAILED: Snapshot operation was rejected')
    if (proof.checkpointId) this.state.markAuthorizationStable(envelope.operationId, proof.checkpointId)
  }

  private authorizationRejection(
    operation: Pick<
      SyncOperationEnvelope,
      'syncSpaceId' | 'authGrantId' | 'authEpoch' | 'authorDeviceId' | 'replicationLaneId' | 'actorIncarnationId' | 'sequence'
    >
  ): 'AUTH_REVOKED' | 'AUTH_EPOCH_CUT' | null {
    const history = this.runtime.listAuthObjects(operation.syncSpaceId)
    if (!history.length) {
      if (this.options.allowUnanchoredTestOperations === true) return null
      throw new SyncApplyRejection('AUTH_FAILED', 'Verified AUTH ledger is required')
    }
    if (operation.authEpoch == null || operation.authEpoch > history.at(-1)!.authEpoch) throw new SyncApplyRejection('AUTH_FAILED', 'Missing or unknown auth epoch')
    const grant = history.find((entry) => entry.authObjectId === operation.authGrantId)
    if (!grant || grant.authEpoch > operation.authEpoch || (grant.objectType === 'SPACE_ROOT' ? grant.ownerDeviceId !== operation.authorDeviceId :
      !['MEMBER_GRANT', 'OWNER_TRANSFER', 'OWNER_RECOVERY'].includes(grant.objectType) || grant.targetDeviceId !== operation.authorDeviceId)) throw new SyncApplyRejection('AUTH_FAILED', 'Invalid author grant')
    const stable = this.stabilityCheckpointFor(operation) != null
    for (const entry of history) {
      const afterGrant = entry.authEpoch > grant.authEpoch || (entry.authEpoch === grant.authEpoch && (entry.authSequence ?? 0) > (grant.authSequence ?? 0))
      if (
        !stable &&
        entry.objectType === 'MEMBER_REVOKE' &&
        entry.targetDeviceId === operation.authorDeviceId &&
        afterGrant &&
        operation.sequence > (entry.revokeCutoffByActorLane?.[operation.replicationLaneId]?.[operation.actorIncarnationId] ?? 0)
      ) return 'AUTH_REVOKED'
      if (
        ['OWNER_TRANSFER', 'OWNER_RECOVERY'].includes(entry.objectType) &&
        entry.authEpoch > operation.authEpoch! &&
        operation.sequence > (entry.previousEpochFinalAcceptedPrefixByActorLane[operation.replicationLaneId]?.[operation.actorIncarnationId] ?? 0)
      ) return 'AUTH_EPOCH_CUT'
    }
    return null
  }

  /** 本地已提交操作经另一设备转回时无需重放业务，但仍须登记已验证的稳定前缀。 */
  private confirmLocalOperation(operation: SyncOperationRecord, now: number): void {
    const checkpoint = this.stabilityCheckpointFor(operation)
    if (checkpoint) this.state.markAuthorizationStable(operation.operationId, checkpoint)
    this.state.markApplied(operation.operationId, now)
  }

  private stabilityCheckpointFor(operation: Pick<SyncOperationEnvelope, 'syncSpaceId' | 'authGrantId' | 'replicationLaneId' | 'actorIncarnationId' | 'sequence'>): string | null {
    const history = this.runtime.listAuthObjects(operation.syncSpaceId)
    const grantIndex = history.findIndex((entry) => entry.authObjectId === operation.authGrantId)
    if (grantIndex < 0) return null
    let checkpointId: string | null = null
    for (const entry of history.slice(grantIndex + 1)) {
      if (entry.objectType !== 'AUTH_STABILITY_CHECKPOINT') continue
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(entry.payloadJson) as Record<string, unknown>
      } catch {
        continue
      }
      const accepted = payload.acceptedPrefixByActorLane
      if (!accepted || typeof accepted !== 'object' || Array.isArray(accepted)) continue
      const coverage = accepted as Record<string, Record<string, number>>
      if ((coverage[operation.replicationLaneId]?.[operation.actorIncarnationId] ?? 0) >= operation.sequence) {
        checkpointId = entry.authObjectId
      }
    }
    return checkpointId
  }

  getCoverage(syncSpaceId: string): SyncCoverageVector {
    return this.state.getCoverage(syncSpaceId)
  }

  /** 成员撤销和任期切换共用一条原子回滚路径；先固定所有受影响字段，再排除整个尾段。 */
  applyRevocationRollback(space: string, cut: RevocationCut, now = Date.now()): SyncRevocationRollbackResult {
    return this.runtime.writeTransaction(() => {
      const operations = this.state.provisionalEffects(space, cut)
      if (!operations.length) return { revokedOperationIds: [], rolledBackFields: [] }
      const revokedOperationIds = operations.map(op => op.operationId)
      const fields = this.state.fields.affectedByRevocation(space, revokedOperationIds)
      const sources = new Set(fields.map(field => field.sourceOperationId))
      for (const op of operations) {
        if (!sources.has(op.operationId) && op.operationType !== 'FIELD_SET') {
          throw new Error('REBASE_UNSAFE: ' + op.operationType + ' has no reconstructable field provenance')
        }
        this.state.markRevoked(op.operationId, now)
      }
      this.restoreFields(fields, revokedOperationIds)
      this.rebuildPrefixes(space, operations, now)
      return { revokedOperationIds, rolledBackFields: fields.map(field =>
        `${field.entityType}:${field.entitySyncId}:${field.fieldId}`) }
    })
  }

  static noOp(): SyncApplyHandler {
    return { apply: () => undefined }
  }

  /** Adapter used by a session when it needs a response-shaped acknowledgement. */
  toBatchResult(report: SyncIngestReport, syncSpaceId: string): SyncOperationBatchResult {
    return {
      acceptedOperationIds: report.acceptedOperationIds,
      duplicateOperationIds: report.duplicateOperationIds,
      rejected: report.rejected,
      coverage: this.state.getCoverage(syncSpaceId),
      serverCursor: null
    }
  }

  private assertExistingOperationMatches(operation: SyncOperationRecord): void {
    const existing = this.runtime.findOperation(operation.operationId) ?? this.runtime.findOperationByDot(
      operation.actorIncarnationId,
      operation.replicationLaneId,
      operation.sequence
    )
    if (!existing || !sameImmutableOperation(existing, operation) || existing.authorSignature !== operation.authorSignature) {
      throw new SyncApplyRejection(
        'DOT_COLLISION',
        `Operation identity collision at ${operation.actorIncarnationId}/${operation.replicationLaneId}/${operation.sequence}`
      )
    }
  }
}

class SyncApplyRejection extends Error {
  constructor(readonly code: 'AUTH_FAILED' | 'AUTH_REVOKED' | 'DOT_COLLISION' | 'INVALID_OPERATION', message: string) {
    super(message)
  }
}

function canonicalOperationJson(envelope: SyncOperationEnvelope): string {
  const withoutTransportKey = { ...envelope }
  delete withoutTransportKey.authorPublicKeySpkiBase64
  return canonicalJson(JSON.stringify(withoutTransportKey))
}

function sameImmutableOperation(left: SyncOperationRecord, right: SyncOperationRecord): boolean {
  return left.operationId === right.operationId &&
    left.syncSpaceId === right.syncSpaceId &&
    left.authorDeviceId === right.authorDeviceId &&
    left.actorIncarnationId === right.actorIncarnationId &&
    left.replicationLaneId === right.replicationLaneId &&
    left.sequence === right.sequence &&
    left.logicalClock === right.logicalClock &&
    left.causalContextJson === right.causalContextJson &&
    left.dependencyDotsJson === right.dependencyDotsJson &&
    left.entityType === right.entityType &&
    left.entitySyncId === right.entitySyncId &&
    left.entityGeneration === right.entityGeneration &&
    left.operationType === right.operationType &&
    left.payloadSchemaVersion === right.payloadSchemaVersion &&
    left.payloadJson === right.payloadJson &&
    left.schemaVersion === right.schemaVersion &&
    left.authGrantId === right.authGrantId &&
    left.authEpoch === right.authEpoch &&
    left.createdWallClock === right.createdWallClock &&
    left.payloadHash === right.payloadHash &&
    left.signingDigest === right.signingDigest
}
