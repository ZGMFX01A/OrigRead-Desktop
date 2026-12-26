import { coverageDominates, normalizeSyncCoverage, type SyncCoverage } from '../../shared/sync-protocol'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { verifySyncAuthSignature } from './sync-auth-wire'
import type { GenesisAuthor } from './sync-genesis-model'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import { SyncStateRepository } from './sync-state-repository'
import { type SyncRuntimeRepository } from './sync-runtime-repository'

/** 首次启用注册本机根；已有空间只能延续验证过的账本，不得用本机身份补造缺失的根。 */
export function ensureGenesisRoot(input: GenesisAuthor & { signer: DesktopSyncOperationSigner }, syncSpaceId: string, now: number): void {
  const { runtime, signer } = input
  runtime.writeTransaction(() => {
    const existing = runtime.listAuthObjects(syncSpaceId)
    if (existing.length) {
      if (!existing.some(object => object.objectType === 'SPACE_ROOT')) throw new Error(`AUTH ledger for ${syncSpaceId} has no SPACE_ROOT`)
      return
    }
    const device = runtime.findDeviceIdentity()
    if (!device) throw new Error('Device identity must exist before creating SPACE_ROOT')
    const publicKey = signer.publicKeySpkiBase64(device.deviceId)
    const payloadJson = JSON.stringify({ ownerPublicKeySpkiBase64: publicKey, publicKeySpkiBase64: publicKey, spaceRootPublicKey: publicKey })
    const root = signer.signAuth({
      protocolVersion: 1, authObjectId: '', syncSpaceId, authEpoch: 0, authSequence: 0, objectType: 'SPACE_ROOT',
      authorDeviceId: device.deviceId, ownerDeviceId: device.deviceId, targetDeviceId: null,
      previousEpochFinalAcceptedPrefixByActorLane: {}, revokeCutoffByActorLane: null, payloadJson,
      payloadHash: '', signingDigest: '', authorSignature: ''
    })
    const state = new SyncStateRepository(runtime.databaseHandle())
    state.registerPeer({ syncSpaceId, deviceId: device.deviceId, publicKeySpkiBase64: publicKey,
      status: 'ACTIVE', authEpoch: 0, updatedAt: now })
    new DesktopAuthLedgerService(runtime, state).append(syncSpaceId, [root], now)
  })
}

/** 作者必须仍控制同一私钥且具有当前授权。重发、收窄或恢复不能沿用旧会话的授权结论。 */
export function genesisAuthor(input: GenesisAuthor, space: string): string {
  const { runtime, signingKeys } = input
  const device = runtime.findDeviceIdentity()?.deviceId
  if (!device || !runtime.findActiveGrant(space, device)) throw new Error('AUTH_REVOKED: Snapshot author is not active')
  const peer = new SyncStateRepository(runtime.databaseHandle()).findPeer(space, device)
  if (peer?.status !== 'ACTIVE' || peer.publicKeySpkiBase64 !== signingKeys.publicKeySpkiBase64(device)) {
    throw new Error('AUTH_REVOKED: Snapshot signing identity changed')
  }
  return device
}

export interface PromotionProof {
  readonly snapshotClass: 'GC_BASELINE' | 'BOOTSTRAP_RECOVERY'
  readonly checkpointId: string
  readonly bundleId: string
  readonly source: { syncSpaceId: string; coverage: SyncCoverage }
}

/** 两种格式都只接受当前账本中真实的稳定证明，恢复签名必须点名最终身份。 */
export function requirePromotionProof(runtime: SyncRuntimeRepository, input: PromotionProof): void {
  const { syncSpaceId: space, coverage } = input.source
  const history = runtime.listAuthObjects(space)
  const latest = history.filter(value => value.objectType === 'AUTH_STABILITY_CHECKPOINT').at(-1)
  if (!latest || latest.authObjectId !== input.checkpointId || latest.syncSpaceId !== space) {
    throw new Error('REBASE_UNSAFE: promotion requires the current verified checkpoint')
  }
  const peer = new SyncStateRepository(runtime.databaseHandle()).findPeer(space, latest.authorDeviceId)
  if (!peer || !verifySyncAuthSignature(latest, peer.publicKeySpkiBase64)) throw new Error('AUTH_FAILED: checkpoint signature is invalid')
  const payload = JSON.parse(latest.payloadJson)
  if (!coverageDominates(normalizeSyncCoverage(payload.acceptedPrefixByActorLane), coverage)) {
    throw new Error('REBASE_UNSAFE: Snapshot exceeds accepted coverage')
  }
  if (input.snapshotClass === 'BOOTSTRAP_RECOVERY' && payload.acceptedSnapshotBundleId !== input.bundleId) {
    throw new Error('REBASE_UNSAFE: OWNER acceptance does not name the final recovery identity')
  }
  rejectProvisional(runtime, space, coverage)
}

/** 稳定前缀不能包含尚未确认授权的物化效果，查询只读覆盖列。 */
function rejectProvisional(runtime: SyncRuntimeRepository, space: string, coverage: SyncCoverage): void {
  const provisional = runtime.databaseHandle().prepare(`SELECT 1 FROM sync_inbox_operation WHERE sync_space_id=?
    AND replication_lane_id=? AND actor_incarnation_id=? AND sequence<=? AND state='APPLIED'
    AND authorization_state='PROVISIONAL_AUTHORIZED' LIMIT 1`)
  for (const [lane, actors] of Object.entries(coverage)) {
    for (const [actor, prefix] of Object.entries(actors)) {
      if (provisional.get(space, lane, actor, prefix)) throw new Error('REBASE_UNSAFE: Snapshot contains provisional effects')
    }
  }
}
