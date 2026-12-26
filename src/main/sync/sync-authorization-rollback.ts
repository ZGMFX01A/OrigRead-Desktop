import type { ApplyContext, SyncApplyHandler } from './sync-pending-projection'
import type { RevocationCut, SyncFieldVersionRecord, SyncInboxRecord, SyncStateRepository } from './sync-state-repository'

export interface SyncRevocationRollbackResult {
  revokedOperationIds: string[]
  rolledBackFields: string[]
}

type Dot = Pick<SyncInboxRecord, 'actorIncarnationId' | 'replicationLaneId' | 'sequence'>

/** 成员撤销与换届都先固定所有受影响字段，再一次性排除整个尾段，避免重裁选中同批撤销项。 */
export function rollbackAuthorization(context: ApplyContext, cut: RevocationCut,
  scope: { space: string; now: number }): SyncRevocationRollbackResult {
  const { runtime, state, handler } = context
  const { space, now } = scope
  return runtime.writeTransaction(() => {
    const operations = state.provisionalEffects(space, cut)
    if (!operations.length) return { revokedOperationIds: [], rolledBackFields: [] }
    const revokedOperationIds = operations.map(op => op.operationId)
    const fields = state.fields.affectedByRevocation(space, revokedOperationIds)
    const sources = new Set(fields.map(field => field.sourceOperationId))
    for (const op of operations) {
      if (!sources.has(op.operationId) && op.operationType !== 'FIELD_SET') {
        throw new Error('REBASE_UNSAFE: ' + op.operationType + ' has no reconstructable field provenance')
      }
      state.markRevoked(op.operationId, now)
    }
    restoreFields(handler, fields, revokedOperationIds)
    rebuildPrefixes(state, operations, scope)
    const rolledBackFields = fields.map(field => `${field.entityType}:${field.entitySyncId}:${field.fieldId}`)
    return { revokedOperationIds, rolledBackFields }
  })
}

/** 直接拒绝只修复旧库前缀；已物化后再撤销的记录还须恢复字段和业务行。 */
export function resumeRejectedEffects({ runtime, state, handler }: ApplyContext, space: string, now: number): void {
  const rejected = state.rejectedForRecovery(space)
  if (!rejected.length) return
  const revoked = rejected.filter(row => row.authorizationState === 'REVOKED').map(row => row.operationId)
  runtime.writeTransaction(() => {
    if (revoked.length) restoreFields(handler, state.fields.bySources(space, revoked), revoked)
    rebuildPrefixes(state, rejected, { space, now })
  })
}

/** 撤销必须由能恢复字段版本的真实业务处理器完成，不能仅标记日志终态。 */
function restoreFields(handler: SyncApplyHandler, fields: readonly SyncFieldVersionRecord[], revoked: readonly string[]): void {
  if (!handler.rollbackFields) throw new Error('REBASE_UNSAFE: rollback handler is unavailable')
  if (fields.length) handler.rollbackFields(fields, new Set(revoked))
}

/** 同一作者、通道取最早拒绝点，不能把网络到达顺序当作序号顺序。 */
function rebuildPrefixes(state: SyncStateRepository, effects: readonly Dot[], scope: { space: string; now: number }): void {
  const writers = new Map<string, { lane: string; actor: string; first: number }>()
  for (const { replicationLaneId: lane, actorIncarnationId: actor, sequence } of effects) {
    const key = JSON.stringify([lane, actor])
    const prior = writers.get(key)
    if (!prior || sequence < prior.first) writers.set(key, { lane, actor, first: sequence })
  }
  for (const { lane, actor, first } of writers.values()) {
    state.recalculateAppliedCoverage({ space: scope.space, lane, actor }, first, scope.now)
  }
}
