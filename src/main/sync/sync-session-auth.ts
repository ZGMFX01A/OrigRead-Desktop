import type { SyncAuthProtocolObject, SyncCoverage, SyncEndpointSession } from '../../shared/sync-protocol'
import type { DesktopAuthLedgerService } from './sync-auth-ledger'
import { canonicalAuthObjectContent } from './sync-auth-wire'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { computeActiveGrant } from './sync-active-grant'
import type { SyncStateRepository } from './sync-state-repository'

interface AuthSources {
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  signer: DesktopSyncOperationSigner
  ledger: DesktopAuthLedgerService
}

/** 与正式账本保持相同判定顺序：先验证远端对象，再区分跨空间与同空间分叉。 */
function requireSameAuthObject(space: string, local: SyncAuthProtocolObject, remote: SyncAuthProtocolObject): void {
  const content = canonicalAuthObjectContent(remote)
  if (remote.syncSpaceId !== space) throw new Error('AUTH_SPACE_MISMATCH')
  if (content !== canonicalAuthObjectContent(local)) throw new Error('AUTH_COLLISION: divergent AUTH history')
}

/** GET 与 POST 都返回有序的整条历史。先核实公共段，不能把冲突当成需要补发的缺口。 */
function remoteSuffix(space: string, local: SyncAuthProtocolObject[], remote: SyncAuthProtocolObject[]): SyncAuthProtocolObject[] {
  if (!Array.isArray(remote)) throw new Error('AUTH_FAILED: invalid AUTH history')
  const shared = Math.min(local.length, remote.length)
  for (let index = 0; index < shared; index++) {
    requireSameAuthObject(space, local[index]!, remote[index]!)
  }
  // 账本允许独立提交的批次乱序和重放；完整历史则不能靠排序、去重掩盖缺项。
  for (let index = Math.max(shared, 1); index < remote.length; index++) {
    const previous = remote[index - 1]!
    const next = remote[index]!
    if (next.authEpoch < previous.authEpoch ||
      (next.authEpoch === previous.authEpoch && (next.authSequence ?? 0) <= (previous.authSequence ?? 0))) {
      throw new Error('AUTH_SEQUENCE_GAP: expected ordered AUTH history')
    }
  }
  return remote.slice(shared)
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
    const remote = await session.getAuthLedger()
    // 空批次仍由正式账本刷新成员投影。撤销必须先落库，随后才可决定是否发送。
    ledger.append(space, remoteSuffix(space, runtime.listAuthObjects(space), remote.objects), now)
    this.requireActive()
    const history = runtime.listAuthObjects(space)
    if (!history.length) throw new Error('AUTH_FAILED: confirmed Space root and device grant are required')
    const pending = history.slice(remote.objects.length)
    if (!pending.length) return

    // 稳定证明与撤销不可拆批；完整回执必须覆盖本次提交，允许并发追加已签名的尾巴。
    const receipt = await session.pushAuthObjects(pending)
    const incoming = remoteSuffix(space, history, receipt.objects)
    if (receipt.objects.length < history.length) throw new Error('AUTH_FAILED: incomplete AUTH commit receipt')
    ledger.append(space, incoming, now)
    this.requireActive()
  }

  /** 只有当前 OWNER 能推进稳定证明；无新前缀不产生额外网络轮次。 */
  async checkpoint(): Promise<void> {
    const { ledger, signer } = this.sources
    if (ledger.issueStabilityCheckpoint(this.peer.space, signer, { now: this.peer.now })) await this.exchange()
  }

  /** 恢复接受证明绑定最终发布 ID，不能拿安装用的 preview ID 冒充。 */
  async accept(bundleId: string, verified?: SyncCoverage): Promise<SyncAuthProtocolObject> {
    const { ledger, signer } = this.sources
    const proof = ledger.issueStabilityCheckpoint(this.peer.space, signer, {
      now: this.peer.now, acceptedSnapshotBundleId: bundleId, verifiedExternalCoverage: verified
    })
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
