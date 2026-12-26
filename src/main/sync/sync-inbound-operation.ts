import type { SyncOperationEnvelope, SyncOperationBatchResult } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { confirmLocalOperation, type ApplyContext } from './sync-pending-projection'
import { actorIsolated, isolateActor } from './sync-actor-integrity'
import { canonicalJsonValue } from './sync-operation-canonicalizer'
import { authorizeOperation, SyncApplyRejection } from './sync-operation-authorization'
import {
  operationEnvelopeFromRecord, operationRecordFromWire, verifySyncOperationSignature, verifyValidatedOperationSignature
} from './sync-operation-wire'
import { decodeSnapshotSignature } from './sync-snapshot-signature-proof'
import type { SyncRuntimeRepository } from './sync-runtime-repository'

export interface SyncPeerKey {
  publicKeySpkiBase64: string
  status: 'ACTIVE' | 'REVOKED'
  authEpoch: number
}

export interface SyncIngestOptions {
  resolvePeerKey: (syncSpaceId: string, deviceId: string) => SyncPeerKey | null
  now?: number
}

type Stores = Pick<ApplyContext, 'runtime' | 'state'>
type Receipt = 'ACCEPTED' | 'DUPLICATE' | SyncOperationBatchResult['rejected'][number]

/** 本机构建状态与时间戳不参与重放比较；原始业务字段、摘要和作者签名必须逐一相同。 */
const IMMUTABLE_FIELDS = [
  'operationId', 'syncSpaceId', 'authorDeviceId', 'actorIncarnationId', 'replicationLaneId', 'sequence',
  'logicalClock', 'causalContextJson', 'dependencyDotsJson', 'entityType', 'entitySyncId', 'entityGeneration',
  'operationType', 'payloadSchemaVersion', 'payloadJson', 'schemaVersion', 'authGrantId', 'authEpoch',
  'createdWallClock', 'payloadHash', 'signingDigest', 'authorSignature'
] as const

/** 日志压缩后仍以持久作者映射为准，不能用最后一条可见操作推测归属。 */
function differentAuthor(runtime: SyncRuntimeRepository, operation: SyncOperationRecord): boolean {
  return Boolean(runtime.databaseHandle().prepare(`SELECT 1 FROM sync_actor_author
    WHERE sync_space_id=? AND actor_incarnation_id=? AND author_device_id<>? LIMIT 1`)
    .get(operation.syncSpaceId, operation.actorIncarnationId, operation.authorDeviceId))
}

/** 两份冲突内容都由同一作者签名才隔离，普通碰撞不能让未认证的发送端封锁作者。 */
function isolateConflict(runtime: SyncRuntimeRepository, existing: SyncOperationRecord | null,
  input: { operation: SyncOperationRecord; key: string; now: number }): boolean {
  const { operation, key, now } = input
  if (!existing || existing.syncSpaceId !== operation.syncSpaceId || existing.authorDeviceId !== operation.authorDeviceId ||
    existing.signingDigest === operation.signingDigest) return false
  if (!verifySyncOperationSignature(operationEnvelopeFromRecord(existing), key)) return false
  isolateActor(runtime.databaseHandle(), { first: existing, second: operation, now })
  return true
}

/** 同一操作 ID 与同一 Dot 都必须唯一，不能用 INSERT OR IGNORE 隐藏内容分叉。 */
function knownOperation(runtime: SyncRuntimeRepository, operation: SyncOperationRecord) {
  return runtime.findOperation(operation.operationId) ?? runtime.findOperationByDot(
    operation.actorIncarnationId, operation.replicationLaneId, operation.sequence)
}

/** 重放只接受完整原件，不能将只匹配摘要的损坏日志当作成功。 */
function requireSameOperation(existing: SyncOperationRecord | null, operation: SyncOperationRecord): void {
  if (existing && IMMUTABLE_FIELDS.every(key => existing[key] === operation[key])) return
  throw new SyncApplyRejection('DOT_COLLISION',
    `Operation identity collision at ${operation.actorIncarnationId}/${operation.replicationLaneId}/${operation.sequence}`)
}

/** 不把传输层附带的作者公钥写入签名原件。碰撞必须撤销同一事务中的日志插入。 */
function insertInbox({ state }: Stores, operation: SyncOperationRecord, envelope: SyncOperationEnvelope): boolean {
  const { authorPublicKeySpkiBase64: _transportKey, ...wire } = envelope
  const stored = state.insertInbox(operation, canonicalJsonValue(wire), operation.createdAt)
  if (stored === 'DOT_COLLISION') {
    throw new SyncApplyRejection('DOT_COLLISION',
      `Dot collision at ${operation.actorIncarnationId}/${operation.replicationLaneId}/${operation.sequence}`)
  }
  return stored === 'INSERTED'
}

/** 不重复执行已入账的操作，尤其不能把原来的 REJECTED 行改成 APPLIED。 */
function replay(stores: Stores, operation: SyncOperationRecord, envelope: SyncOperationEnvelope): Receipt {
  if (!stores.state.findInboxState(operation.operationId) && insertInbox(stores, operation, envelope)) {
    confirmLocalOperation(stores, operation, operation.createdAt)
  }
  return 'DUPLICATE'
}

/** 收到越过切点的真签操作，仍持久保存原件和拒绝证据，允许对端确认已接收。 */
function recordNew(stores: Stores, operation: SyncOperationRecord,
  source: { envelope: SyncOperationEnvelope; peer: SyncPeerKey }): Receipt {
  const { runtime, state } = stores
  const { operationId, syncSpaceId, createdAt } = operation
  const { rejection } = authorizeOperation(runtime.listAuthObjects(syncSpaceId), operation)
  if (!runtime.insertOperationIgnore(operation)) requireSameOperation(knownOperation(runtime, operation), operation)
  if (!insertInbox(stores, operation, source.envelope)) return 'DUPLICATE'
  if (!rejection) return 'ACCEPTED'
  const rejectionDigest = `rejected:${operationId}:${source.peer.authEpoch}:${rejection}`
  state.markRejected(operationId, { reason: rejection, digest: rejectionDigest }, createdAt)
  return { operationId, code: rejection, message: 'Operation is outside the accepted AUTH coverage', rejectionDigest }
}

/** 保持客户端验签失败的回执口径；仅捕获密钥解析及验签异常，不涵盖查库与落盘。 */
function verifyAuthor(envelope: SyncOperationEnvelope, key: string): void {
  try {
    if (verifyValidatedOperationSignature(envelope, key)) return
  } catch (cause) {
    // 密钥格式错误同样不能建立作者身份，保留原始原因并按协议拒绝。
    throw new SyncApplyRejection('AUTH_FAILED', 'Author signature verification failed', { cause })
  }
  throw new SyncApplyRejection('AUTH_FAILED', 'Author signature verification failed')
}

/** 入站只解析一次原件。查对端、验签、检查作者归属和读取当前授权必须与日志写入共享同一视图。 */
export function receiveOperation(stores: Stores, envelope: SyncOperationEnvelope,
  options: Required<SyncIngestOptions>): Receipt {
  const { runtime } = stores
  const { now, resolvePeerKey } = options
  const operation = operationRecordFromWire(envelope, now)
  const { syncSpaceId: space, actorIncarnationId: actor, authorDeviceId } = operation
  const receipt = runtime.writeTransaction(() => {
    const peer = resolvePeerKey(space, authorDeviceId)
    if (!peer) throw new SyncApplyRejection('AUTH_FAILED', `Unknown author device ${authorDeviceId}`)
    const key = peer.publicKeySpkiBase64
    verifyAuthor(envelope, key)
    if (differentAuthor(runtime, operation)) throw new SyncApplyRejection('AUTH_FAILED', 'Actor belongs to another author')
    const existing = knownOperation(runtime, operation)
    // 冲突证据先提交再生成拒绝，不能让异常回滚刚写入的隔离状态。
    if (isolateConflict(runtime, existing, { operation, key, now })) return 'ISOLATED' as const
    if (actorIsolated(runtime.databaseHandle(), { space, actor })) {
      throw new SyncApplyRejection('DOT_COLLISION', 'Actor remains isolated after authenticated history conflict')
    }
    if (!existing) return recordNew(stores, operation, { envelope, peer })
    requireSameOperation(existing, operation)
    return replay(stores, operation, envelope)
  })
  if (receipt === 'ISOLATED') throw new SyncApplyRejection('DOT_COLLISION', 'Authenticated actor history conflict; actor is isolated')
  return receipt
}

/** 快照只复用原件签名证明；隔离、当前授权和临时投影能力每次都必须重查。 */
export function verifySnapshotSource({ runtime, handler }: ApplyContext, envelope: SyncOperationEnvelope, key: string) {
  const database = runtime.databaseHandle()
  const operation = decodeSnapshotSignature({ database, envelope, publicKey: key })
  const { syncSpaceId: space, actorIncarnationId: actor, replicationLaneId, sequence } = operation
  if (actorIsolated(database, { space, actor })) throw new Error('DOT_COLLISION: Snapshot actor remains isolated')
  const existing = runtime.findOperationByDot(actor, replicationLaneId, sequence)
  if (isolateConflict(runtime, existing, { operation, key, now: Date.now() })) {
    throw new Error('DOT_COLLISION: authenticated Snapshot actor history conflict')
  }
  const { rejection, checkpointId } = authorizeOperation(runtime.listAuthObjects(space), operation)
  if (rejection) throw new Error(rejection + ': Snapshot contains rejected original operation')
  if (differentAuthor(runtime, operation)) throw new Error('AUTH_FAILED: Snapshot actor belongs to another author')
  if (!checkpointId && !handler.canApplyProvisionally?.(operation)) {
    throw new Error('AUTH_PROVISIONAL: Snapshot effect requires stable authorization')
  }
  return { operation, checkpointId }
}
