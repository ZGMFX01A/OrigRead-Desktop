import type { SyncAuthProtocolObject } from '../../../shared/sync-protocol'
import type { DesktopSyncDeviceSigningKeyStore } from '../sync-device-signing-key-store'
import { authObjectId, authSigningDigest, authSigningMaterial } from '../sync-auth-wire'
import { canonicalJson, sha256Hex } from '../sync-operation-canonicalizer'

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
