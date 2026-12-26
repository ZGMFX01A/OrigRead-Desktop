import { coverageDominates, mergeSyncCoverage, type SyncCoverage, type SyncCoverageVector } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { dependenciesSatisfied } from './sync-apply-dependencies'
import { persistRecoveryCapsule } from './sync-legacy-recovery-capsule'
import { selectedCoverage } from './sync-snapshot-selection'
import { type InstallRepositories, type LegacyInstall, SyncLocalRecoverySnapshotRequiredError, SyncRebaseUnsafeError } from './sync-snapshot-install-model'
import { initialTailProgress, restoreInstallCoverage } from './sync-snapshot-install-coverage'

interface Tail {
  readonly previous: SyncCoverageVector
  readonly operations: readonly SyncOperationRecord[]
}

/** 已压缩历史无法重放时保留独立恢复信号；未构建的操作则必须先构建和签名。 */
export function prepareLegacyTail(deps: InstallRepositories, input: LegacyInstall, interrupted?: Tail): Tail {
  const { database, runtime, state } = deps
  const { syncSpaceId, selected, bundle } = input
  const current = state.getCoverage(syncSpaceId)
  const previous = interrupted ? mergePrevious(current, interrupted.previous) : current
  const pendingOutboxIds = database.prepare(`SELECT outbox_id FROM sync_outbox
    WHERE sync_space_id=? AND status='PENDING_BUILD' AND genesis_included_at IS NULL`)
    .all(syncSpaceId).map(row => String(row.outbox_id))
  if (pendingOutboxIds.length) {
    persistRecoveryCapsule(deps, input, { previous, pendingOutboxIds, reason: 'PENDING_OUTBOX_REQUIRES_PREPARATION' })
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: local Outbox must be built and signed before Snapshot rebase')
  }
  if (!coverageDominates(bundle.coverage, selectedCoverage(previous.stableGc, selected))) {
    persistRecoveryCapsule(deps, input, { previous, reason: 'LOCAL_RECOVERY_SNAPSHOT_REQUIRED' })
    throw new SyncLocalRecoverySnapshotRequiredError('LOCAL_RECOVERY_REQUIRED: target Snapshot is behind locally compacted stable history')
  }
  const retained = runtime.listPushableOperations(syncSpaceId, bundle.coverage, {
    limit: Number.MAX_SAFE_INTEGER, include: operation => selected.has(operation.replicationLaneId)
  })
  // 重取当前有效日志以包含崩溃后新增的操作，同时不得丢失旧胶囊仍要求重放的签名历史。
  if (interrupted) requireOriginalTail(interrupted.operations, retained)
  requireContinuousTail(input, previous.retained, retained)
  if (retained.length) persistRecoveryCapsule(deps, input, { previous, reason: 'REBASE_PREPARE_RETAINED_TAIL' })
  return { previous, operations: appliedTail(deps, retained) }
}

/** 旧基线可能已经重置 Applied，因此原胶囊与当前前缀必须同时保留。 */
function mergePrevious(current: SyncCoverageVector, old: SyncCoverageVector): SyncCoverageVector {
  return { snapshot: current.snapshot, received: mergeSyncCoverage(current.received, old.received),
    applied: mergeSyncCoverage(current.applied, old.applied), retained: mergeSyncCoverage(current.retained, old.retained),
    stableGc: mergeSyncCoverage(current.stableGc, old.stableGc) }
}

/** 断点续装只允许继续重放仍在有效日志中的原签名操作。 */
function requireOriginalTail(original: readonly SyncOperationRecord[], retained: readonly SyncOperationRecord[]): void {
  const ids = new Set(retained.map(row => row.operationId))
  if (original.some(row => !ids.has(row.operationId))) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: recovery tail operation is missing')
  }
}

/** 老版本已提交基线但尚未激活时，沿用原胶囊的覆盖度而非当前重基后的前缀。 */
export function resumeLegacyTail(deps: InstallRepositories, input: LegacyInstall): Tail | undefined {
  const capsule = deps.database.prepare(`SELECT coverage_json,operation_ids_json
    FROM sync_recovery_capsule WHERE sync_space_id=? AND target_snapshot_bundle_id=?
      AND reason='REBASE_PREPARE_RETAINED_TAIL' ORDER BY created_at DESC LIMIT 1`)
    .get(input.syncSpaceId, input.snapshotBundleId)
  if (!capsule) return
  const ids = JSON.parse(String(capsule.operation_ids_json)) as string[]
  const retained: SyncOperationRecord[] = []
  for (const operation of deps.runtime.recoveryOperations(input.syncSpaceId, ids)) {
    if (!operation) throw new SyncRebaseUnsafeError('REBASE_UNSAFE: recovery tail operation is missing')
    if (input.selected.has(operation.replicationLaneId)) retained.push(operation)
  }
  return { previous: JSON.parse(String(capsule.coverage_json)), operations: appliedTail(deps, retained) }
}

/** 本机已签名日志没有 Inbox，远端待决操作只保留，不提前改变业务行。 */
function appliedTail(deps: InstallRepositories, operations: SyncOperationRecord[]): SyncOperationRecord[] {
  if (!operations.length) return []
  const rows = deps.database.prepare(`SELECT operation_id FROM sync_inbox_operation
    WHERE operation_id IN (SELECT value FROM json_each(?)) AND state<>'APPLIED'`)
    .all(JSON.stringify(operations.map(op => op.operationId)))
  const pending = new Set(rows.map(row => String(row.operation_id)))
  return operations.filter(op => !pending.has(op.operationId))
}

/** 日志仓库已按域、actor、序号排序，单次遍历即可核验连续性和可重建上界。 */
function requireContinuousTail(input: LegacyInstall, retained: SyncCoverage, operations: SyncOperationRecord[]): void {
  const end: SyncCoverage = {}
  const coverage = input.bundle.coverage
  for (const op of operations) {
    const { replicationLaneId: lane, actorIncarnationId: actor, sequence } = op
    const expected = (end[lane]?.[actor] ?? coverage[lane]?.[actor] ?? 0) + 1
    if (sequence !== expected) {
      throw new SyncRebaseUnsafeError(`REBASE_UNSAFE: retained Operation gap for ${lane}/${actor}; expected ${expected}, got ${sequence}`)
    }
    end[lane] ??= {}
    end[lane]![actor] = sequence
  }
  requireRetainedPrefixes(input, end, retained)
}

/** 没有剩余操作的流也必须由目标基线覆盖，不能把日志缺口当作空尾部。 */
function requireRetainedPrefixes(input: LegacyInstall, end: SyncCoverage, retained: SyncCoverage): void {
  const coverage = input.bundle.coverage
  for (const lane of input.selected) {
    for (const [actor, prefix] of Object.entries(retained[lane] ?? {})) {
      if ((end[lane]?.[actor] ?? coverage[lane]?.[actor] ?? 0) < prefix) {
        throw new SyncRebaseUnsafeError(`REBASE_UNSAFE: local retained coverage ${lane}/${actor}=${prefix} is not reconstructable from retained Operations`)
      }
    }
  }
}

/** 历史本机空 UPSERT 只推进序号，不代表远端可以丢弃一条真实业务操作。 */
function emptyLocalUpsert(op: SyncOperationRecord, localDevice: string | undefined): boolean {
  if (!localDevice || op.authorDeviceId !== localDevice || op.operationType !== 'UPSERT') return false
  const { fields } = JSON.parse(op.payloadJson) as { fields?: unknown }
  return fields != null && typeof fields === 'object' && !Array.isArray(fields) && !Object.keys(fields).length
}

/** 仅将依赖未满足的操作留到下一轮，避免对每个已应用项 splice 整个尾部数组。 */
export function replayLegacyTail(deps: InstallRepositories, input: LegacyInstall, tail: Tail): void {
  const { businessApplier } = deps
  let remaining = tail.operations
  const progress = initialTailProgress(input.selected, input.bundle.coverage, tail.previous.applied)
  const device = deps.runtime.findDeviceIdentity()?.deviceId
  while (remaining.length) {
    if (!businessApplier) throw new SyncRebaseUnsafeError('REBASE_UNSAFE: business projection is unavailable for retained-tail replay')
    const deferred: SyncOperationRecord[] = []
    for (const op of remaining) {
      const { replicationLaneId: lane, actorIncarnationId: actor } = op
      if (op.sequence !== (progress[lane]?.[actor] ?? 0) + 1 || !dependenciesSatisfied(op.dependencyDotsJson, progress)) {
        deferred.push(op)
        continue
      }
      if (!emptyLocalUpsert(op, device)) businessApplier.apply(op)
      progress[lane] ??= {}
      progress[lane]![actor] = op.sequence
    }
    if (deferred.length === remaining.length) {
      const blocked = deferred[0]!
      throw new SyncRebaseUnsafeError(
        `REBASE_UNSAFE: retained tail cannot be causally replayed at ${blocked.replicationLaneId}/${blocked.actorIncarnationId}/${blocked.sequence}`)
    }
    remaining = deferred
  }
  restoreInstallCoverage(deps.state, input, tail.previous)
}
