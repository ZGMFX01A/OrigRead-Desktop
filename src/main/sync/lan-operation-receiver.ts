import type { SyncOperationBatchResult, SyncOperationEnvelope, SyncPolicyByLane } from '../../shared/sync-protocol'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import type { DesktopAuthLedgerService } from './sync-auth-ledger'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import type { SyncStateRepository } from './sync-state-repository'

/** 与 LAN 握手协商一致的操作批量。 */
export const LAN_BATCH_SIZE = 500

interface Batch { space: string; policy: SyncPolicyByLane; operations: SyncOperationEnvelope[] }
interface Receiver {
  state: SyncStateRepository
  apply: SyncApplyCoordinator
  ledger: DesktopAuthLedgerService
  signer: DesktopSyncOperationSigner
  changed?: (space: string) => void
}

/** 空间及通道准入在验签前完成，拒绝项不能参与本轮覆盖。 */
function admit({ space, policy, operations }: Batch) {
  const accepted: SyncOperationEnvelope[] = []
  const rejected: SyncOperationBatchResult['rejected'] = []
  for (const operation of operations) {
    const operationId = operation.operationId ?? null
    const lane = policy[operation.replicationLaneId]
    if (operation.syncSpaceId !== space) {
      rejected.push({ operationId, code: 'SPACE_MISMATCH', message: 'Operation Sync Space does not match endpoint' })
    } else if (lane === 'PAUSED' || lane === 'LOCAL_PURGE' || lane === 'UNSUPPORTED') {
      rejected.push({ operationId, code: 'PAUSED_LANE', message: `Replication lane ${operation.replicationLaneId} is not enabled` })
    } else {
      accepted.push(operation)
    }
  }
  return { accepted, rejected }
}

/** 先持久接收，再由 OWNER 为已验证的连续前缀签名；回执不能替代授权。 */
export function receiveLanOperations(batch: Batch, receiver: Receiver): SyncOperationBatchResult {
  const { space, policy } = batch
  const { state, apply, ledger, signer } = receiver
  const { accepted, rejected } = admit(batch)
  const report = apply.ingest(accepted, {
    resolvePeerKey: (spaceId, device) => {
      const peer = state.findPeer(spaceId, device)
      return peer ? { publicKeySpkiBase64: peer.publicKeySpkiBase64, status: peer.status, authEpoch: peer.authEpoch } : null
    }
  })
  ledger.issueStabilityCheckpoint(space, signer)
  // 无可应用的操作即结束，依赖尚未满足的记录留给后续会话。
  while (true) {
    const result = apply.applyPending(space, { limit: LAN_BATCH_SIZE, policyByLane: policy })
    if (result.appliedOperationIds.length) receiver.changed?.(space)
    if (result.failedOperationIds.length) throw new Error(`Sync business application failed: ${result.failedOperationIds.join(',')}`)
    if (!result.appliedOperationIds.length) break
  }
  return {
    acceptedOperationIds: report.acceptedOperationIds,
    duplicateOperationIds: report.duplicateOperationIds,
    rejected: [...rejected, ...report.rejected],
    coverage: state.getCoverage(space)
  }
}
