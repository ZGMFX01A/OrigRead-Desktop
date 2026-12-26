import { lanEndpointId } from './sync-lan-endpoint'
import { randomUUID } from 'node:crypto'
import type { SyncAuthLedgerPage, SyncAuthProtocolObject } from '../../shared/sync-protocol'
import type { SyncStateRepository, SyncTrustedDeviceRecord } from './sync-state-repository'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { computeActiveGrant } from './sync-active-grant'
import type { DesktopAuthLedgerService } from './sync-auth-ledger'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import type { ActivePairingSession, PairingSessions } from './pairing-sessions'
import { formatSyncUrl, SYNC_PROTOCOL_VERSION } from './sync-pairing'

export interface PairingStorage {
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  authLedger: DesktopAuthLedgerService
  signer: DesktopSyncOperationSigner
  prepareJoinedSpaceIdentities?: (syncSpaceId: string, localAccountId: number, now: number) => void
}

// 与 AUTH 账本相同的 epoch、序号顺序，早期记录缺少 authSequence 时按首项处理。
function compareAuthorization(a: SyncAuthProtocolObject, b: SyncAuthProtocolObject): number {
  return a.authEpoch - b.authEpoch || (a.authSequence ?? 0) - (b.authSequence ?? 0)
}

/** 仅匹配当前授权记录和该安装的密钥，损坏的授权载荷必须中断事务。 */
function matchesGrant(history: SyncAuthProtocolObject[], session: ActivePairingSession): boolean {
  const grant = computeActiveGrant(history, session.remoteDeviceId)
  if (!grant) return false
  const object = history.find(entry => entry.authObjectId === grant.authGrantId)
  if (!object) throw new Error('AUTH_FAILED: active grant is missing')
  const target = object.objectType === 'SPACE_ROOT' ? object.ownerDeviceId : object.targetDeviceId
  const payload = JSON.parse(object.payloadJson) as Record<string, unknown>
  return target === session.remoteDeviceId &&
    (payload.publicKeySpkiBase64 ?? payload.ownerPublicKeySpkiBase64) === session.remoteStaticPublicKey
}

/** 在唯一写事务中核实绑定、授权、目标空间及信任，不在事务内等待网络。 */
export class PairingTrust {
  constructor(private readonly storage: PairingStorage, private readonly sessions: PairingSessions) {}

  /** 只有有效 OWNER 能直接授予成员资格；加入方需先从对端读取授权历史。 */
  isOwner(session: ActivePairingSession): boolean {
    const history = this.storage.runtime.listAuthObjects(session.syncSpaceId)
    const id = session.origin.deviceId
    return history.at(-1)?.ownerDeviceId === id && computeActiveGrant(history, id)?.isOwner === true
  }

  /** 在数据库获得写权后再次确认来源，不允许抢占另一账户的空间。 */
  commit(session: ActivePairingSession, page?: SyncAuthLedgerPage): void {
    this.storage.runtime.writeTransaction(() => {
      this.sessions.requireOrigin(session.origin)
      const now = Date.now()
      if (session.expiresAt <= now) throw new Error('Pairing session expired before durable authorization completed')
      const target = this.storage.runtime.findBindingBySpace(session.syncSpaceId)
      if (target && target.localAccountId !== session.origin.binding.localAccountId) {
        throw new Error('PAIRING_SPACE_ALREADY_BOUND: Target Sync Space belongs to another local account')
      }
      if (page) this.importAuthorization(session, page, now)
      this.join(session, now)
      const epoch = this.authorize(session)
      this.recordTrust(session, now, epoch)
    })
  }

  /** 只接受完整同空间历史；签名检查交由 AUTH 账本，首次引导额外固定 OWNER。 */
  private importAuthorization(session: ActivePairingSession, page: SyncAuthLedgerPage, now: number): void {
    const { objects } = page
    if (!Array.isArray(objects) || !objects.length) throw new Error('AUTH_FETCH_FAILED: peer returned no Space authorization history')
    if (objects.some(item => item?.syncSpaceId !== session.syncSpaceId)) {
      throw new Error('AUTH_SPACE_MISMATCH: peer returned authorization for another Space')
    }
    const history = [...objects].sort(compareAuthorization)
    const root = history[0]!
    const head = history.at(-1)!
    if (root.objectType !== 'SPACE_ROOT') throw new Error('AUTH_FETCH_FAILED: peer history does not begin with SPACE_ROOT')
    if (page.authEpoch !== head.authEpoch || page.ownerDeviceId !== head.ownerDeviceId) {
      throw new Error('AUTH_FETCH_FAILED: peer metadata does not match its signed authorization history')
    }
    if (!this.storage.runtime.listAuthObjects(session.syncSpaceId).some(item => item.objectType === 'SPACE_ROOT')) {
      this.verifyBootstrap(session, root)
    }
    // 引导用的 peer 只在外层事务内可见，授权失败与其一起回滚。
    this.storage.state.registerPeer({
      syncSpaceId: session.syncSpaceId, deviceId: session.remoteDeviceId, publicKeySpkiBase64: session.remoteStaticPublicKey,
      status: 'ACTIVE', authEpoch: root.authEpoch, updatedAt: now
    })
    this.storage.authLedger.append(session.syncSpaceId, objects, now)
  }

  /** 新空间必须经由与已核对公钥相同的 OWNER 引导。 */
  private verifyBootstrap(session: ActivePairingSession, root: SyncAuthProtocolObject): void {
    const payload = JSON.parse(root.payloadJson) as Record<string, unknown>
    const key = payload.ownerPublicKeySpkiBase64 ?? payload.publicKeySpkiBase64
    if (root.authorDeviceId !== session.remoteDeviceId || root.ownerDeviceId !== session.remoteDeviceId ||
        key !== session.remoteStaticPublicKey) {
      throw new Error('AUTH_BOOTSTRAP_FAILED: a new Space must be joined through its current owner device')
    }
  }

  /** 加入新空间清理旧基线并补齐本地标识，同空间配对仍需确保 actor 存在。 */
  private join(session: ActivePairingSession, now: number): void {
    const { origin: { binding, deviceId }, syncSpaceId } = session
    const { runtime, prepareJoinedSpaceIdentities } = this.storage
    if (binding.syncSpaceId !== syncSpaceId) {
      runtime.clearSpaceJoinBootstrap(binding.localAccountId)
      prepareJoinedSpaceIdentities?.(syncSpaceId, binding.localAccountId, now)
      runtime.upsertBinding({ ...binding, syncSpaceId, lifecycleState: 'ACTIVE', updatedAt: now })
    }
    if (!runtime.findActiveActor(syncSpaceId)) {
      runtime.insertActor({
        actorIncarnationId: randomUUID(), syncSpaceId, deviceId, status: 'ACTIVE', createdAt: now, retiredAt: null
      })
    }
  }

  /** 既有有效授权不重复写；仅当前 OWNER 可为更换密钥的设备创建新授权。 */
  private authorize(session: ActivePairingSession): number {
    const { syncSpaceId, origin: { deviceId }, remoteDeviceId: targetDeviceId, remoteStaticPublicKey } = session
    const history = this.storage.runtime.listAuthObjects(syncSpaceId)
    const head = history.at(-1)
    if (!head || !history.some(entry => entry.objectType === 'SPACE_ROOT')) {
      throw new Error('OWNER_APPROVAL_REQUIRED: Sync Space has no verified AUTH root')
    }
    const localGrant = computeActiveGrant(history, deviceId)
    if (!localGrant) throw new Error('AUTH_FAILED: this device is not currently authorized in the Sync Space')
    if (matchesGrant(history, session)) return head.authEpoch
    if (!localGrant.isOwner || head.ownerDeviceId !== deviceId) {
      throw new Error('OWNER_APPROVAL_REQUIRED: the Space owner must authorize this device key before pairing')
    }
    if (!targetDeviceId.trim() || !remoteStaticPublicKey.trim()) throw new Error('AUTH_FAILED: pairing target identity is incomplete')
    // 复用账本签名规范，不在配对模块再维护摘要与对象 ID 算法。
    const grant = this.storage.signer.signAuth({
      protocolVersion: SYNC_PROTOCOL_VERSION, authObjectId: 'pending', syncSpaceId, authEpoch: head.authEpoch,
      authSequence: (head.authSequence ?? 0) + 1, objectType: 'MEMBER_GRANT', authorDeviceId: deviceId,
      ownerDeviceId: head.ownerDeviceId, targetDeviceId, previousEpochFinalAcceptedPrefixByActorLane: {},
      payloadJson: JSON.stringify({ targetDeviceId, publicKeySpkiBase64: remoteStaticPublicKey }),
      payloadHash: 'pending', signingDigest: 'pending', authorSignature: 'pending'
    })
    this.storage.authLedger.append(syncSpaceId, [grant])
    return grant.authEpoch
  }

  /** 授权与信任、监听端身份及 LAN 端点共享同一提交点。 */
  private recordTrust(session: ActivePairingSession, now: number, authEpoch: number): void {
    const { state } = this.storage
    const trustedRecord: SyncTrustedDeviceRecord = {
      id: `${session.syncSpaceId}:${session.remoteDeviceId}`,
      syncSpaceId: session.syncSpaceId,
      deviceId: session.remoteDeviceId,
      staticPublicKey: session.remoteStaticPublicKey,
      fingerprint: session.remoteFingerprint,
      displayName: session.remoteDisplayName,
      platform: session.remotePlatform,
      trustState: 'TRUSTED',
      pairedAt: now,
      lastSeenAt: now,
      authEpoch
    }
    state.upsertTrustedDevice(trustedRecord)
    state.registerPeer({
      syncSpaceId: session.syncSpaceId,
      deviceId: session.remoteDeviceId,
      publicKeySpkiBase64: session.remoteStaticPublicKey,
      status: 'ACTIVE',
      authEpoch,
      updatedAt: now
    })

    // 自动添加或更新该设备的 LAN 端点配置（RFC 3986/6874 IPv6 安全 URL，B24）
    const endpointId = lanEndpointId(state, session.syncSpaceId, session.remoteDeviceId)
    const endpointUrl = formatSyncUrl(session.remoteEndpoint.host, session.remoteEndpoint.port)
    const existingEndpoint = state.findEndpoint(endpointId)
    state.upsertEndpoint({
      endpointId,
      syncSpaceId: session.syncSpaceId,
      kind: 'LAN',
      url: endpointUrl,
      displayName: session.remoteDisplayName,
      enabled: true,
      localBindAddress: session.remoteEndpoint.localBindAddress ?? null,
      createdAt: existingEndpoint?.createdAt ?? now,
      updatedAt: now,
      lastError: null
    })
  }
}
