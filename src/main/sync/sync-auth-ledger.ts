import { lanEndpointId } from './sync-lan-endpoint'
import {
  coverageDominates, mergeSyncCoverage, SYNC_PROTOCOL_VERSION,
  type SyncAuthProtocolObject, type SyncCoverage
} from '../../shared/sync-protocol'
import { canonicalJsonValue } from './sync-operation-canonicalizer'
import { authChange, authorKey, type AuthChange } from './sync-auth-transition'
import { latestStabilityCoverage } from './sync-operation-authorization'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { computeActiveGrant } from './sync-active-grant'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import type { SyncStateRepository } from './sync-state-repository'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'

export { latestStabilityCoverage } from './sync-operation-authorization'

interface CheckpointOptions {
  readonly now?: number
  readonly acceptedSnapshotBundleId?: string
  readonly verifiedExternalCoverage?: SyncCoverage
}

interface LedgerScope {
  readonly space: string
  readonly now: number
}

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

/** 每批授权与其直接影响的业务回滚、设备身份、端点和稳定状态只能一同提交。 */
export class DesktopAuthLedgerService {
  constructor(
    private readonly runtime: SyncRuntimeRepository,
    private readonly state: SyncStateRepository,
    private readonly apply?: Pick<SyncApplyCoordinator, 'applyRevocationRollback'>
  ) {}

  /** 常规同步可确认本机签名日志；恢复证明还需绑定已接受的快照。 */
  issueStabilityCheckpoint(space: string, signer: DesktopSyncOperationSigner,
    options: CheckpointOptions = {}): SyncAuthProtocolObject | null {
    const { now = Date.now(), acceptedSnapshotBundleId, verifiedExternalCoverage } = options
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
      if (canonicalJsonValue(accepted) === canonicalJsonValue(previous) &&
        acceptedSnapshotBundleId == null) return null
      const object = signNext(head, signer, {
        objectType: 'AUTH_STABILITY_CHECKPOINT',
        payloadJson: JSON.stringify({
          acceptedPrefixByActorLane: accepted,
          ...(acceptedSnapshotBundleId ? { acceptedSnapshotBundleId } : {})
        })
      })
      this.commitChanges({ space, now }, history, [object])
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
      this.commitChanges({ space, now: Date.now() }, history, proof ? [proof, revoke] : [revoke])
      return revoke
    })
  }

  /** 重放已有授权也会刷新对端身份，必须在建立历史读视图前获得写锁。 */
  append(space: string, incoming: readonly SyncAuthProtocolObject[], now = Date.now()): void {
    this.runtime.writeTransaction(() => {
      this.commitChanges({ space, now }, this.runtime.listAuthObjects(space), [...incoming].sort(order))
    })
  }

  /** 调用方持有写事务。每条通过验签并完成必要回滚后才成为下一条的可信账本头。 */
  private commitChanges(scope: LedgerScope, previous: readonly SyncAuthProtocolObject[],
    incoming: readonly SyncAuthProtocolObject[]): void {
    const { space, now } = scope
    const history = [...previous]
    for (const entry of incoming) {
      const change = authChange(this.state, { space, history }, entry)
      if (change.kind === 'REPLAY') continue
      if (change.kind === 'REVOKE') this.revokeEffects(scope, history, change)
      if (change.kind === 'EPOCH') this.transitionEpoch(scope, change)
      this.runtime.upsertAuthObject(entry, now)
      history.push(entry)
      if (change.kind === 'STABLE') this.state.promoteStableAuthorization(space, change.coverage, entry.authObjectId)
      else updateTrust(this.state, entry, now)
    }
    refreshPeers(this.state, history, scope)
  }

  /** 旧任期最终接收前缀外的临时效果必须与新任期一同切换。 */
  private transitionEpoch({ space, now }: LedgerScope, change: Extract<AuthChange, { kind: 'EPOCH' }>): void {
    const cut = { newEpoch: change.newEpoch, coverage: change.coverage }
    if (this.apply) this.apply.applyRevocationRollback(space, cut, now)
    else if (this.state.provisionalEffects(space, cut).length) {
      throw new Error('REBASE_UNSAFE: owner transition rollback is not configured')
    }
  }

  /** 撤销不得穿过目标设备已经获得的稳定证明，也不得撤销稳定 GC 已消除来源的操作。 */
  private revokeEffects({ space, now }: LedgerScope, history: readonly SyncAuthProtocolObject[],
    change: Extract<AuthChange, { kind: 'REVOKE' }>): void {
    const { deviceId, coverage } = change
    const targetProof = checkpointStableForDevice(this.runtime, { space, deviceId }, latestStabilityCoverage(history))
    if (!coverageDominates(coverage, targetProof)) throw new Error('AUTH_FAILED: revoke crosses AuthStabilityCheckpoint')
    const cut = { deviceId, coverage }
    const affected = this.state.provisionalEffects(space, cut)
    if (!affected.length) return
    const stable = this.state.getCoverage(space).stableGc
    if (affected.some(op => op.sequence <= (stable[op.replicationLaneId]?.[op.actorIncarnationId] ?? 0))) {
      throw new Error('AUTH_FAILED: revoke crosses stable history')
    }
    if (!this.apply) throw new Error('REBASE_UNSAFE: revocation rollback is not configured')
    this.apply.applyRevocationRollback(space, cut, now)
  }
}

/** 仅更新已经配对的本地信任；撤销同步禁用该空间的 LAN 端点，不触碰其他空间。 */
function updateTrust(state: SyncStateRepository, entry: SyncAuthProtocolObject, now: number): void {
  const { syncSpaceId, authEpoch } = entry
  const deviceId = entry.objectType === 'SPACE_ROOT' ? entry.ownerDeviceId : entry.targetDeviceId
  if (!deviceId) return
  const trusted = state.findTrustedDevice(syncSpaceId, deviceId)
  if (!trusted) return
  const trustState = entry.objectType === 'MEMBER_REVOKE' ? 'REVOKED' : 'TRUSTED'
  if (trusted.trustState !== trustState || trusted.authEpoch !== authEpoch) {
    state.updateTrustedDeviceState({ syncSpaceId, deviceId, trustState, authEpoch, lastSeenAt: now })
  }
  if (trustState !== 'REVOKED') return
  const endpoint = state.findEndpoint(lanEndpointId(state, syncSpaceId, deviceId))
  if (endpoint?.syncSpaceId === syncSpaceId && endpoint.enabled) {
    state.upsertEndpoint({ ...endpoint, enabled: false, updatedAt: now })
  }
}

/** 重放也应修正目录。每台设备只写最后一次登记的密钥，状态则按完整历史计算。 */
function refreshPeers(state: SyncStateRepository, history: SyncAuthProtocolObject[], { space, now }: LedgerScope): void {
  const keys = new Map<string, string>()
  for (const entry of history) {
    const deviceId = entry.objectType === 'SPACE_ROOT' ? entry.ownerDeviceId : entry.targetDeviceId
    if (!deviceId) continue
    const key = authorKey(entry)
    if (typeof key === 'string') keys.set(deviceId, key)
  }
  for (const [deviceId, publicKeySpkiBase64] of keys) {
    state.registerPeer({
      syncSpaceId: space, deviceId, publicKeySpkiBase64,
      status: computeActiveGrant(history, deviceId) ? 'ACTIVE' : 'REVOKED',
      authEpoch: history.at(-1)!.authEpoch, updatedAt: now
    })
  }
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
