import type { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { SYNC_PROTOCOL_VERSION } from '../../shared/sync-protocol'

export interface TestOwner {
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  keys: DesktopSyncDeviceSigningKeyStore
}

/** 由当前 OWNER 签发对端成员证明，供历史回退后的中继验证使用。 */
export function grantMemberAuth(owner: TestOwner, input: {
  syncSpaceId: string; memberDeviceId: string; memberPublicKeySpkiBase64: string; now: number
}): void {
  const { runtime: ownerRuntime, state: ownerState, keys: ownerKeys } = owner
  const { syncSpaceId, memberDeviceId, memberPublicKeySpkiBase64, now } = input
  const ownerDeviceId = ownerRuntime.findDeviceIdentity()?.deviceId
  if (!ownerDeviceId) throw new Error('Test owner device identity is missing')
  const head = ownerRuntime.listAuthObjects(syncSpaceId).at(-1)
  if (!head) throw new Error('Test owner AUTH ledger is empty')
  const grant = new DesktopSyncOperationSigner(ownerRuntime, ownerKeys).signAuth({
    protocolVersion: SYNC_PROTOCOL_VERSION,
    authObjectId: 'pending',
    syncSpaceId,
    authEpoch: head.authEpoch,
    authSequence: (head.authSequence ?? 0) + 1,
    objectType: 'MEMBER_GRANT',
    authorDeviceId: ownerDeviceId,
    ownerDeviceId,
    targetDeviceId: memberDeviceId,
    previousEpochFinalAcceptedPrefixByActorLane: {},
    revokeCutoffByActorLane: null,
    payloadJson: JSON.stringify({ publicKeySpkiBase64: memberPublicKeySpkiBase64 }),
    payloadHash: 'pending',
    signingDigest: 'pending',
    authorSignature: 'pending'
  })
  new DesktopAuthLedgerService(ownerRuntime, ownerState).append(syncSpaceId, [grant], now)
}
