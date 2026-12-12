import type { SyncAuthProtocolObject, SyncCoverage, SyncEndpointSession } from '../../shared/sync-protocol'
import type { DesktopAuthLedgerService } from './sync-auth-ledger'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import { computeActiveGrant, type SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'

interface AuthSources {
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  signer: DesktopSyncOperationSigner
  ledger: DesktopAuthLedgerService
}

/** 空间的控制面：先验证再交换；每次接纳账本变化都重新确认 LAN 成员。 */
export class SessionAuth {
  constructor(private readonly sources: AuthSources, private readonly session: SyncEndpointSession,
    private readonly peer: { space: string; now: number; paged: boolean; remoteDeviceId: string }) {}

  /** 曾经签过名的设备不一定还有传输授权。 */
  requireActive(): void {
    const { paged, space, remoteDeviceId } = this.peer
    if (!paged) return
    requireLanMember(this.sources, space, remoteDeviceId)
  }

  /** AUTH 两个方向必须成对提供；先取回撤销，再决定是否可以继续发送。 */
  async exchange(): Promise<void> {
    const { session, sources: { ledger, runtime }, peer: { space, now } } = this
    this.requireActive()
    if (!session.getAuthLedger && !session.pushAuthObjects) return
    if (!session.getAuthLedger || !session.pushAuthObjects) throw new Error('Incomplete AUTH endpoint')
    ledger.append(space, (await session.getAuthLedger()).objects, now)
    this.requireActive()
    const history = runtime.listAuthObjects(space)
    if (!history.length) throw new Error('AUTH_FAILED: confirmed Space root and device grant are required')
    ledger.append(space, (await session.pushAuthObjects(history)).objects, now)
    this.requireActive()
  }

  /** 只有当前 OWNER 能推进稳定证明；无新前缀不产生额外网络轮次。 */
  async checkpoint(): Promise<void> {
    const { ledger, signer } = this.sources
    if (ledger.issueStabilityCheckpoint(this.peer.space, signer, this.peer.now)) await this.exchange()
  }

  /** 恢复接受证明绑定最终发布 ID，不能拿安装用的 preview ID 冒充。 */
  async accept(bundleId: string, verified?: SyncCoverage): Promise<SyncAuthProtocolObject> {
    const { ledger, signer } = this.sources
    const proof = ledger.issueStabilityCheckpoint(this.peer.space, signer, this.peer.now, bundleId, verified)
    if (!proof) throw new Error('REBASE_UNSAFE: current device is not OWNER for recovery acceptance')
    await this.exchange()
    return proof
  }

  /** 维护与空服务器恢复按当前授权判断，不能缓存协商时的角色。 */
  isOwner(): boolean {
    const { runtime } = this.sources
    const device = runtime.findDeviceIdentity()
    return device != null && runtime.findActiveGrant(this.peer.space, device.deviceId)?.isOwner === true
  }
}

/** 重启不依赖新连接，但必须用当前信任和授权事实重新验证原始传输设备。 */
export function requireLanMember(sources: Pick<AuthSources, 'runtime' | 'state'>, space: string, remoteDeviceId: string): void {
  const { state, runtime } = sources
  if (state.findPeer(space, remoteDeviceId)?.status !== 'ACTIVE' ||
    state.findTrustedDevice(space, remoteDeviceId)?.trustState !== 'TRUSTED' ||
    !computeActiveGrant(runtime.listAuthObjects(space), remoteDeviceId)) {
    throw new Error('AUTH_REVOKED: LAN transport peer is not an authorized member')
  }
}
