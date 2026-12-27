/** compatibility=3 的封闭外层字段集合；新签名扩展需要显式版本协商。 */
const OPERATION_ENVELOPE_FIELDS = new Set(["protocolVersion", "operationId", "syncSpaceId", "authorDeviceId", "actorIncarnationId", "replicationLaneId", "sequence", "logicalClock", "causalContextJson", "dependencyDotsJson", "entityType", "entitySyncId", "entityGeneration", "operationType", "payloadSchemaVersion", "payloadJson", "schemaVersion", "authGrantId", "authEpoch", "createdWallClock", "payloadHash", "signingDigest", "authorSignature", "authorPublicKeySpkiBase64"])
import { createPublicKey, verify as cryptoVerify } from 'node:crypto'
import type { SyncOperationRecord, SyncReplicationLane } from '../../shared/sync-runtime'
import type { SyncOperationEnvelope } from '../../shared/sync-protocol'
import { SYNC_PROTOCOL_VERSION } from '../../shared/sync-protocol'
import { canonicalJson, operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'

export class SyncWireValidationError extends Error {
  readonly code = 'INVALID_OPERATION' as const
}

/** 未验真的外部输入先验证完整信封，再赋予本机接收时间。 */
export function operationRecordFromWire(envelope: SyncOperationEnvelope, receivedAt = Date.now()): SyncOperationRecord {
  validateSyncOperationEnvelope(envelope)
  return operationRecordFromWireUnchecked(envelope, receivedAt)
}

/** 仅供已匹配完整签名证明的读取器转换 DTO；不能用于未经验证的网络输入。 */
export function operationRecordFromVerifiedWire(envelope: SyncOperationEnvelope): SyncOperationRecord {
  return operationRecordFromWireUnchecked(envelope)
}

/** 先检查外层字段和标量，再核对规范 JSON、载荷哈希、操作身份和签名摘要。 */
export function validateSyncOperationEnvelope(envelope: SyncOperationEnvelope): void {
  validateEnvelopeFields(envelope)
  validateEnvelopeNumbers(envelope)
  try {
    const normalizedPayload = canonicalJson(envelope.payloadJson)
    const normalizedCausal = canonicalJson(envelope.causalContextJson)
    const normalizedDependencies = canonicalJson(envelope.dependencyDotsJson)
    if (normalizedPayload !== envelope.payloadJson) throw new SyncWireValidationError('payloadJson is not canonical')
    if (normalizedCausal !== envelope.causalContextJson) throw new SyncWireValidationError('causalContextJson is not canonical')
    if (normalizedDependencies !== envelope.dependencyDotsJson) throw new SyncWireValidationError('dependencyDotsJson is not canonical')
    if (envelope.payloadHash !== sha256Hex(normalizedPayload)) throw new SyncWireValidationError('payloadHash mismatch')
    const operation = operationRecordFromWireUnchecked(envelope)
    if (operationId(operation) !== operation.operationId) throw new SyncWireValidationError('operationId mismatch')
    if (operationSigningDigest(operation) !== operation.signingDigest) throw new SyncWireValidationError('signingDigest mismatch')
  } catch (error) {
    // 解析和编码错误统一归为协议拒绝，保留已有的逐字段错误。
    if (error instanceof SyncWireValidationError) throw error
    throw new SyncWireValidationError(error instanceof Error ? error.message : 'Invalid operation JSON')
  }
}

/** 必填文本按协议顺序检查，空白判断不改写原签名内容。 */
function validateEnvelopeFields(envelope: SyncOperationEnvelope): void {
  if (!envelope || typeof envelope !== 'object') throw new SyncWireValidationError('Operation envelope must be an object')
  if (Object.keys(envelope).some(key => !OPERATION_ENVELOPE_FIELDS.has(key))) {
    throw new SyncWireValidationError('Unsupported operation envelope extension')
  }
  if (envelope.protocolVersion !== SYNC_PROTOCOL_VERSION) throw new SyncWireValidationError('Unsupported Sync protocol version')
  for (const [name, value] of [
    ['operationId', envelope.operationId],
    ['syncSpaceId', envelope.syncSpaceId],
    ['authorDeviceId', envelope.authorDeviceId],
    ['actorIncarnationId', envelope.actorIncarnationId],
    ['replicationLaneId', envelope.replicationLaneId],
    ['entityType', envelope.entityType],
    ['entitySyncId', envelope.entitySyncId],
    ['operationType', envelope.operationType],
    ['causalContextJson', envelope.causalContextJson],
    ['dependencyDotsJson', envelope.dependencyDotsJson],
    ['payloadJson', envelope.payloadJson],
    ['payloadHash', envelope.payloadHash],
    ['signingDigest', envelope.signingDigest],
    ['authorSignature', envelope.authorSignature]
  ] as const) {
    if (typeof value !== 'string' || value.trim() === '') throw new SyncWireValidationError(`${name} must not be blank`)
  }
}

/** 序号和时钟从正数开始；代次、墙钟及非空授权任期允许为零。 */
function validateEnvelopeNumbers(envelope: SyncOperationEnvelope): void {
  assertPositiveSafeInteger(envelope.sequence, 'sequence')
  assertPositiveSafeInteger(envelope.logicalClock, 'logicalClock')
  assertNonNegativeSafeInteger(envelope.entityGeneration, 'entityGeneration')
  assertPositiveSafeInteger(envelope.payloadSchemaVersion, 'payloadSchemaVersion')
  assertPositiveSafeInteger(envelope.schemaVersion, 'schemaVersion')
  assertNonNegativeSafeInteger(envelope.createdWallClock, 'createdWallClock')
  if (envelope.authEpoch !== null) assertNonNegativeSafeInteger(envelope.authEpoch, 'authEpoch')
}

/** 客户端沿用布尔验签契约：输入或公钥无法验证时均不接受该操作。 */
export function verifySyncOperationSignature(envelope: SyncOperationEnvelope, publicKeySpkiBase64: string): boolean {
  try {
    validateSyncOperationEnvelope(envelope)
    return verifyValidatedOperationSignature(envelope, publicKeySpkiBase64)
  } catch {
    // 此入口的调用者只需要可验证性，不据此生成服务端持久回执。
    return false
  }
}

/** 仅用于已通过信封校验的操作；签名不匹配返回 false，登记公钥或加密库异常由事务处理。 */
export function verifyValidatedOperationSignature(envelope: SyncOperationEnvelope, publicKeySpkiBase64: string): boolean {
  const publicKey = createPublicKey({
    key: Buffer.from(publicKeySpkiBase64, 'base64'),
    format: 'der',
    type: 'spki'
  })
  return cryptoVerify(
    'sha256',
    Buffer.from(operationSigningMaterial(operationRecordFromWireUnchecked(envelope)), 'utf8'),
    publicKey,
    Buffer.from(envelope.authorSignature, 'base64')
  )
}

/** 签名计算和已验证记录投影共用字段映射；未指定接收时间时不引入本机时钟。 */
function operationRecordFromWireUnchecked(envelope: SyncOperationEnvelope, receivedAt = 0): SyncOperationRecord {
  return {
    operationId: envelope.operationId,
    syncSpaceId: envelope.syncSpaceId,
    authorDeviceId: envelope.authorDeviceId,
    actorIncarnationId: envelope.actorIncarnationId,
    replicationLaneId: envelope.replicationLaneId as SyncReplicationLane,
    sequence: envelope.sequence,
    logicalClock: envelope.logicalClock,
    causalContextJson: envelope.causalContextJson,
    dependencyDotsJson: envelope.dependencyDotsJson,
    entityType: envelope.entityType,
    entitySyncId: envelope.entitySyncId,
    entityGeneration: envelope.entityGeneration,
    operationType: envelope.operationType as SyncOperationRecord['operationType'],
    payloadSchemaVersion: envelope.payloadSchemaVersion,
    payloadJson: envelope.payloadJson,
    schemaVersion: envelope.schemaVersion,
    authGrantId: envelope.authGrantId,
    authEpoch: envelope.authEpoch,
    createdWallClock: envelope.createdWallClock,
    payloadHash: envelope.payloadHash,
    signingDigest: envelope.signingDigest,
    authorSignature: envelope.authorSignature,
    buildStatus: 'SIGNED',
    createdAt: receivedAt,
    updatedAt: receivedAt
  }
}

function assertPositiveSafeInteger(value: unknown, name: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new SyncWireValidationError(`${name} must be a positive safe integer`)
}

function assertNonNegativeSafeInteger(value: unknown, name: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new SyncWireValidationError(`${name} must be a non-negative safe integer`)
}

/** 中继只重建当前封闭协议字段，不引入数据库状态或更改作者签名。 */
export function operationEnvelopeFromRecord(operation: SyncOperationRecord): SyncOperationEnvelope {
  const fields = [...OPERATION_ENVELOPE_FIELDS].filter(key => key !== 'protocolVersion' && key !== 'authorPublicKeySpkiBase64')
  const values = operation as unknown as Record<string, unknown>
  return { protocolVersion: SYNC_PROTOCOL_VERSION, ...Object.fromEntries(fields.map(key => [key, values[key]])) } as unknown as SyncOperationEnvelope
}
