import type { SyncOperationRecord } from '../../../shared/sync-runtime'
import { operationEnvelopeFromRecord } from '../sync-operation-wire'
import type { SyncAuthProtocolObject, SyncOperationEnvelope } from '../../../shared/sync-protocol'
import type { DesktopSyncDeviceSigningKeyStore } from '../sync-device-signing-key-store'
import { authObjectId, authSigningDigest, authSigningMaterial } from '../sync-auth-wire'
import { canonicalJson, operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from '../sync-operation-canonicalizer'

/** 测试使用真实设备签名和与客户端一致的授权材料。 */
export function makeAuth(
  keys: DesktopSyncDeviceSigningKeyStore,
  input: {
    syncSpaceId: string
    authEpoch: number
    authSequence?: number
    objectType: SyncAuthProtocolObject['objectType']
    authorDeviceId: string
    ownerDeviceId: string
    targetDeviceId?: string
    previousEpochFinalAcceptedPrefixByActorLane?: Record<string, Record<string, number>>
    revokeCutoffByActorLane?: Record<string, Record<string, number>>
    payload: Record<string, unknown>
  },
): SyncAuthProtocolObject {
  const payloadJson = canonicalJson(JSON.stringify(input.objectType === 'SPACE_ROOT'
    ? {
        ...input.payload,
        ownerPublicKeySpkiBase64: keys.publicKeySpkiBase64(input.authorDeviceId),
        spaceRootPublicKey: keys.publicKeySpkiBase64(input.authorDeviceId)
      }
    : input.payload))
  const base: SyncAuthProtocolObject = {
    protocolVersion: 1,
    authObjectId: authObjectId(input.syncSpaceId, input.authEpoch, input.objectType, input.authorDeviceId, sha256Hex(payloadJson), input.authSequence ?? (input.objectType === 'MEMBER_GRANT' ? 1 : input.objectType === 'MEMBER_REVOKE' ? 2 : 0)),
    syncSpaceId: input.syncSpaceId,
    authEpoch: input.authEpoch,
    authSequence: input.authSequence ?? (input.objectType === 'MEMBER_GRANT' ? 1 : input.objectType === 'MEMBER_REVOKE' ? 2 : 0),
    objectType: input.objectType,
    authorDeviceId: input.authorDeviceId,
    ownerDeviceId: input.ownerDeviceId,
    targetDeviceId: input.targetDeviceId ?? null,
    previousEpochFinalAcceptedPrefixByActorLane: input.previousEpochFinalAcceptedPrefixByActorLane ?? {},
    revokeCutoffByActorLane: input.revokeCutoffByActorLane ?? null,
    payloadJson,
    payloadHash: sha256Hex(payloadJson),
    signingDigest: '',
    authorSignature: '',
  }
  const signingDigest = authSigningDigest(base)
  return {
    ...base,
    signingDigest,
    authorSignature: keys.signBase64(input.authorDeviceId, authSigningMaterial({ ...base, signingDigest })),
    syncSpaceId: input.syncSpaceId,
  }
}

/** 构造真实签名的增量，允许测试切换授权和 Dot。 */
export function makeOperation(
  keys: DesktopSyncDeviceSigningKeyStore,
  input: { deviceId: string; actor: string; sequence: number; authEpoch: number; authGrantId?: string | null; syncSpaceId?: string },
): SyncOperationEnvelope {
  const syncSpaceId = input.syncSpaceId ?? 'space-auth'
  const payloadJson = canonicalJson(JSON.stringify({ field: 'isStarred', value: true, sequence: input.sequence }))
  const unsigned: SyncOperationRecord = {
    operationId: operationId(syncSpaceId, input.actor, 'ARTICLE_STATE', input.sequence),
    syncSpaceId, authorDeviceId: input.deviceId, actorIncarnationId: input.actor,
    replicationLaneId: 'ARTICLE_STATE', sequence: input.sequence, logicalClock: input.sequence,
    causalContextJson: '{"lanes":[],"schemaVersion":1}', dependencyDotsJson: '[]',
    entityType: 'article', entitySyncId: 'article-1', entityGeneration: 0, operationType: 'FIELD_SET',
    payloadSchemaVersion: 1, payloadJson, schemaVersion: 1, authGrantId: input.authGrantId ?? null, authEpoch: input.authEpoch,
    createdWallClock: input.sequence, payloadHash: sha256Hex(payloadJson), signingDigest: '', authorSignature: null,
    buildStatus: 'AWAITING_SIGNATURE', createdAt: input.sequence, updatedAt: input.sequence,
  }
  const withDigest = { ...unsigned, signingDigest: operationSigningDigest(unsigned) }
  return {
    // 正式 wire 不携带本地数据库时间与构建状态，严格字段校验不能靠夹带元数据绕过。
    ...operationEnvelopeFromRecord({ ...withDigest, buildStatus: 'SIGNED',
      authorSignature: keys.signBase64(input.deviceId, operationSigningMaterial(withDigest)) }),
    authorPublicKeySpkiBase64: keys.publicKeySpkiBase64(input.deviceId),
  }
}
