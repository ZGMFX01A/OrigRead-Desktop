import { lanEndpointId } from './sync-lan-endpoint'
import {
  coverageDominates, mergeSyncCoverage, normalizeSyncCoverage, SYNC_PROTOCOL_VERSION,
  type SyncAuthProtocolObject, type SyncCoverage
} from '../../shared/sync-protocol'
import { canonicalJson } from './sync-operation-canonicalizer'
import {
  validateSyncAuthProtocolObject,
  canonicalAuthObjectContent,
  verifyOwnerRecoveryProof,
  verifyOwnerTransferAcceptance,
  verifySyncAuthSignature
} from './sync-auth-wire'
import { SyncRuntimeRepository, computeActiveGrant } from './sync-runtime-repository'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import { SyncStateRepository } from './sync-state-repository'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'

/** 授权历史按任期、任期内序号依次验证。 */
const order = (a: SyncAuthProtocolObject, b: SyncAuthProtocolObject): number =>
  a.authEpoch - b.authEpoch || (a.authSequence ?? 0) - (b.authSequence ?? 0)

/** 同任期变更必须紧接已验证的账本头，摘要、对象 ID 和签名统一由设备签名器生成。 */
function signNext(head: SyncAuthProtocolObject, signer: DesktopSyncOperationSigner,
  fields: Pick<SyncAuthProtocolObject, 'objectType' | 'targetDeviceId' | 'revokeCutoffByActorLane' | 'payloadJson'>) {
  return signer.signAuth({
    protocolVersion: SYNC_PROTOCOL_VERSION, authObjectId: 'pending', syncSpaceId: head.syncSpaceId,
    authEpoch: head.authEpoch, authSequence: (head.authSequence ?? 0) + 1,
    authorDeviceId: head.ownerDeviceId, ownerDeviceId: head.ownerDeviceId,
    previousEpochFinalAcceptedPrefixByActorLane: {}, ...fields,
    payloadHash: 'pending', signingDigest: 'pending', authorSignature: 'pending'
  })
}

/** Persist only verified single-writer history. Pairing is a trust anchor, not a grant. */
export class DesktopAuthLedgerService {
  constructor(private readonly runtime: SyncRuntimeRepository, private readonly state: SyncStateRepository, private readonly apply?: SyncApplyCoordinator) {}

  /** 常规同步可确认本机签名日志；恢复证明还需绑定已接受的快照。 */
  issueStabilityCheckpoint(
    space: string,
    signer: DesktopSyncOperationSigner,
    now = Date.now(),
    acceptedSnapshotBundleId?: string,
    verifiedExternalCoverage?: SyncCoverage
  ): SyncAuthProtocolObject | null {
    return this.runtime.writeTransaction(() => {
      if (verifiedExternalCoverage && !acceptedSnapshotBundleId) {
        throw new Error('AUTH_FAILED: external stable coverage requires an accepted Snapshot')
      }
      const history = this.runtime.listAuthObjects(space)
      const head = history.at(-1)
      const device = this.runtime.findDeviceIdentity()
      if (!head || !device || head.ownerDeviceId !== device.deviceId) return null
      const previous = latestStabilityCoverage(history)
      // 先合并已证明的下限，再检查它之后的连续签名日志；本机安装的普通快照不构成授权。
      const initial = mergeSyncCoverage(previous, this.state.getCoverage(space).retained, verifiedExternalCoverage ?? {})
      const accepted = this.runtime.getSignedCoverage(space, initial)
      if (canonicalJson(JSON.stringify(accepted)) === canonicalJson(JSON.stringify(previous)) &&
        acceptedSnapshotBundleId == null) return null
      const object = signNext(head, signer, {
        objectType: 'AUTH_STABILITY_CHECKPOINT',
        payloadJson: JSON.stringify({
          acceptedPrefixByActorLane: accepted,
          ...(acceptedSnapshotBundleId ? { acceptedSnapshotBundleId } : {})
        })
      })
      this.append(space, [object], now)
      return object
    })
  }

  /** 离线撤销和所需的稳定证明原子落账，缺日志的云端可在同一批 AUTH 内验证原切点。 */
  revokeMember(space: string, targetDeviceId: string, signer: DesktopSyncOperationSigner): SyncAuthProtocolObject {
    return this.runtime.writeTransaction(() => {
      const device = this.runtime.findDeviceIdentity()
      if (!device) throw new Error('Sync Space or device identity is not initialized')
      const history = this.runtime.listAuthObjects(space)
      const head = history.at(-1)
      if (!head || head.ownerDeviceId !== device.deviceId) {
        throw new Error('Only the current OWNER device may revoke member authorization')
      }
      const previous = latestStabilityCoverage(history)
      const target = { space, deviceId: targetDeviceId }
      const cutoff = revokeCutoff(this.runtime, target, { retained: this.state.getCoverage(space).retained, previous })
      const proof = coverageDominates(previous, cutoff) ? null : signNext(head, signer, {
        objectType: 'AUTH_STABILITY_CHECKPOINT',
        payloadJson: JSON.stringify({ acceptedPrefixByActorLane: mergeSyncCoverage(previous, cutoff) })
      })
      const revoke = signNext(proof ?? head, signer, {
        objectType: 'MEMBER_REVOKE', targetDeviceId, revokeCutoffByActorLane: cutoff, payloadJson: '{}'
      })
      this.append(space, proof ? [proof, revoke] : [revoke])
      return revoke
    })
  }

  append(space: string, incoming: SyncAuthProtocolObject[], now = Date.now()): void {
    // 重放已有授权也会刷新对端身份，必须与历史读取共用同一个写事务。
    this.runtime.writeTransaction(() => {
      const history = this.runtime.listAuthObjects(space)
      for (const object of [...incoming].sort(order)) {
        validateSyncAuthProtocolObject(object)
        if (object.syncSpaceId !== space) throw new Error('AUTH_SPACE_MISMATCH')
        const existing = history.find((entry) => entry.authObjectId === object.authObjectId)
        if (existing) {
          if (canonicalAuthObjectContent(existing) !== canonicalAuthObjectContent(object)) throw new Error('AUTH_COLLISION')
          continue
        }
        const head = history.at(-1)
        const transition = object.objectType === 'OWNER_TRANSFER' || object.objectType === 'OWNER_RECOVERY'
        if (head) {
          if (object.objectType === 'SPACE_ROOT') throw new Error('AUTH_FAILED: immutable Space root')
          if (transition) {
            if (object.authEpoch !== head.authEpoch + 1 || (object.authSequence ?? 0) !== 0) throw new Error('AUTH_EPOCH_CONFLICT')
            if (!object.targetDeviceId || object.ownerDeviceId !== object.targetDeviceId) throw new Error('AUTH_FAILED: owner transition target mismatch')
            const stable = latestStabilityCoverage(history)
            if (!coverageDominates(object.previousEpochFinalAcceptedPrefixByActorLane, stable)) {
              throw new Error('AUTH_FAILED: owner transition crosses stable history')
            }
            if (!this.apply && hasProvisionalTail(this.runtime, this.state, space, object.previousEpochFinalAcceptedPrefixByActorLane, object.authEpoch)) {
              throw new Error('REBASE_UNSAFE: owner transition rollback is not configured')
            }
          } else {
            if (object.authEpoch !== head.authEpoch || object.ownerDeviceId !== head.ownerDeviceId || object.authorDeviceId !== head.ownerDeviceId) {
              throw new Error('AUTH_FAILED: only the current owner may mutate the current epoch')
            }
            if ((object.authSequence ?? 0) !== (head.authSequence ?? 0) + 1) throw new Error('AUTH_SEQUENCE_GAP')
          }
        } else if (object.objectType !== 'SPACE_ROOT' || object.authEpoch !== 0 || (object.authSequence ?? 0) !== 0 || object.authorDeviceId !== object.ownerDeviceId) {
          throw new Error('AUTH_FAILED: initial SPACE_ROOT required')
        }
        const author = [...history].reverse().find((entry) =>
          (entry.objectType === 'SPACE_ROOT' && entry.ownerDeviceId === object.authorDeviceId) ||
          (['MEMBER_GRANT', 'OWNER_TRANSFER', 'OWNER_RECOVERY'].includes(entry.objectType) && entry.targetDeviceId === object.authorDeviceId))
        const payload = author ? JSON.parse(author.payloadJson) as Record<string, unknown> : {}
        const key = author
          ? (payload.ownerPublicKeySpkiBase64 ?? payload.publicKeySpkiBase64)
          : this.state.findPeer(space, object.authorDeviceId)?.publicKeySpkiBase64
        if (typeof key !== 'string' || !verifySyncAuthSignature(object, key)) throw new Error('AUTH_FAILED: untrusted author signature')
        if (object.objectType === 'SPACE_ROOT') {
          const root = JSON.parse(object.payloadJson) as Record<string, unknown>
          if ((root.ownerPublicKeySpkiBase64 ?? root.publicKeySpkiBase64) !== key) throw new Error('AUTH_FAILED: root identity mismatch')
        }
        if (transition) {
          const transitionPayload = JSON.parse(object.payloadJson) as Record<string, unknown>
          const targetKey = transitionPayload.publicKeySpkiBase64
          const trustedTarget = object.targetDeviceId ? this.state.findPeer(space, object.targetDeviceId) : null
          if (typeof targetKey !== 'string' || !trustedTarget || trustedTarget.publicKeySpkiBase64 !== targetKey) {
            throw new Error('AUTH_FAILED: owner transition target key is not confirmed')
          }
          if (object.objectType === 'OWNER_TRANSFER') {
            if (object.authorDeviceId !== head?.ownerDeviceId) throw new Error('AUTH_FAILED: only current owner can transfer ownership')
            const acceptance = transitionPayload.ownerAcceptanceSignature
            if (typeof acceptance !== 'string' || !verifyOwnerTransferAcceptance(
              space, object.authEpoch, object.targetDeviceId!, object.previousEpochFinalAcceptedPrefixByActorLane, acceptance, targetKey
            )) throw new Error('AUTH_FAILED: invalid owner transfer acceptance')
          } else {
            const root = history.find((entry) => entry.objectType === 'SPACE_ROOT')
            const rootPayload = root ? JSON.parse(root.payloadJson) as Record<string, unknown> : {}
            const rootKey = rootPayload.spaceRootPublicKey
            const proof = transitionPayload.recoveryProof
            if (typeof rootKey !== 'string' || typeof proof !== 'string' || !verifyOwnerRecoveryProof(
              space, object.authEpoch, object.targetDeviceId!, object.previousEpochFinalAcceptedPrefixByActorLane, proof, rootKey
            )) throw new Error('AUTH_FAILED: invalid owner recovery proof')
          }
          this.apply?.applyEpochTransitionRollback(
            space,
            object.previousEpochFinalAcceptedPrefixByActorLane,
            object.authEpoch,
            now
          )
        }
        if (object.objectType === 'MEMBER_REVOKE') {
          if (!object.targetDeviceId) throw new Error('AUTH_FAILED: revoke target is missing')
          const affected = this.state.listAppliedProvisionalInbox(space).map((row) => this.runtime.findOperation(row.operationId))
            .filter((op) => op && op.authorDeviceId === object.targetDeviceId && op.sequence >
              (object.revokeCutoffByActorLane?.[op.replicationLaneId]?.[op.actorIncarnationId] ?? 0))
          const target = { space, deviceId: object.targetDeviceId }
          const checkpointStable = checkpointStableForDevice(this.runtime, target, latestStabilityCoverage(history))
          if (!coverageDominates(object.revokeCutoffByActorLane ?? {}, checkpointStable)) {
            throw new Error('AUTH_FAILED: revoke crosses AuthStabilityCheckpoint')
          }
          const stable = this.state.getCoverage(space).stableGc
          if (affected.some((op) => op && op.sequence <= (stable[op.replicationLaneId]?.[op.actorIncarnationId] ?? 0))) throw new Error('AUTH_FAILED: revoke crosses stable history')
          if (affected.length) {
            if (!this.apply) throw new Error('REBASE_UNSAFE: revocation rollback is not configured')
            this.apply.applyRevocationRollback(space, object.targetDeviceId, object.revokeCutoffByActorLane, now)
          }
        }
        const accepted = object.objectType === 'AUTH_STABILITY_CHECKPOINT' ? checkpointCoverage(object) : null
        if (accepted && !coverageDominates(accepted, latestStabilityCoverage(history))) {
          throw new Error('AUTH_FAILED: stability checkpoint cannot move backwards')
        }
        this.runtime.upsertAuthObject(object, now)
        history.push(object)
        const trustedDeviceId =
          object.objectType === 'SPACE_ROOT'
            ? object.ownerDeviceId
            : ['MEMBER_GRANT', 'MEMBER_REVOKE', 'OWNER_TRANSFER', 'OWNER_RECOVERY'].includes(object.objectType)
              ? object.targetDeviceId
              : null
        if (trustedDeviceId) {
          const trusted = this.state.findTrustedDevice(space, trustedDeviceId)
          if (trusted) {
            const nextState = object.objectType === 'MEMBER_REVOKE' ? 'REVOKED' : 'TRUSTED'
            if (trusted.trustState !== nextState || trusted.authEpoch !== object.authEpoch) {
              this.state.updateTrustedDeviceState(space, trustedDeviceId, nextState, object.authEpoch, now)
            }
            if (nextState === 'REVOKED') {
              const endpoint = this.state.findEndpoint(lanEndpointId(this.state, space, trustedDeviceId))
              if (endpoint && endpoint.syncSpaceId === space && endpoint.enabled) {
                this.state.upsertEndpoint({ ...endpoint, enabled: false, updatedAt: now })
              }
            }
          }
        }
        if (accepted) this.state.promoteStableAuthorization(space, accepted, object.authObjectId)
      }
      for (const object of history) {
        const payload = JSON.parse(object.payloadJson) as Record<string, unknown>
        const device = object.objectType === 'SPACE_ROOT' ? object.ownerDeviceId : object.targetDeviceId
        const publicKey = payload.ownerPublicKeySpkiBase64 ?? payload.publicKeySpkiBase64
        if (device && typeof publicKey === 'string') this.state.registerPeer({
          syncSpaceId: space, deviceId: device, publicKeySpkiBase64: publicKey,
          status: computeActiveGrant(history, device) ? 'ACTIVE' : 'REVOKED',
          authEpoch: history.at(-1)?.authEpoch ?? 0, updatedAt: now,
        })
      }
    })
  }
}

/** 签名只证明来源。逐个校验通道、作者与非负安全整数前缀后，才可比较或推进稳定授权。 */
function checkpointCoverage(proof: SyncAuthProtocolObject): SyncCoverage {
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

/** 读取历史证明也使用同一规则，不因最新证明非法而退回更早的切点。 */
function latestStabilityCoverage(history: SyncAuthProtocolObject[]): SyncCoverage {
  const proof = [...history].reverse().find(entry => entry.objectType === 'AUTH_STABILITY_CHECKPOINT')
  return proof ? checkpointCoverage(proof) : {}
}

interface RevokeTarget { space: string; deviceId: string }

/** 签发和验收撤销使用同一真实作者归属，不能从快照或任意检查点的 actor 名称猜测设备。 */
function checkpointStableForDevice(runtime: SyncRuntimeRepository, target: RevokeTarget, stable: SyncCoverage): SyncCoverage {
  const result: SyncCoverage = {}
  for (const [lane, actors] of Object.entries(stable)) {
    for (const [actor, prefix] of Object.entries(actors)) {
      if (!runtime.actorBelongsTo(target.space, actor, target.deviceId)) continue
      result[lane] ??= {}
      result[lane]![actor] = prefix
    }
  }
  return result
}

/** 保持原有全部 retained；仅对撤销目标补足已签名下限及 ACK 中断前实际入站的连续尾巴。 */
function revokeCutoff(runtime: SyncRuntimeRepository, target: RevokeTarget,
  known: { retained: SyncCoverage; previous: SyncCoverage }): SyncCoverage {
  const stable = checkpointStableForDevice(runtime, target, known.previous)
  const result = mergeSyncCoverage(known.retained, stable)
  const isolated = runtime.isolatedActors(target.space)
  for (const [lane, actors] of Object.entries(stable)) {
    for (const actor of Object.keys(actors)) {
      if (isolated.has(actor)) continue
      const baseline = result[lane]![actor]!
      result[lane]![actor] = runtime.signedTail(target.space, { lane, actor, baseline, receivedFrom: target.deviceId })
    }
  }
  return result
}

function hasProvisionalTail(
  runtime: SyncRuntimeRepository,
  state: SyncStateRepository,
  space: string,
  cut: SyncCoverage,
  newEpoch: number
): boolean {
  return state.listAppliedProvisionalInbox(space)
    .map((row) => runtime.findOperation(row.operationId))
    .some((op) => Boolean(op && (op.authEpoch ?? -1) < newEpoch &&
      op.sequence > (cut[op.replicationLaneId]?.[op.actorIncarnationId] ?? 0)))
}
