import type { SyncBlobUploadReservation, SyncOperationEnvelope, SyncPolicyByLane } from '../../shared/sync-protocol'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import type { SyncSnapshotCatalog } from './sync-snapshot-catalog'
import type { SyncInboxRecord, SyncStateRepository } from './sync-state-repository'
import type { RoundProgress } from './sync-session-progress'
import { laneIsEnabled, type RoundLimits } from './sync-session-scope'

interface InboxSources {
  state: Pick<SyncStateRepository, 'listPendingInbox'>
  snapshots: Pick<SyncSnapshotCatalog, 'observedGenesisBaselinesByLane'>
  apply: Pick<SyncApplyCoordinator, 'applyPending'>
  progress: Pick<RoundProgress, 'applied'>
}

/** 仅检查可交换域的待处理记录。历史操作可以没有 Genesis 字段，损坏的字段不能解释为空集合。 */
export function pendingGenesis(row: Pick<SyncInboxRecord, 'operationJson' | 'operationId'>): {
  operation: SyncOperationEnvelope; observed: Record<string, string[]>
} {
  try {
    const operation = JSON.parse(row.operationJson) as SyncOperationEnvelope
    const context: unknown = JSON.parse(operation.causalContextJson)
    if (!isObject(context)) throw new Error('causal context must be an object')
    const observed = context.observedGenesisBaselinesByLane
    if (observed == null) return { operation, observed: {} }
    if (!isObject(observed)) throw new Error('Genesis observations must be an object')
    for (const [lane, ids] of Object.entries(observed)) {
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim())) {
        throw new Error('invalid Genesis observations in lane ' + lane)
      }
    }
    return { operation, observed: observed as Record<string, string[]> }
  } catch (cause) {
    // 本地持久记录损坏需要带操作 ID 终止，不得报告不存在缺口。
    throw new Error('INVALID_OPERATION: invalid pending operation ' + row.operationId + ': ' + cause, { cause })
  }
}

/** JSON 标量和数组都不能充当因果映射。 */
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 收件箱的依赖判定与业务排空共用同一域策略，保持日志持久化和业务完成两个边界。 */
export class SessionInbox {
  constructor(private readonly deps: InboxSources, private readonly round: { space: string; now: number; limits: RoundLimits }) {}

  /** 按主键翻页，避免前一页依赖未满足时遗漏后续记录。 */
  hasMissingGenesis(policy: SyncPolicyByLane): boolean {
    const paused = Object.keys(policy).filter(lane => !laneIsEnabled(policy, lane))
    let known: Record<string, string[]> | undefined
    for (const rows of this.pages(paused)) {
      for (const row of rows) {
        const { observed } = pendingGenesis(row)
        if (!Object.keys(observed).length) continue
        known ??= this.deps.snapshots.observedGenesisBaselinesByLane(this.round.space)
        if (missing(observed, known, policy)) return true
      }
    }
    return false
  }

  /** 断线前已 ACK 的后续页不会再次拉取；按实际 Dot 续读，不能用前一页已应用数判断结束。 */
  private *pages(pausedLanes: string[]): Generator<SyncInboxRecord[]> {
    const { space, limits } = this.round
    let after: SyncInboxRecord | undefined
    for (;;) {
      const rows = this.deps.state.listPendingInbox(space, { limit: limits.maxOperations, pausedLanes, after })
      if (!rows.length) return
      yield rows
      if (rows.length < limits.maxOperations) return
      after = rows.at(-1)
    }
  }

  /** 文章胜者缺件由投影器点查；Chat 依赖段中的必需正文可能位于另一页。 */
  *pending(paused: string[]): Generator<SyncOperationEnvelope[]> {
    for (const rows of this.pages(paused)) {
      yield rows.filter(row => row.replicationLaneId !== 'ARTICLE_STATE' || !row.lastError?.startsWith('BLOB_MISSING:'))
        .map(row => pendingGenesis(row).operation)
    }
  }

  /** 旧收件箱和刚持久化的页必须经过同一依赖判断，Received 不能直接推进 Applied。 */
  drain(policy: SyncPolicyByLane): Map<string, SyncBlobUploadReservation> {
    const bodies = new Map<string, SyncBlobUploadReservation>()
    if (this.hasMissingGenesis(policy)) return bodies
    const { space, now, limits } = this.round
    for (let batch = 0; batch < limits.maxBatches; batch++) {
      const result = this.deps.apply.applyPending(space, { limit: limits.maxOperations, now, policyByLane: policy })
      this.deps.progress.applied(result)
      if (result.failedOperationIds.length) throw new Error('Sync business application failed: ' + result.failedOperationIds.join(', '))
      for (const [id, request] of result.bodies) bodies.set(id, request)
      for (const id of result.appliedOperationIds) bodies.delete(id)
      if (!result.appliedOperationIds.length) break
    }
    return bodies
  }
}

/** 上下文会记录其他域的观察；暂停域不会参与本次基线恢复。 */
function missing(observed: Record<string, string[]>, known: Record<string, string[]>, policy: SyncPolicyByLane): boolean {
  return Object.entries(observed).some(([lane, ids]) =>
    laneIsEnabled(policy, lane) && ids.some(id => !known[lane]?.includes(id)))
}
