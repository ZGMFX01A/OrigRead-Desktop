import {
  coveragePrefix, mergeSyncCoverage, toSyncOperationEnvelope,
  type SyncCoverage, type SyncCoverageVector, type SyncOperationEnvelope, type SyncPolicyByLane, type SyncRange
} from '../../shared/sync-protocol'
import { SYNC_REPLICATION_LANES, type SyncOperationRecord } from '../../shared/sync-runtime'
import { LAN_BATCH_SIZE } from './lan-operation-receiver'
import { CONFIG_TYPES, requireExportableOperation } from './sync-config-export'
import type { SyncLocalLanePolicy } from './sync-local-lane-policy'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'

/** 公告与实际取页检查同一组来源配置，不能对带签名的历史日志删字段后继续转发。 */
const RELAY_INSPECTION = { types: [...CONFIG_TYPES], check: requireExportableOperation }

interface RelayRequest {
  space: string
  policy: SyncLocalLanePolicy
  ranges?: SyncRange[]
}

interface RelayView {
  space: string
  coverage: SyncCoverageVector
  baseline: SyncCoverage
  visible(lane: string, actor: string): boolean
}

/** 只收窄拉取目标；对端靠真实 received 排除已送达日志，否则会向已隔离作者重复推送。 */
function visibleCoverage(source: SyncCoverageVector, visible: RelayView['visible']): SyncCoverageVector {
  const result: SyncCoverageVector = { received: source.received, applied: source.applied, retained: {}, snapshot: {}, stableGc: {} }
  for (const key of ['retained', 'snapshot', 'stableGc'] as const) {
    for (const [lane, actors] of Object.entries(source[key])) {
      const entries = Object.entries(actors).filter(([actor]) => visible(lane, actor))
      if (entries.length) result[key][lane] = Object.fromEntries(entries)
    }
  }
  return result
}

/** 仅 GET state 在基线之上公告可取的连续尾巴，单独的快照不产生 retained。 */
function advertisedCoverage(runtime: SyncRuntimeRepository, view: RelayView): SyncCoverageVector {
  const tails: SyncCoverage = {}
  for (const [lane, actors] of Object.entries(view.baseline)) {
    for (const [actor, baseline] of Object.entries(actors)) {
      const end = runtime.signedTail(view.space, { lane, actor, baseline }, RELAY_INSPECTION)
      if (end === baseline) continue
      tails[lane] ??= {}
      tails[lane]![actor] = end
    }
  }
  return { ...view.coverage, retained: mergeSyncCoverage(view.coverage.retained, tails) }
}

/** 序号唯一且升序；页内基线段末项位置不符，说明首项、中间或末尾缺失。不能越过本页 LIMIT。 */
function missingBaseline(range: SyncRange, rows: SyncOperationRecord[], page: { remaining: number; baseline: SyncCoverage }): boolean {
  const baseline = coveragePrefix(page.baseline, range.replicationLaneId, range.actorIncarnationId)
  const end = Math.min(range.toSequence, baseline, range.fromSequence + page.remaining - 1)
  return end >= range.fromSequence && rows[end - range.fromSequence]?.sequence !== end
}

/** 任一区间在本页需要基线时整页返回协议冲突，不让前一区间的成功掩盖缺口。 */
function operationPage(runtime: SyncRuntimeRepository, view: RelayView, ranges: SyncRange[]) {
  const operations = new Map<string, SyncOperationEnvelope>()
  for (const range of ranges) {
    if (!view.visible(range.replicationLaneId, range.actorIncarnationId)) continue
    const remaining = LAN_BATCH_SIZE - operations.size
    const rows = runtime.listRelayRange(view.space, range, remaining)
    if (missingBaseline(range, rows, { remaining, baseline: view.baseline })) {
      return { status: 409, body: { error: 'BASELINE_REQUIRED', message: 'Install the accepted snapshot before requesting its tail' } }
    }
    for (const row of rows) operations.set(row.operationId, toSyncOperationEnvelope(row))
    if (operations.size === LAN_BATCH_SIZE) break
  }
  // 整页优先报告基线缺口；确认可交付后再统一检查，受限配置不能无声丢失或部分发送。
  for (const record of operations.values()) requireExportableOperation(record)
  return { status: 200, body: { operations: [...operations.values()], coverage: view.coverage } }
}

/** 在同一 SQLite 读视图核对策略、隔离、基线与实际日志，避免 GC 在检查与取页之间切换历史。 */
export function readLanRelay(runtime: SyncRuntimeRepository, state: SyncStateRepository, request: RelayRequest) {
  return runtime.transaction(() => {
    const { space, ranges } = request
    const policyByLane: SyncPolicyByLane = Object.fromEntries(SYNC_REPLICATION_LANES.map(lane => [lane, 'ENABLED'] as const))
    Object.assign(policyByLane, request.policy.read(space))
    const isolated = runtime.isolatedActors(space)
    const visible = (lane: string, actor: string) => policyByLane[lane] === 'ENABLED' && !isolated.has(actor)
    const coverage = visibleCoverage(state.getCoverage(space), visible)
    const view = { space, coverage, visible, baseline: mergeSyncCoverage(coverage.snapshot, coverage.stableGc) }
    if (ranges !== undefined) return operationPage(runtime, view, ranges)
    return { status: 200, body: { coverage: advertisedCoverage(runtime, view), policyByLane } }
  })
}
