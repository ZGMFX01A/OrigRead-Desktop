import type { SyncDiagnostic, SyncPeerCapabilities, SyncPolicyByLane } from '../../shared/sync-protocol'
import type { SyncIngestOptions } from './sync-apply-coordinator'
import type { SyncSessionProgress } from './sync-run-history'

export interface SyncSessionRunOptions extends Omit<SyncIngestOptions, 'now'> {
  localPolicyByLane?: SyncPolicyByLane
  endpointId?: string
  localAccountId?: number
  allowStableGc?: boolean
  /** 持久端点可在 LAN 历史已压缩后首次加入。 */
  durableServer?: boolean
  automaticMaintenance?: boolean
  maxOperations?: number
  maxBatches?: number
  now?: number
  onProgress?: (progress: SyncSessionProgress) => Promise<void> | void
}

export interface SyncSessionRunResult {
  status?: 'COMPLETE' | 'MORE_WORK'
  maintenanceStatus?: 'UP_TO_DATE' | 'AUTH_STABILITY_PENDING'
  pushedOperationIds: string[]
  pulledOperationIds: string[]
  appliedOperationIds: string[]
  deferredOperationIds: string[]
  rejectedOperationIds: string[]
  diagnostics: SyncDiagnostic[]
  remotePolicyByLane: SyncPolicyByLane
  remoteCapabilities: SyncPeerCapabilities | null
  blobBytesSent: number
  blobBytesReceived: number
}


export type MaintenanceStatus = NonNullable<SyncSessionRunResult['maintenanceStatus']>

/** 阶段只追加自己的事实；仅结束时组装一次结果，避免阶段之间改写计数。 */
export class RoundProgress {
  private readonly facts = {
    pushedOperationIds: [] as string[], pulledOperationIds: [] as string[], appliedOperationIds: [] as string[],
    deferredOperationIds: [] as string[], rejectedOperationIds: [] as string[], diagnostics: [] as SyncDiagnostic[],
    blobBytesSent: 0, blobBytesReceived: 0
  }
  private pending = false

  constructor(private readonly remoteDeviceId: string, private readonly notify: SyncSessionRunOptions['onProgress']) {}

  get moreWork(): boolean { return this.pending }

  /** 批次预算用尽后，即使同轮还有其他阶段，也不得提前激活。 */
  continueLater(): void { this.pending = true }

  /** 每批回执先校验，再按真实接收次数入账（回退后的重传单独计）。 */
  pushed(ids: string[]): void { this.facts.pushedOperationIds.push(...ids) }

  /** 收到且范围已核实的操作独立于是否已投影。 */
  pulled(ids: string[]): void { this.facts.pulledOperationIds.push(...ids) }

  /** 记录领域应用器本批已完成与仍待依赖的操作。 */
  applied(batch: { appliedOperationIds: string[]; deferredOperationIds: string[] }): void {
    this.facts.appliedOperationIds.push(...batch.appliedOperationIds)
    this.facts.deferredOperationIds.push(...batch.deferredOperationIds)
  }

  /** 仅记录有具体操作身份的业务拒绝。 */
  rejected(id: string): void { this.facts.rejectedOperationIds.push(id) }

  /** 缺件与历史回退保留可定位的阶段信息。 */
  diagnose(...items: SyncDiagnostic[]): void { this.facts.diagnostics.push(...items) }

  /** 按实际发送块计量，不把已持久化前缀算作新流量。 */
  sent = (bytes: number): void => { this.facts.blobBytesSent += bytes }

  /** 按实际接收块计量。 */
  received = (bytes: number): void => { this.facts.blobBytesReceived += bytes }

  /** 运行历史写失败或取消直接终止协议，不能用空回调替代。 */
  async stage(stage: string): Promise<void> {
    const facts = this.facts
    await this.notify?.({
      stage, remoteDeviceId: this.remoteDeviceId,
      pushedOperations: facts.pushedOperationIds.length,
      pulledOperations: facts.pulledOperationIds.length,
      appliedOperations: facts.appliedOperationIds.length,
      rejectedOperations: facts.rejectedOperationIds.length,
      blobBytesSent: facts.blobBytesSent, blobBytesReceived: facts.blobBytesReceived
    })
  }

  /** 对外返回最后一次成功协商的范围及完整执行结果。 */
  result(remoteCapabilities: SyncPeerCapabilities, remotePolicyByLane: SyncPolicyByLane,
    maintenanceStatus: MaintenanceStatus): SyncSessionRunResult {
    return { ...this.facts, status: this.pending ? 'MORE_WORK' : 'COMPLETE',
      maintenanceStatus, remotePolicyByLane, remoteCapabilities }
  }
}
