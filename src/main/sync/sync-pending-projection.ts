import type { SyncBlobUploadReservation, SyncCoverage } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { actorIsolated } from './sync-actor-integrity'
import { readSnapshotInstallReady } from './sync-snapshot-install-journal'
import { dependenciesSatisfied } from './sync-apply-dependencies'
import { authorizeOperation, checkpointFor } from './sync-operation-authorization'
import { recoverLegacyJoin, type MissingParent } from './sync-legacy-join'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncFieldVersionRecord, SyncInboxRecord, SyncStateRepository } from './sync-state-repository'

/** 已支持的操作及载荷版本；新版保持待处理，不能越过未知语义推进 Applied。 */
const PROJECTABLE_SCHEMA = 1
/** 当前稳定业务投影可执行的变更类型。 */
const PROJECTABLE_TYPES = new Set(['UPSERT', 'FIELD_SET', 'RELATION_SET', 'GLOBAL_DELETE'])

export interface SyncApplyHandler {
  apply(operation: SyncOperationRecord): void
  canApplyProvisionally?(operation: SyncOperationRecord): boolean
  rollbackFields?(fields: readonly SyncFieldVersionRecord[], revoked: ReadonlySet<string>): void
}

export interface ApplyContext {
  readonly runtime: SyncRuntimeRepository
  readonly state: SyncStateRepository
  readonly handler: SyncApplyHandler
}

export class SyncApplyDeferredError extends Error {
  constructor(message: string, readonly missingParent?: MissingParent) {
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

type Projection = 'APPLIED' | 'DEFERRED' | 'FAILED' | 'REJECTED' | 'STALE' | SyncBlobUploadReservation | string[]

/** 本机变更在 Builder 之前已经物化，依赖既可由已应用操作满足，也可由本机已提交序列满足。 */
function ready(runtime: SyncRuntimeRepository, operation: SyncOperationRecord): boolean {
  const { dependencyDotsJson, syncSpaceId } = operation
  if (dependencyDotsJson === '[]') return true
  const known: SyncCoverage = {}
  for (const row of runtime.listAppliedFrontiers(syncSpaceId)) {
    const lane: Record<string, number> = known[row.replicationLaneId] ??= {}
    lane[row.actorIncarnationId] = row.appliedPrefix
  }
  for (const row of runtime.outbox.listWriterStates(syncSpaceId)) {
    const lane: Record<string, number> = known[row.replicationLaneId] ??= {}
    lane[row.actorIncarnationId] = Math.max(lane[row.actorIncarnationId] ?? 0, row.lastSequence)
  }
  return dependenciesSatisfied(dependencyDotsJson, known)
}

/** 本机变更在产生日志前已提交；回显或旧收件恢复只登记完成状态。 */
export function confirmLocalOperation({ runtime, state }: Pick<ApplyContext, 'runtime' | 'state'>, operation: SyncOperationRecord, now: number): void {
  const proof = checkpointFor(runtime.listAuthObjects(operation.syncSpaceId), operation)
  if (proof) state.markAuthorizationStable(operation.operationId, proof)
  state.markApplied(operation.operationId, now)
}

/** 常规待办逐条提交；另一连接已经处理的分页旧行不再执行投影。 */
export function projectPending(context: ApplyContext, inbox: SyncInboxRecord, now: number): Projection {
  const { runtime, state } = context
  let projecting = false
  try {
    return runtime.writeTransaction<Projection>(() => {
      const { operationId, syncSpaceId: space, replicationLaneId: lane, actorIncarnationId: actor } = inbox
      if (state.findInboxState(operationId) !== 'PENDING') return 'STALE'
      if (actorIsolated(runtime.databaseHandle(), { space, actor })) return 'DEFERRED'
      const processed = state.processedPrefix(space, lane, actor)
      const operation = runtime.findOperation(operationId)
      if (!operation) return 'DEFERRED'
      if (operation.authorDeviceId === runtime.findDeviceIdentity()?.deviceId) {
        confirmLocalOperation(context, operation, now)
        return 'APPLIED'
      }
      if (!canProjectSequence(context, inbox, processed) || !ready(runtime, operation)) return 'DEFERRED'
      projecting = true
      return projectRemote(context, operation, now)
    })
  } catch (error) {
    // 收件查询、写锁和本机确认故障直接上抛；只有实际进入远端投影后才写入业务错误。
    if (!projecting) throw error
    return afterRollback(context, inbox, { error, now })
  }
}

/** 首次云拉取可能先收日志、后安装创世基线。安装使游标前移，但先前待决的原件仍要逐条鉴权、投影。 */
function canProjectSequence({ runtime, state }: ApplyContext, row: SyncInboxRecord, processed: number): boolean {
  if (row.sequence === processed + 1) return true
  if (row.sequence > processed || runtime.findBindingBySpace(row.syncSpaceId)?.lifecycleState !== 'STAGING') return false
  const installed = readSnapshotInstallReady(runtime.databaseHandle(), row.syncSpaceId)
  if (!installed?.installedLanes.includes(row.replicationLaneId)) return false
  const snapshot = state.getCoverageByKind(row.syncSpaceId, 'snapshot')
  return row.sequence <= (snapshot[row.replicationLaneId]?.[row.actorIncarnationId] ?? 0)
}

/** 首次投影已完整回滚；只有实际缺少父行时才检查旧版入组的反序段。 */
function afterRollback(context: ApplyContext, inbox: SyncInboxRecord, input: { error: unknown; now: number }): Projection {
  const { error, now } = input
  if (error instanceof SyncApplyDeferredError && error.missingParent) {
    try {
      const ids = recoverLegacyJoin(context, inbox, { now, parent: error.missingParent })
      if (ids) return ids
    } catch (failure) {
      // 同段任一业务失败会回滚整段，仍以阻塞前缀的头部记录诊断。
      return recordFailure(context.state, inbox.operationId, failure)
    }
  }
  return recordFailure(context.state, inbox.operationId, error)
}

/** 已回滚的远端投影单独登记错误，只有显式延期的操作可以等待后续会话。 */
function recordFailure(state: SyncStateRepository, operationId: string, error: unknown): Projection {
  state.markApplyFailure(operationId, error instanceof Error ? error.message : String(error))
  return error instanceof SyncApplyDeferredError ? 'DEFERRED' : 'FAILED'
}

/** 入站后可能发生撤销或任期切换。业务写入前在同一事务内重判，拒绝只完成处理，不算应用成功。 */
function projectRemote(context: ApplyContext, operation: SyncOperationRecord, now: number): Projection {
  const { runtime, state, handler } = context
  const { syncSpaceId, operationId } = operation
  if (runtime.findBindingBySpace(syncSpaceId)?.lifecycleState === 'GENESIS_CAPTURING') {
    throw new SyncApplyDeferredError('Genesis fixed-view capture is in progress; remote Apply is deferred')
  }
  const { rejection, checkpointId } = authorizeOperation(runtime.listAuthObjects(syncSpaceId), operation)
  if (rejection) {
    state.markRejected(operationId, { reason: rejection, digest: `rejected:${operationId}:${rejection}` }, now)
    return 'REJECTED'
  }
  if (operation.schemaVersion !== PROJECTABLE_SCHEMA || operation.payloadSchemaVersion !== PROJECTABLE_SCHEMA ||
    !PROJECTABLE_TYPES.has(operation.operationType)) {
    throw new SyncApplyDeferredError('Unsupported operation schema; retained for a compatible client')
  }
  if (!checkpointId && !handler.canApplyProvisionally?.(operation)) {
    throw new SyncApplyDeferredError('AUTH_PROVISIONAL: effect requires AuthStabilityCheckpoint before materialization')
  }
  if (checkpointId) state.markAuthorizationStable(operationId, checkpointId)
  const missing = materialize(context, operation)
  if (missing) return missing
  state.markApplied(operationId, now)
  return 'APPLIED'
}

/** 文章投影用保存点撤销半成品，在外层写锁内登记缺件；原始操作保持 PENDING。 */
function materialize({ runtime, state, handler }: ApplyContext, operation: SyncOperationRecord): SyncBlobUploadReservation | undefined {
  if (operation.entityType !== 'article') {
    handler.apply(operation)
    return
  }
  try {
    runtime.transaction(() => handler.apply(operation))
  } catch (error) {
    // 只有胜者正文缺件才隐藏旧正文，其他错误必须回滚整个操作。
    if (!(error instanceof PendingArticleBody)) throw error
    error.suspend()
    state.markApplyFailure(operation.operationId, error.message)
    return error.request
  }
}
