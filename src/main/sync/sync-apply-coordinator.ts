import type {
  SyncBlobUploadReservation, SyncCoverageVector, SyncDiagnostic, SyncOperationBatchResult,
  SyncOperationEnvelope, SyncPolicyByLane
} from '../../shared/sync-protocol'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { RevocationCut, SyncInboxRecord, SyncStateRepository } from './sync-state-repository'
import { receiveOperation, verifySnapshotSource, type SyncIngestOptions } from './sync-inbound-operation'
import { SyncApplyRejection } from './sync-operation-authorization'
import { SyncWireValidationError } from './sync-operation-wire'
import { projectPending, SyncApplyDeferredError, type ApplyContext, type SyncApplyHandler } from './sync-pending-projection'
import { resumeRejectedEffects, rollbackAuthorization, type SyncRevocationRollbackResult } from './sync-authorization-rollback'

export { SyncApplyDeferredError, PendingArticleBody, type SyncApplyHandler } from './sync-pending-projection'
export type { SyncIngestOptions, SyncPeerKey } from './sync-inbound-operation'
export type { SyncRevocationRollbackResult } from './sync-authorization-rollback'

/** 单独排空收件箱时沿用原批量；会话按协商值指定自己的上限。 */
const DEFAULT_APPLY_LIMIT = 100

interface PendingOptions {
  readonly limit?: number
  readonly now?: number
  readonly policyByLane?: SyncPolicyByLane
}

interface PendingResult {
  appliedOperationIds: string[]
  deferredOperationIds: string[]
  failedOperationIds: string[]
  bodies: Map<string, SyncBlobUploadReservation>
}

/** 原子段按原作者顺序返回；正文缺件与一般延期沿用原来的业务统计。 */
function collectProjection(batch: PendingResult, id: string, result: ReturnType<typeof projectPending>): void {
  if (Array.isArray(result)) {
    for (const applied of result) batch.appliedOperationIds.push(applied)
    return
  }
  if (result === 'APPLIED') batch.appliedOperationIds.push(id)
  if (result === 'FAILED') batch.failedOperationIds.push(id)
  if (typeof result === 'object') batch.bodies.set(id, result)
  if (result === 'DEFERRED' || typeof result === 'object') batch.deferredOperationIds.push(id)
}

export interface SyncIngestReport extends Pick<SyncOperationBatchResult, 'acceptedOperationIds' | 'duplicateOperationIds' | 'rejected'> {
  diagnostics: SyncDiagnostic[]
}

/** LAN 与云端共用的本地收件、业务排空和快照来源恢复入口。 */
export class SyncApplyCoordinator {
  private readonly context: ApplyContext

  constructor(runtime: SyncRuntimeRepository, state: SyncStateRepository,
    handler: SyncApplyHandler = { apply: () => { throw new SyncApplyDeferredError('Business projection is not configured') } }) {
    this.context = { runtime, state, handler }
  }

  /** 按原始顺序逐条提交，只有事务成功后才能生成接收回执。 */
  ingest(batch: SyncOperationEnvelope[], options: SyncIngestOptions): SyncIngestReport {
    const { now = Date.now(), resolvePeerKey } = options
    const report: SyncIngestReport = { acceptedOperationIds: [], duplicateOperationIds: [], rejected: [], diagnostics: [] }
    for (const envelope of batch) {
      try {
        const result = receiveOperation(this.context, envelope, { now, resolvePeerKey })
        if (result === 'DUPLICATE') report.duplicateOperationIds.push(envelope.operationId)
        if (result === 'ACCEPTED') report.acceptedOperationIds.push(envelope.operationId)
        if (typeof result === 'object') report.rejected.push(result)
      } catch (error) {
        // 仅协议或身份错误可以生成拒绝回执；锁冲突与存储故障直接上抛。
        if (!(error instanceof SyncApplyRejection || error instanceof SyncWireValidationError)) throw error
        const { code, message } = error
        const operationId = typeof envelope?.operationId === 'string' ? envelope.operationId : null
        report.rejected.push({ operationId, code, message })
        report.diagnostics.push({ code, message, retryable: code === 'AUTH_FAILED', at: now })
      }
    }
    return report
  }

  /** 以成功物化数计入预算；旧版反序段跨页时，必须完整返回同一事务的全部真实回执。 */
  applyPending(space: string, options: PendingOptions = {}): PendingResult {
    const { limit = DEFAULT_APPLY_LIMIT, now = Date.now(), policyByLane = {} } = options
    resumeRejectedEffects(this.context, space, now)
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Apply limit must be positive')
    const pausedLanes = Object.keys(policyByLane).filter(lane => policyByLane[lane] !== 'ENABLED')
    const batch: PendingResult = { appliedOperationIds: [], deferredOperationIds: [], failedOperationIds: [], bodies: new Map() }
    for (const inbox of this.pending(space, limit, pausedLanes)) {
      const result = projectPending(this.context, inbox, now)
      collectProjection(batch, inbox.operationId, result)
      if (batch.appliedOperationIds.length >= limit) break
    }
    return batch
  }

  /** 已完成行会离开队列，使用上一页最后一条 Dot 作游标而非行偏移量。 */
  private *pending(space: string, limit: number, pausedLanes: string[]): Generator<SyncInboxRecord> {
    let after: SyncInboxRecord | undefined
    for (;;) {
      const page = this.context.state.listPendingInbox(space, { limit, pausedLanes, after })
      if (!page.length) return
      yield* page
      after = page.at(-1)
    }
  }

  /** 快照按原作者与当前账本验证来源，不采信转发者替代签名。 */
  verifySnapshotOperation(envelope: SyncOperationEnvelope, publicKeySpkiBase64: string) {
    return verifySnapshotSource(this.context, envelope, publicKeySpkiBase64)
  }

  /** 已完成物化的旧版基线同步恢复收件记录，以便将来按来源撤销。 */
  restoreSnapshotOperation(envelope: SyncOperationEnvelope, options: SyncIngestOptions): void {
    this.stageSnapshotOperation(envelope, options)
    this.context.state.markApplied(envelope.operationId, options.now ?? Date.now())
  }

  /** 来源恢复不代表整条业务操作已经完成，完成位由全部字段和正文验收后更新。 */
  stageSnapshotOperation(envelope: SyncOperationEnvelope, options: SyncIngestOptions): void {
    const peer = options.resolvePeerKey(envelope.syncSpaceId, envelope.authorDeviceId)
    if (!peer) throw new Error('AUTH_FAILED: unknown Snapshot operation author')
    const proof = this.verifySnapshotOperation(envelope, peer.publicKeySpkiBase64)
    const report = this.ingest([envelope], options)
    const { state } = this.context
    if (report.rejected.length || state.findInboxState(envelope.operationId) === 'REJECTED') {
      throw new Error('AUTH_FAILED: Snapshot operation was rejected')
    }
    if (proof.checkpointId) state.markAuthorizationStable(envelope.operationId, proof.checkpointId)
  }

  getCoverage(syncSpaceId: string): SyncCoverageVector {
    return this.context.state.getCoverage(syncSpaceId)
  }

  /** 成员撤销和任期切换都在调用方的授权事务内恢复受影响的投影。 */
  applyRevocationRollback(space: string, cut: RevocationCut, now = Date.now()): SyncRevocationRollbackResult {
    return rollbackAuthorization(this.context, cut, { space, now })
  }
}
