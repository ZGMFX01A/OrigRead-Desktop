import {
  coverageDominates, mergeSyncCoverage, missingSyncRanges, type SyncCoverage, type SyncCursor,
  type SyncEndpointSession, type SyncOperationsPage, type SyncRange
} from '../../shared/sync-protocol'
import type { SyncApplyCoordinator, SyncIngestOptions } from './sync-apply-coordinator'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import type { SessionAuth } from './sync-session-auth'
import type { SessionInbox } from './sync-session-inbox'
import type { SessionBlobs } from './sync-session-blobs'
import type { RoundProgress } from './sync-session-progress'
import type { RoundLimits, SessionScope } from './sync-session-scope'

/** 保留原协议单轮可处理的历史切换次数，防止在不稳定历史间循环。 */
const MAX_REWINDS = 2

interface PullSources {
  state: Pick<SyncStateRepository, 'readCursor' | 'saveCursor' | 'getCoverage' | 'findInbox'>
  runtime: Pick<SyncRuntimeRepository, 'getSignedCoverage'>
  apply: Pick<SyncApplyCoordinator, 'ingest' | 'getCoverage'>
  session: Pick<SyncEndpointSession, 'requestOperations' | 'acknowledgeReceived' | 'reportAppliedCoverage' | 'reportRetainedCoverage'>
  scope: Pick<SessionScope, 'coverage' | 'policy' | 'paused' | 'enabled' | 'refresh'>
  auth: Pick<SessionAuth, 'checkpoint' | 'exchange'>
  inbox: SessionInbox
  blobs: Pick<SessionBlobs, 'operations' | 'winners'>
  progress: Pick<RoundProgress, 'pulled' | 'rejected' | 'stage' | 'diagnose' | 'continueLater'>
}

interface HistoryRecovery {
  baseline(): Promise<void>
  afterRewind(): Promise<void>
  push(): Promise<void>
}

type HistoryChange = { code: 'BASELINE_REQUIRED' | 'CURSOR_REWIND'; message: string }

/** 日志拉取拥有端点游标和当前历史的固定目标；恢复逻辑不读写游标。 */
export class SessionPull {
  private cursor: SyncCursor | null
  private rewinds = 0

  constructor(private readonly deps: PullSources, private readonly round: {
    endpointId?: string; space: string; now: number; limits: RoundLimits; resolvePeerKey: SyncIngestOptions['resolvePeerKey']
  }) {
    this.cursor = round.endpointId ? deps.state.readCursor(round.endpointId, round.space) : null
  }

  /** 预取旧收件箱的附件，避免未观察到的零序号 Genesis 被当成普通操作缺口。 */
  async prepare(): Promise<void> {
    const { inbox, blobs, scope } = this.deps
    for (const page of inbox.pending(scope.paused)) await blobs.operations('receive', page)
    await this.drain()
  }

  /** 先由受信操作重算真实缺口，取得胜者字节后再重放，不能凭 C 的附件下载完成确认 B 已物化。 */
  async drain(): Promise<void> {
    const { inbox, scope, blobs, progress } = this.deps
    const bodies = inbox.drain(scope.policy)
    if (!bodies.size) return
    await blobs.winners(bodies.values())
    if (inbox.drain(scope.policy).size) progress.continueLater()
  }

  /** 每个历史内目标固定，只有明确切换历史才抛弃旧目标；最后一批也要检查快照缺口。 */
  async receive(recovery: HistoryRecovery): Promise<void> {
    const { limits } = this.round
    const { scope, progress } = this.deps
    let target = scope.coverage.retained
    for (let batch = 0; batch < limits.maxBatches; batch++) {
      const before = this.local()
      const ranges = missingSyncRanges(scope.enabled(target), before, limits.maxOperations)
      const baseline = this.needsBaseline(before, ranges.length === 0)
      if (!ranges.length && !baseline) break
      const response = await this.request(ranges, baseline)
      if ('code' in response) {
        await this.rewind(response, recovery)
        target = scope.coverage.retained
        continue
      }
      await this.ingest(response, ranges)
      if (coverageDominates(before, this.local())) throw new Error('Sync pull made no coverage progress')
    }
    const local = this.local()
    if (!coverageDominates(local, scope.enabled(scope.coverage.retained)) || this.needsBaseline(local, true)) {
      progress.continueLater()
      return
    }
    await this.drain()
  }

  /** 自产签名和已收件前缀共同构成本地知识，缺口不能用单个最大序号补平。 */
  private local(): SyncCoverage {
    const { runtime, state } = this.deps
    return mergeSyncCoverage(state.getCoverage(this.round.space).received, runtime.getSignedCoverage(this.round.space))
  }

  /** 零序号 Genesis 没有可请求的 Dot；普通覆盖缺口优先请求尚保留的日志。 */
  private needsBaseline(local: SyncCoverage, noRanges: boolean): boolean {
    const { scope, inbox } = this.deps
    return inbox.hasMissingGenesis(scope.policy) ||
      (noRanges && !coverageDominates(local, scope.enabled(scope.coverage.snapshot)))
  }

  /** 只有请求页产生的既有协议错误允许进入恢复；本地安装或处理失败绝不重试。 */
  private async request(ranges: SyncRange[], baseline: boolean): Promise<SyncOperationsPage | HistoryChange> {
    if (baseline) return { code: 'BASELINE_REQUIRED', message: 'BASELINE_REQUIRED: remote history is only available as a snapshot' }
    try {
      return await this.deps.session.requestOperations(ranges, this.cursor)
    } catch (error) {
      // 旧端点通过 HTTP 错误消息传递历史状态，其他错误保持原异常。
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('BASELINE_REQUIRED')) return { code: 'BASELINE_REQUIRED', message }
      if (message.includes('SERVER_HISTORY_REWIND') || message.includes('CURSOR_REWIND')) {
        return { code: 'CURSOR_REWIND', message }
      }
      throw error
    }
  }

  /** 回退只清当前端点的游标；重新获取授权与向量后重新确定推送范围。 */
  private async rewind(change: HistoryChange, recovery: HistoryRecovery): Promise<void> {
    const { progress, auth, scope } = this.deps
    progress.diagnose({ code: change.code, message: 'Server history rewind / baseline required detected: ' + change.message,
      retryable: true, at: this.round.now })
    this.save(null)
    if (++this.rewinds > MAX_REWINDS) throw new Error('Server history repeatedly rewound during sync')
    if (change.code === 'BASELINE_REQUIRED') await recovery.baseline()
    await auth.exchange()
    await scope.refresh(change.code === 'CURSOR_REWIND')
    await recovery.push()
    if (change.code === 'CURSOR_REWIND') await recovery.afterRewind()
  }

  /** 本地持久化元数据后即可 ACK；业务投影、附件和连续 Applied 前缀单独报告。 */
  private async ingest(page: SyncOperationsPage, ranges: SyncRange[]): Promise<void> {
    const { progress, apply, session, blobs, state, auth } = this.deps
    const { space, now, resolvePeerKey } = this.round
    validatePage(page, ranges, space)
    progress.pulled(page.operations.map(op => op.operationId))
    await progress.stage('SYNCING_OPERATIONS')
    const result = apply.ingest(page.operations, { resolvePeerKey, now })
    const digests = result.rejected.map(item => {
      if (!item.rejectionDigest) throw new Error('Operation page contains unauthenticated or invalid data')
      return item.rejectionDigest
    })
    if (page.serverCursor) this.save(page.serverCursor)
    else this.cursor = null
    await session.acknowledgeReceived(apply.getCoverage(space).received, digests)
    await blobs.operations('receive', page.operations.filter(op => state.findInbox(op.operationId)?.state !== 'REJECTED'))
    for (const item of result.rejected) if (item.operationId) progress.rejected(item.operationId)
    progress.diagnose(...result.diagnostics)
    await auth.checkpoint()
    await this.drain()
    await progress.stage('SYNCING_OPERATIONS')
    const local = state.getCoverage(space)
    await session.reportAppliedCoverage?.(local.applied)
    await session.reportRetainedCoverage?.(local.retained)
  }

  /** 无持久端点的会话只维护内存游标。 */
  private save(cursor: SyncCursor | null): void {
    this.cursor = cursor
    const { endpointId, space, now } = this.round
    if (endpointId) this.deps.state.saveCursor({ endpointId, syncSpaceId: space }, cursor, now)
  }
}

/** 对端声明保留了缺口时，不接受空页、其他空间或范围外的条目。 */
function validatePage(page: SyncOperationsPage, ranges: SyncRange[], space: string): void {
  if (!page.operations.length) throw new Error('Remote retained coverage contains unavailable operations')
  if (!page.operations.every(op => op.syncSpaceId === space && ranges.some(range =>
    range.actorIncarnationId === op.actorIncarnationId && range.replicationLaneId === op.replicationLaneId &&
    op.sequence >= range.fromSequence && op.sequence <= range.toSequence))) {
    throw new Error('Operation page is outside requested space or ranges')
  }
}
