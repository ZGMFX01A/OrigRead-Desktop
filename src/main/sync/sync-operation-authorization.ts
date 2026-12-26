import { normalizeSyncCoverage, type SyncAuthProtocolObject, type SyncCoverage } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'

type History = readonly SyncAuthProtocolObject[]
type Operation = Pick<SyncOperationRecord, 'authEpoch' | 'authGrantId' | 'authorDeviceId' |
  'actorIncarnationId' | 'replicationLaneId' | 'sequence'>

export class SyncApplyRejection extends Error {
  constructor(readonly code: 'AUTH_FAILED' | 'DOT_COLLISION', message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

export interface OperationAuthorization {
  readonly checkpointId: string | null
  readonly rejection: 'AUTH_REVOKED' | 'AUTH_EPOCH_CUT' | null
}

/** 配对只提供验签锚点；只有这四种对象可以赋予设备写权限。 */
export function grantDevice(entry: SyncAuthProtocolObject): string | null | undefined {
  if (entry.objectType === 'SPACE_ROOT') return entry.ownerDeviceId
  if (['MEMBER_GRANT', 'OWNER_TRANSFER', 'OWNER_RECOVERY'].includes(entry.objectType)) return entry.targetDeviceId
  return null
}

/** 接纳新证明与重读已落库证明共用覆盖校验；非法切点不能静默退回旧证明。 */
export function checkpointCoverage(proof: SyncAuthProtocolObject): SyncCoverage {
  const payload = JSON.parse(proof.payloadJson) as Record<string, unknown>
  if (payload?.acceptedPrefixByActorLane == null) {
    throw new Error('AUTH_FAILED: checkpoint acceptedPrefixByActorLane is missing')
  }
  try {
    return normalizeSyncCoverage(payload.acceptedPrefixByActorLane)
  } catch (cause) {
    // 非法前缀必须中止整批授权，保留具体通道和作者的诊断信息。
    throw new Error(`AUTH_FAILED: invalid checkpoint: ${cause}`, { cause })
  }
}

/** 只有该次授权之后的证明才能稳定其操作；同一账本的稳定覆盖单调不减。 */
function latestProof(history: History, after = -1): SyncAuthProtocolObject | undefined {
  for (let index = history.length - 1; index > after; index--) {
    const entry = history[index]!
    if (entry.objectType === 'AUTH_STABILITY_CHECKPOINT') return entry
  }
  return undefined
}

/** 签发与验收都以最后一份已入账的稳定证明为下限。 */
export function latestStabilityCoverage(history: History): SyncCoverage {
  const proof = latestProof(history)
  return proof ? checkpointCoverage(proof) : {}
}

/** 以单个 Dot 判断，不能把同一设备其他作者或通道的前缀算作当前授权。 */
function covered(operation: Operation, coverage: SyncCoverage | null | undefined): boolean {
  return operation.sequence <= (coverage?.[operation.replicationLaneId]?.[operation.actorIncarnationId] ?? 0)
}

/** 本机回显只补齐已知操作的稳定证明，旧日志没有 grant 时不捏造前缀。 */
export function checkpointFor(history: History, operation: Operation,
  grantIndex = history.findIndex(entry => entry.authObjectId === operation.authGrantId)): string | null {
  if (grantIndex < 0) return null
  const proof = latestProof(history, grantIndex)
  return proof && covered(operation, checkpointCoverage(proof)) ? proof.authObjectId : null
}

/** 单次裁决只读同一份有序历史；重新授权不会使旧 grant 已撤销的尾段复活。 */
export function authorizeOperation(history: History, operation: Operation): OperationAuthorization {
  const head = history.at(-1)
  if (!head) throw new SyncApplyRejection('AUTH_FAILED', 'Verified AUTH ledger is required')
  if (operation.authEpoch == null || operation.authEpoch > head.authEpoch) {
    throw new SyncApplyRejection('AUTH_FAILED', 'Missing or unknown auth epoch')
  }
  const index = history.findIndex(entry => entry.authObjectId === operation.authGrantId)
  const grant = history[index]
  if (!grant || grant.authEpoch > operation.authEpoch || grantDevice(grant) !== operation.authorDeviceId) {
    throw new SyncApplyRejection('AUTH_FAILED', 'Invalid author grant')
  }
  const checkpointId = checkpointFor(history, operation, index)
  for (let position = index + 1; position < history.length; position++) {
    const rejection = cutRejection(history[position]!, operation, checkpointId)
    if (rejection) return { rejection, checkpointId }
  }
  return { checkpointId, rejection: null }
}

/** 稳定证明可保护成员撤销前缀，跨任期则必须满足交接时签署的最终切点。 */
function cutRejection(entry: SyncAuthProtocolObject, operation: Operation,
  checkpointId: string | null): OperationAuthorization['rejection'] {
  if (entry.objectType === 'MEMBER_REVOKE' && entry.targetDeviceId === operation.authorDeviceId &&
    !checkpointId && !covered(operation, entry.revokeCutoffByActorLane)) return 'AUTH_REVOKED'
  if (['OWNER_TRANSFER', 'OWNER_RECOVERY'].includes(entry.objectType) && entry.authEpoch > operation.authEpoch! &&
    !covered(operation, entry.previousEpochFinalAcceptedPrefixByActorLane)) return 'AUTH_EPOCH_CUT'
  return null
}
