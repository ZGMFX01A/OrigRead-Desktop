import { coverageDominates, type SyncAuthProtocolObject, type SyncCoverage } from '../../shared/sync-protocol'
import {
  canonicalAuthObjectContent, validateSyncAuthProtocolObject, verifyOwnerRecoveryProof,
  verifyOwnerTransferAcceptance, verifySyncAuthSignature
} from './sync-auth-wire'
import { checkpointCoverage, grantDevice, latestStabilityCoverage } from './sync-operation-authorization'
import type { SyncStateRepository } from './sync-state-repository'

type History = readonly SyncAuthProtocolObject[]
type Peers = Pick<SyncStateRepository, 'findPeer'>
type OwnerChange = SyncAuthProtocolObject & { targetDeviceId: string }

export type AuthChange =
  | { kind: 'REPLAY' }
  | { kind: 'IDENTITY' }
  | { kind: 'STABLE'; coverage: SyncCoverage }
  | { kind: 'REVOKE'; deviceId: string; coverage: SyncCoverage }
  | { kind: 'EPOCH'; newEpoch: number; coverage: SyncCoverage }

/** 历史授予的作者公钥同时用于后续验签和最终对端目录。 */
export function authorKey(entry: SyncAuthProtocolObject): unknown {
  const payload = JSON.parse(entry.payloadJson) as Record<string, unknown>
  return payload.ownerPublicKeySpkiBase64 ?? payload.publicKeySpkiBase64
}

/** 单写者账本第一条只能是创始 OWNER 的自签根。 */
function requireRoot(entry: SyncAuthProtocolObject): void {
  if (entry.objectType !== 'SPACE_ROOT' || entry.authEpoch !== 0 || (entry.authSequence ?? 0) !== 0 ||
    entry.authorDeviceId !== entry.ownerDeviceId) {
    throw new Error('AUTH_FAILED: initial SPACE_ROOT required')
  }
}

/** 当前任期仅允许 OWNER 连续追加，不允许新根覆盖已有历史。 */
function requireSuccessor(head: SyncAuthProtocolObject, entry: SyncAuthProtocolObject): void {
  if (entry.objectType === 'SPACE_ROOT') throw new Error('AUTH_FAILED: immutable Space root')
  if (entry.authEpoch !== head.authEpoch || entry.ownerDeviceId !== head.ownerDeviceId ||
    entry.authorDeviceId !== head.ownerDeviceId) {
    throw new Error('AUTH_FAILED: only the current owner may mutate the current epoch')
  }
  if ((entry.authSequence ?? 0) !== (head.authSequence ?? 0) + 1) throw new Error('AUTH_SEQUENCE_GAP')
}

/** 交接与恢复只能开启相邻任期，并完整包含已确认的稳定切点。 */
function requireNextEpoch(head: SyncAuthProtocolObject, entry: SyncAuthProtocolObject, history: History):
  asserts entry is OwnerChange {
  if (entry.authEpoch !== head.authEpoch + 1 || (entry.authSequence ?? 0) !== 0) throw new Error('AUTH_EPOCH_CONFLICT')
  if (!entry.targetDeviceId || entry.ownerDeviceId !== entry.targetDeviceId) {
    throw new Error('AUTH_FAILED: owner transition target mismatch')
  }
  if (!coverageDominates(entry.previousEpochFinalAcceptedPrefixByActorLane, latestStabilityCoverage(history))) {
    throw new Error('AUTH_FAILED: owner transition crosses stable history')
  }
}

/** 从当前账本头逆向定位最近的作者公钥；首次入账的锚点由本地配对确认。 */
function signingKey(peers: Peers, history: History, entry: SyncAuthProtocolObject): unknown {
  for (let i = history.length - 1; i >= 0; i--) {
    const grant = history[i]!
    if (grantDevice(grant) === entry.authorDeviceId) return authorKey(grant)
  }
  return peers.findPeer(entry.syncSpaceId, entry.authorDeviceId)?.publicKeySpkiBase64
}

/** 初始根内声明的身份必须与已配对公钥一致，不能靠声明自身建立信任。 */
function verifyAuthor(peers: Peers, history: History, entry: SyncAuthProtocolObject): void {
  const key = signingKey(peers, history, entry)
  if (typeof key !== 'string' || !verifySyncAuthSignature(entry, key)) {
    throw new Error('AUTH_FAILED: untrusted author signature')
  }
  if (entry.objectType === 'SPACE_ROOT' && authorKey(entry) !== key) throw new Error('AUTH_FAILED: root identity mismatch')
}

/** 交接需原 OWNER 签发并由目标设备接受；恢复则需要创始根的独立恢复证明。 */
function verifyOwnerChange(peers: Peers, history: History, entry: OwnerChange): void {
  const payload = JSON.parse(entry.payloadJson) as Record<string, unknown>
  const key = payload.publicKeySpkiBase64
  const { syncSpaceId, authEpoch, targetDeviceId, previousEpochFinalAcceptedPrefixByActorLane: cut } = entry
  const target = peers.findPeer(syncSpaceId, targetDeviceId)
  if (typeof key !== 'string' || target?.publicKeySpkiBase64 !== key) {
    throw new Error('AUTH_FAILED: owner transition target key is not confirmed')
  }
  if (entry.objectType === 'OWNER_TRANSFER') {
    if (entry.authorDeviceId !== history.at(-1)!.ownerDeviceId) {
      throw new Error('AUTH_FAILED: only current owner can transfer ownership')
    }
    const acceptance = payload.ownerAcceptanceSignature
    if (typeof acceptance !== 'string' ||
      !verifyOwnerTransferAcceptance(syncSpaceId, authEpoch, targetDeviceId, cut, acceptance, key)) {
      throw new Error('AUTH_FAILED: invalid owner transfer acceptance')
    }
    return
  }
  verifyRecovery(history, entry, payload.recoveryProof)
}

/** 恢复证明只接受最初根公钥，不能用当前持有者或新持有者的设备密钥替代。 */
function verifyRecovery(history: History, entry: OwnerChange, proof: unknown): void {
  const { syncSpaceId, authEpoch, targetDeviceId, previousEpochFinalAcceptedPrefixByActorLane: cut } = entry
  const root = history.find(object => object.objectType === 'SPACE_ROOT')
  const rootKey = root && (JSON.parse(root.payloadJson) as Record<string, unknown>).spaceRootPublicKey
  if (typeof rootKey !== 'string' || typeof proof !== 'string' ||
    !verifyOwnerRecoveryProof(syncSpaceId, authEpoch, targetDeviceId, cut, proof, rootKey)) {
    throw new Error('AUTH_FAILED: invalid owner recovery proof')
  }
}

/** 验证完毕后只产生一项明确的账本变更，不直接修改业务表、信任目录或端点。 */
export function authChange(peers: Peers, scope: { space: string; history: History }, entry: SyncAuthProtocolObject): AuthChange {
  const { space, history } = scope
  validateSyncAuthProtocolObject(entry)
  if (entry.syncSpaceId !== space) throw new Error('AUTH_SPACE_MISMATCH')
  const existing = history.find(object => object.authObjectId === entry.authObjectId)
  if (existing) {
    if (canonicalAuthObjectContent(existing) !== canonicalAuthObjectContent(entry)) throw new Error('AUTH_COLLISION')
    return { kind: 'REPLAY' }
  }
  const head = history.at(-1)
  if (!head) requireRoot(entry)
  else if (entry.objectType === 'OWNER_TRANSFER' || entry.objectType === 'OWNER_RECOVERY') {
    requireNextEpoch(head, entry, history)
    verifyAuthor(peers, history, entry)
    verifyOwnerChange(peers, history, entry)
    return { kind: 'EPOCH', newEpoch: entry.authEpoch, coverage: entry.previousEpochFinalAcceptedPrefixByActorLane }
  } else requireSuccessor(head, entry)
  verifyAuthor(peers, history, entry)
  return sameEpochChange(history, entry)
}

/** 检查点不允许回退；撤销不带切点表示不保留该成员任何临时尾段。 */
function sameEpochChange(history: History, entry: SyncAuthProtocolObject): AuthChange {
  if (entry.objectType === 'MEMBER_REVOKE') {
    if (!entry.targetDeviceId) throw new Error('AUTH_FAILED: revoke target is missing')
    return { kind: 'REVOKE', deviceId: entry.targetDeviceId, coverage: entry.revokeCutoffByActorLane ?? {} }
  }
  if (entry.objectType !== 'AUTH_STABILITY_CHECKPOINT') return { kind: 'IDENTITY' }
  const coverage = checkpointCoverage(entry)
  if (!coverageDominates(coverage, latestStabilityCoverage(history))) {
    throw new Error('AUTH_FAILED: stability checkpoint cannot move backwards')
  }
  return { kind: 'STABLE', coverage }
}
