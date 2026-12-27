import { createPublicKey, verify as cryptoVerify } from 'node:crypto'
import type { SyncAuthProtocolObject, SyncCoverage } from '../../shared/sync-protocol'
import { SYNC_PROTOCOL_VERSION, normalizeSyncCoverage } from '../../shared/sync-protocol'
import { canonicalJson, sha256Hex } from './sync-operation-canonicalizer'

export class SyncAuthWireValidationError extends Error {
  readonly code = 'INVALID_AUTH_OBJECT' as const
}

/** Canonical, framed material shared by every AUTH-lane signature implementation. */
export function authSigningMaterial(object: SyncAuthProtocolObject): string {
  let result = 'ORIGREAD_SYNC_AUTH_V1\n'
  const field = (name: string, value: string): void => {
    result += `${name}=${Buffer.byteLength(value, 'utf8')}:${value}\n`
  }
  const nullable = (name: string, value: string | null | undefined): void => {
    if (value == null) result += `${name}=-1:\n`
    else field(name, value)
  }

  field('authObjectId', object.authObjectId)
  field('syncSpaceId', object.syncSpaceId)
  field('authEpoch', String(object.authEpoch))
  field('authSequence', String(object.authSequence ?? 0))
  field('objectType', object.objectType)
  field('authorDeviceId', object.authorDeviceId)
  field('ownerDeviceId', object.ownerDeviceId)
  nullable('targetDeviceId', object.targetDeviceId)
  field('previousEpochFinalAcceptedPrefixByActorLane', canonicalCoverage(object.previousEpochFinalAcceptedPrefixByActorLane))
  nullable('revokeCutoffByActorLane', object.revokeCutoffByActorLane == null ? null : canonicalCoverage(object.revokeCutoffByActorLane))
  field('payloadHash', object.payloadHash)
  return result
}

export function authSigningDigest(object: SyncAuthProtocolObject): string {
  return sha256Hex(authSigningMaterial(object))
}

/** 幂等比较采用正式签名语义；Android 显式 null 与 Desktop 省略可选字段表示同一对象。 */
export function canonicalAuthObjectContent(object: SyncAuthProtocolObject): string {
  validateSyncAuthProtocolObject(object)
  return canonicalJson(JSON.stringify({
    protocolVersion: object.protocolVersion,
    signingMaterial: authSigningMaterial(object),
    payloadJson: object.payloadJson,
    signingDigest: object.signingDigest,
    authorSignature: object.authorSignature
  }))
}

type AuthIdentity = Pick<SyncAuthProtocolObject,
  'syncSpaceId' | 'authEpoch' | 'authSequence' | 'objectType' | 'authorDeviceId' | 'payloadHash'>

/** 历史授权缺省序号为零，ID 必须和签名材料采用相同的序号语义。 */
export function authObjectId(object: AuthIdentity): string {
  const { syncSpaceId, authEpoch, objectType, authorDeviceId, payloadHash } = object
  const material = [
    'ORIGREAD_SYNC_AUTH_ID_V1',
    framed('syncSpaceId', syncSpaceId),
    framed('authEpoch', String(authEpoch)),
    framed('authSequence', String(object.authSequence ?? 0)),
    framed('objectType', objectType),
    framed('authorDeviceId', authorDeviceId),
    framed('payloadHash', payloadHash),
  ].join('\n')
  return `auth1:${sha256Hex(material)}`
}

/** 先检查必填字段和授权范围，再验证规范 JSON、身份及摘要；验签仍由调用方使用受信公钥完成。 */
export function validateSyncAuthProtocolObject(object: SyncAuthProtocolObject): void {
  validateAuthFields(object)
  validateAuthScope(object)
  try {
    const payload = canonicalJson(object.payloadJson)
    if (payload !== object.payloadJson) throw new SyncAuthWireValidationError('payloadJson is not canonical')
    validateAuthCoverage('previousEpochFinalAcceptedPrefixByActorLane', object.previousEpochFinalAcceptedPrefixByActorLane)
    if (object.revokeCutoffByActorLane != null) validateAuthCoverage('revokeCutoffByActorLane', object.revokeCutoffByActorLane)
    if (object.payloadHash !== sha256Hex(payload)) throw new SyncAuthWireValidationError('AUTH payloadHash mismatch')
    if (object.authObjectId !== authObjectId(object)) {
      throw new SyncAuthWireValidationError('AUTH authObjectId mismatch')
    }
    if (object.signingDigest !== authSigningDigest(object)) throw new SyncAuthWireValidationError('AUTH signingDigest mismatch')
  } catch (error) {
    // 非法 JSON 和覆盖向量都按授权协议错误上报，保留具体的拒绝原因。
    if (error instanceof SyncAuthWireValidationError) throw error
    throw new SyncAuthWireValidationError(error instanceof Error ? error.message : 'Invalid AUTH JSON')
  }
}

/** 必填字段按协议顺序校验，避免非法对象进入摘要计算。 */
function validateAuthFields(object: SyncAuthProtocolObject): void {
  if (!object || typeof object !== 'object') throw new SyncAuthWireValidationError('AUTH object must be an object')
  if (object.protocolVersion !== SYNC_PROTOCOL_VERSION) throw new SyncAuthWireValidationError('Unsupported Sync protocol version')
  for (const [name, value] of [
    ['authObjectId', object.authObjectId],
    ['syncSpaceId', object.syncSpaceId],
    ['objectType', object.objectType],
    ['authorDeviceId', object.authorDeviceId],
    ['ownerDeviceId', object.ownerDeviceId],
    ['payloadJson', object.payloadJson],
    ['payloadHash', object.payloadHash],
    ['signingDigest', object.signingDigest],
    ['authorSignature', object.authorSignature],
  ] as const) {
    if (typeof value !== 'string' || value.trim() === '') throw new SyncAuthWireValidationError(`${name} must not be blank`)
  }
}

/** 任期和序号必须可精确表示；目标设备只有在指定时才要求非空。 */
function validateAuthScope(object: SyncAuthProtocolObject): void {
  if (!Number.isSafeInteger(object.authEpoch) || object.authEpoch < 0) throw new SyncAuthWireValidationError('authEpoch must be a non-negative safe integer')
  const sequence = object.authSequence ?? 0
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new SyncAuthWireValidationError('authSequence must be a non-negative safe integer')
  if (!['SPACE_ROOT', 'OWNER_TRANSFER', 'OWNER_RECOVERY', 'MEMBER_GRANT', 'MEMBER_REVOKE', 'AUTH_STABILITY_CHECKPOINT'].includes(object.objectType)) {
    throw new SyncAuthWireValidationError(`Unsupported AUTH object type: ${object.objectType}`)
  }
  if (object.targetDeviceId != null && (typeof object.targetDeviceId !== 'string' || object.targetDeviceId.trim() === '')) {
    throw new SyncAuthWireValidationError('targetDeviceId must be blank or a non-empty string')
  }
}

/** 前一任期切点和撤销切点共享同一覆盖向量规范。 */
function validateAuthCoverage(name: string, coverage: SyncCoverage): void {
  const normalized = normalizeSyncCoverage(coverage)
  if (canonicalJson(JSON.stringify(normalized)) !== canonicalCoverage(coverage)) {
    throw new SyncAuthWireValidationError(`${name} is not canonical`)
  }
}

/** 账本只接受通过完整协议校验且公钥签名匹配的授权对象。 */
export function verifySyncAuthSignature(object: SyncAuthProtocolObject, publicKeySpkiBase64: string): boolean {
  try {
    validateSyncAuthProtocolObject(object)
    const publicKey = createPublicKey({ key: Buffer.from(publicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' })
    return cryptoVerify(
      'sha256',
      Buffer.from(authSigningMaterial(object), 'utf8'),
      publicKey,
      Buffer.from(object.authorSignature, 'base64'),
    )
  } catch {
    // 非法对象、公钥或签名在布尔验签接口中均表示拒绝。
    return false
  }
}

type OwnerTransition = Pick<SyncAuthProtocolObject,
  'syncSpaceId' | 'authEpoch' | 'previousEpochFinalAcceptedPrefixByActorLane'> & { targetDeviceId: string }

/** 恢复证明绑定新任期、接任设备和原任期的完整切点。 */
export function ownerRecoverySigningMaterial(transition: OwnerTransition): string {
  const { syncSpaceId, authEpoch, targetDeviceId, previousEpochFinalAcceptedPrefixByActorLane: previousCut } = transition
  return [
    'ORIGREAD_OWNER_RECOVERY_PROOF_V1',
    framed('syncSpaceId', syncSpaceId),
    framed('authEpoch', String(authEpoch)),
    framed('targetDeviceId', targetDeviceId),
    framed('previousEpochFinalAcceptedPrefixByActorLane', canonicalCoverage(previousCut))
  ].join('\n')
}

/** 验证 OWNER_RECOVERY 的密码学恢复证明签名 */
export function verifyOwnerRecoveryProof(
  transition: OwnerTransition,
  recoveryProofBase64: string,
  spaceRootPublicKeySpkiBase64: string
): boolean {
  try {
    const publicKey = createPublicKey({ key: Buffer.from(spaceRootPublicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' })
    const material = ownerRecoverySigningMaterial(transition)
    return cryptoVerify(
      'sha256',
      Buffer.from(material, 'utf8'),
      publicKey,
      Buffer.from(recoveryProofBase64, 'base64')
    )
  } catch {
    // 根公钥或恢复证明无法验证时禁止恢复。
    return false
  }
}

/** 交接证明沿用同一切点布局，签名域和验签公钥必须属于接任设备的接受声明。 */
export function verifyOwnerTransferAcceptance(
  transition: OwnerTransition,
  acceptanceSignatureBase64: string,
  targetPublicKeySpkiBase64: string
): boolean {
  try {
    const publicKey = createPublicKey({ key: Buffer.from(targetPublicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' })
    const material = ownerRecoverySigningMaterial(transition)
      .replace('ORIGREAD_OWNER_RECOVERY_PROOF_V1', 'ORIGREAD_OWNER_TRANSFER_ACCEPTANCE_V1')
    return cryptoVerify(
      'sha256',
      Buffer.from(material, 'utf8'),
      publicKey,
      Buffer.from(acceptanceSignatureBase64, 'base64')
    )
  } catch {
    // 接任设备公钥或接受声明无法验证时禁止交接。
    return false
  }
}

function canonicalCoverage(value: SyncCoverage): string {
  return canonicalJson(JSON.stringify(normalizeSyncCoverage(value)))
}

function framed(name: string, value: string): string {
  return `${name}=${Buffer.byteLength(value, 'utf8')}:${value}`
}
