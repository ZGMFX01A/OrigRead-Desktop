import {
  mergeSyncCoverage, toSyncOperationEnvelope, type SyncCoverage, type SyncEndpointSession, type SyncOperationBatchResult,
  type SyncOperationEnvelope
} from '../../shared/sync-protocol'
import type { DesktopOperationBuilder } from './sync-operation-builder'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { SessionBlobs } from './sync-session-blobs'
import type { SessionAuth } from './sync-session-auth'
import type { RoundProgress } from './sync-session-progress'
import { laneIsEnabled, type RoundLimits, type SessionScope } from './sync-session-scope'
import { requireExportableOperation } from './sync-config-export'

interface PushDependencies {
  runtime: SyncRuntimeRepository
  builder: DesktopOperationBuilder
  signer: DesktopSyncOperationSigner
  auth: Pick<SessionAuth, 'exchange' | 'checkpoint'>
  progress: Pick<RoundProgress, 'continueLater' | 'stage' | 'pushed' | 'moreWork'>
  scope: Pick<SessionScope, 'policy' | 'coverage' | 'historyVersion'>
  session: Pick<SyncEndpointSession, 'pushOperations'>
  blobs: Pick<SessionBlobs, 'waitingForRelayBody' | 'operations'>
}

/** 回执必须与原批次一一对应，不能把重复 ID 当成缺失操作或把稀疏 ACK 当作连续前缀。 */
export function confirmedBatch(ids: readonly string[], result: SyncOperationBatchResult): string[] {
  const expected = new Set(ids)
  const receipts = [...result.acceptedOperationIds, ...result.duplicateOperationIds]
  if (receipts.some(id => !expected.has(id))) throw new Error('Remote acknowledged an operation outside the batch')
  if (new Set(receipts).size !== receipts.length) throw new Error('Remote acknowledged an operation more than once')
  if (result.rejected.length || expected.size !== receipts.length) {
    throw new Error('Remote did not durably acknowledge the complete batch')
  }
  return receipts
}

/** 每次补推独立拍下已签名上界；ACK 集合仅属于这次历史，回退重推不会漏掉旧记录。 */
export class SessionPush {
  private readonly acknowledged = new Set<string>()
  /** 只保留每条阻塞序列的首个缺件操作 ID，不把中继缺件混入入站激活条件。 */
  private readonly relayGaps = new Map<string, string>()
  private history: number
  private received: SyncCoverage

  constructor(private readonly deps: PushDependencies,
    private readonly round: { space: string; now: number; limits: RoundLimits }) {
    this.history = deps.scope.historyVersion
    this.received = deps.scope.coverage.received
  }

  /** 先完成 Outbox 构建与签名，再固定本轮上界；预算耗尽后交给下一轮。 */
  async send(): Promise<void> {
    const { auth, progress } = this.deps
    this.prepare()
    await auth.checkpoint()
    const target = this.signedTarget()
    this.updateHistory()
    const previous = this.acknowledged.size
    this.relayGaps.clear()
    // 临时阻塞仅属于此次推送，不能写回真实覆盖向量或跨轮继承。
    const ready = (record: SyncOperationRecord): boolean => {
      const writer = JSON.stringify([record.replicationLaneId, record.actorIncarnationId])
      if (this.relayGaps.has(writer)) return false
      if (!this.deps.blobs.waitingForRelayBody(record)) return true
      this.relayGaps.set(writer, record.operationId)
      return false
    }
    for (let batch = 0; ; batch++) {
      const records = this.batch(target, ready)
      if (!records.length) break
      if (batch >= this.round.limits.maxBatches) {
        progress.continueLater()
        break
      }
      const result = await this.transmit(records)
      const receipts = confirmedBatch(records.map(record => record.operationId), result)
      for (const id of receipts) this.acknowledged.add(id)
      progress.pushed(receipts)
      this.received = result.coverage.received
      await progress.stage('SYNCING_OPERATIONS')
    }
    // 对端 OWNER 可能在接收本批后推进了稳定前缀。
    if (this.acknowledged.size !== previous) await auth.exchange()
  }

  /** 在入站激活和补件后重看缺口。只在确有可发送的进展时唤醒下一轮，持续缺件显式报告。 */
  finishRelays(): void {
    const { progress, runtime, blobs } = this.deps
    if (!this.relayGaps.size || progress.moreWork) return
    for (const id of this.relayGaps.values()) {
      const record = runtime.findOperation(id)
      if (record && !blobs.waitingForRelayBody(record)) {
        progress.continueLater()
        return
      }
    }
    throw new Error('Relay body still unavailable after refill: ' + [...this.relayGaps.values()].join(', '))
  }

  /** 同历史补推沿用批次确认的连续覆盖和稀疏 ID，不能让旧协商向量复活已发送记录。 */
  private updateHistory(): void {
    const { scope } = this.deps
    if (this.history !== scope.historyVersion) {
      this.history = scope.historyVersion
      this.acknowledged.clear()
      this.received = scope.coverage.received
      return
    }
    this.received = mergeSyncCoverage(this.received, scope.coverage.received)
  }

  /** 不因暂停域位于队首而阻止后面可传输的日志完成签名。 */
  private prepare(): void {
    const { runtime, builder, signer, progress } = this.deps
    const { space, now, limits } = this.round
    for (let batch = 0; runtime.outbox.listPendingOutbox(space, 1).length ||
      runtime.listOperationsByStatus(space, 'AWAITING_SIGNATURE', 1).length; batch++) {
      if (batch >= limits.maxBatches) {
        progress.continueLater()
        return
      }
      builder.buildPending(space, limits.maxOperations, now)
      signer.signPending(space, limits.maxOperations, now)
    }
  }

  /** 上界不是连续前缀，不能用来代替 Received；已签名日志仍可向缺失该 Genesis 的端点中继。 */
  private signedTarget(): SyncCoverage {
    const target: SyncCoverage = {}
    const rows = this.deps.runtime.databaseHandle().prepare(`SELECT replication_lane_id,actor_incarnation_id,MAX(sequence) AS sequence
      FROM sync_operation_log WHERE sync_space_id=? AND build_status='SIGNED'
      GROUP BY replication_lane_id,actor_incarnation_id`).all(this.round.space)
    for (const row of rows) {
      const lane = String(row.replication_lane_id)
      target[lane] ??= {}
      target[lane]![String(row.actor_incarnation_id)] = Number(row.sequence)
    }
    return target
  }

  /** 仓库按域、作者、序号排序。缺件只阻塞同作者同域后缀，扫描仍继续寻找其他可发送记录。 */
  private batch(target: SyncCoverage, ready: (operation: SyncOperationRecord) => boolean): SyncOperationEnvelope[] {
    const { runtime, scope } = this.deps
    return runtime.listPushableOperations(this.round.space, this.received, {
      limit: this.round.limits.maxOperations,
      include: operation => {
        const { replicationLaneId: lane, actorIncarnationId: actor, sequence, operationId } = operation
        if (!laneIsEnabled(scope.policy, lane) || this.acknowledged.has(operationId)) return false
        if (sequence > (target[lane]?.[actor] ?? 0)) return false
        return ready(operation)
      }
    }).map(record => toSyncOperationEnvelope(record))
  }

  /** 配置出口验证和必需附件上传均须先于远端日志提交。 */
  private async transmit(records: SyncOperationEnvelope[]): Promise<SyncOperationBatchResult> {
    for (const record of records) requireExportableOperation(record)
    await this.deps.blobs.operations('send', records)
    await this.deps.progress.stage('SYNCING_OPERATIONS')
    return this.deps.session.pushOperations(records)
  }
}
