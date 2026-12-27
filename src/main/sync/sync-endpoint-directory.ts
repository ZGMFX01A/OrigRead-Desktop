import { randomUUID } from 'node:crypto'
import type { SecretStore } from '../security/secret-store'
import type { SyncEndpointConfig, SyncEndpointInput } from '../../shared/sync-control'
import type { SyncAuthProtocolObject, SyncDiscoveredPeer } from '../../shared/sync-protocol'
import type { SyncApplicationLifetime, EndpointProbe } from './sync-application-lifetime'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncEndpointConfigRecord, SyncStateRepository, SyncTrustedDeviceRecord } from './sync-state-repository'
import { lanDeviceId, lanEndpointId } from './sync-lan-endpoint'
import { SyncEndpointUrl } from './sync-endpoint-url'
import { cloudAddress, provisionServer } from './sync-cloud-endpoint'
import { upgradeLegacyLanEndpointUrl } from './sync-outbound-attempt'

/** 本机凭据存储键由端点主键隔离。 */
const TOKEN_PREFIX = 'origread.sync.endpoint.token.'
/** 同步设置页保存的端点显示名长度。 */
const DISPLAY_NAME_LIMIT = 200

interface EndpointAccess {
  readonly runtime: SyncRuntimeRepository
  readonly state: SyncStateRepository
  readonly secrets: SecretStore
  readonly lifetime: SyncApplicationLifetime
  readonly account: () => number
  readonly cancel: (id: string) => Promise<void>
}

/** 管理端点归属、配置、游标和凭据的共同生命周期，发现只能更新已核验的地址。 */
export class SyncEndpointDirectory {
  constructor(private readonly access: EndpointAccess) {}

  token(endpointId: string): string {
    return this.access.secrets.get(TOKEN_PREFIX + endpointId)
  }

  list(space: string): SyncEndpointConfig[] {
    return this.access.state.listEndpoints(space).map(toEndpoint)
  }

  /** 用户只在空服务器上提交一次设置令牌。网络失败或账户切换都不能留下错误的绑定。 */
  async connectEndpoint(input: SyncEndpointInput): Promise<SyncEndpointConfig> {
    if (input.kind !== 'SERVER') {
      this.access.lifetime.requireOpen(true)
      return this.configureEndpoint(input)
    }
    const endpointId = input.endpointId?.trim()
    return this.access.lifetime.probe({ lan: false, endpointId }, probe => this.connect({ ...input, endpointId }, probe.signal))
  }

  /** 网络初始化与配置落库共享应用生命周期；退出期间不再新建绑定。 */
  private async connect(input: SyncEndpointInput, signal: AbortSignal): Promise<SyncEndpointConfig> {
    const account = this.access.account()
    const space = this.access.runtime.findBinding(account)?.syncSpaceId
    if (!space || input.syncSpaceId !== space) throw new Error('请先在当前本地账户启用同步')
    const url = cloudAddress(input.url)
    if (input.setupToken) {
      const original = input.endpointId ? this.access.state.findEndpoint(input.endpointId) : null
      this.requireEndpointOwner(input, original)
      const root = this.provisioningRoot(space)
      // 初始化可跨越删除、编辑或切换账户；迟到的回执不能覆盖更新后的目标。
      await provisionServer({ url, root, token: input.setupToken, signal })
      signal.throwIfAborted()
      if (input.endpointId && this.access.state.findEndpoint(input.endpointId)?.url !== original?.url) {
        throw new Error('服务器地址已变更，请重新连接')
      }
    }
    if (account !== this.access.account() || this.access.runtime.findBinding(account)?.syncSpaceId !== space) {
      throw new Error('同步空间已切换，请重新连接')
    }
    return this.configureEndpoint({ ...input, url })
  }

  /** 建库证明只能使用当前设备创建的空间根，不可用已配对成员代替。 */
  private provisioningRoot(space: string): SyncAuthProtocolObject {
    const history = this.access.runtime.listAuthObjects(space)
    const root = history[0]
    const local = this.access.runtime.findDeviceIdentity()?.deviceId
    if (root?.objectType !== 'SPACE_ROOT' || root.authorDeviceId !== local || history.at(-1)?.ownerDeviceId !== local) {
      throw new Error('请在创建该同步空间的设备上初始化服务器')
    }
    return root
  }

  /** 初始化前及配置提交时核验归属，不能把现有端点移交其他空间或传输类型。 */
  private requireEndpointOwner(input: SyncEndpointInput, existing: SyncEndpointConfigRecord | null): void {
    if (existing && (existing.kind !== input.kind || existing.syncSpaceId !== input.syncSpaceId)) {
      throw new Error('端点不能更改所属空间或传输类型')
    }
  }

  /** 仅历史 LAN 地址按原端口规则升级，云端点保留用户指定的协议。 */
  private endpointAddress(input: SyncEndpointInput): SyncEndpointUrl {
    const parsed = new SyncEndpointUrl(input.url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Sync endpoint URL must use http or https')
    if ((input.kind === 'LAN' || input.kind === 'MANUAL') && parsed.protocol === 'http:') {
      upgradeLegacyLanEndpointUrl(parsed)
    }
    return parsed
  }

  /** 只在 LAN 设备键冲突时分配空间键；云端和手工配置的普通标识原样使用。 */
  private resolveEndpointId(input: SyncEndpointInput): string {
    const id = input.endpointId?.trim() || randomUUID()
    const device = input.kind === 'LAN' ? lanDeviceId(input.syncSpaceId, id) : null
    return device ? lanEndpointId(this.access.state, input.syncSpaceId, device) : id
  }

  /** 保留同一端点的本地网卡；换目标地址时不得沿用原有凭据和游标。 */
  configureEndpoint(input: SyncEndpointInput): SyncEndpointConfig {
    this.access.account()
    const now = Date.now()
    const endpointId = this.resolveEndpointId(input)
    const existing = this.access.state.findEndpoint(endpointId)
    this.requireEndpointOwner(input, existing)
    const parsed = this.endpointAddress(input)
    const normalizedUrl = parsed.toString()
    if (existing && existing.url !== normalizedUrl) {
      this.access.state.deleteCursor(endpointId)
      this.access.secrets.delete(`${TOKEN_PREFIX}${endpointId}`)
    }
    const record: SyncEndpointConfigRecord = {
      endpointId, syncSpaceId: input.syncSpaceId, kind: input.kind, url: normalizedUrl,
      // 手动探测选出的网卡用于正式 TLS 连接；普通编辑省略该字段时保留原绑定。
      localBindAddress: input.localBindAddress === undefined ? existing?.localBindAddress : input.localBindAddress,
      displayName: input.displayName.trim().slice(0, DISPLAY_NAME_LIMIT) || parsed.host, enabled: input.enabled ?? true,
      createdAt: existing?.createdAt ?? now, updatedAt: now, lastError: null
    }
    this.access.state.upsertEndpoint(record)
    if (input.accessToken !== undefined) this.access.secrets.put(`${TOKEN_PREFIX}${endpointId}`, input.accessToken)
    return toEndpoint(record)
  }

  /** 删除先撤销执行权，等已发起的协议不再写游标后再移除端点及凭据。 */
  async removeEndpoint(endpointId: string): Promise<void> {
    return this.access.lifetime.use(false, async () => {
      const endpoint = this.access.state.findEndpoint(endpointId)
      if (endpoint) this.access.state.upsertEndpoint({ ...endpoint, enabled: false, updatedAt: Date.now() })
      this.access.lifetime.invalidateProbes(endpointId)
      await this.access.cancel(endpointId)
      // 排空在途会话期间新开始的探测也早于本次删除提交。
      this.access.lifetime.invalidateProbes(endpointId)
      this.access.state.deleteCursor(endpointId)
      this.access.state.deleteEndpoint(endpointId)
      this.access.secrets.delete(TOKEN_PREFIX + endpointId)
    })
  }

  /** 地址选择与更新在同一写事务中完成，防止覆盖并行创建的其他空间端点。 */
  refreshAddress(matched: SyncTrustedDeviceRecord, peer: SyncDiscoveredPeer,
    discovery: { url: string; probe: EndpointProbe }): string {
    return this.access.runtime.writeTransaction(() => this.updatePeerAddress(matched, peer, discovery))
  }

  /** 仅在地址或绑定实际变化时写入，保留用户禁用设置。 */
  private updatePeerAddress(matched: SyncTrustedDeviceRecord, peer: SyncDiscoveredPeer,
    { url, probe }: { url: string; probe: EndpointProbe }): string {
    const space = matched.syncSpaceId
    const endpointId = lanEndpointId(this.access.state, space, matched.deviceId)
    probe.requireCurrent(endpointId)
    const existing = this.access.state.findEndpoint(endpointId)
    const localBindAddress = peer.localBindAddress ?? null
    if (existing?.url === url && existing.localBindAddress === localBindAddress && existing.syncSpaceId === space) return endpointId
    this.access.state.upsertEndpoint({
      endpointId, syncSpaceId: space, kind: 'LAN', url, displayName: peer.displayName,
      enabled: existing?.enabled ?? true, localBindAddress, lastError: null,
      createdAt: existing?.createdAt ?? Date.now(), updatedAt: Date.now()
    })
    return endpointId
  }
}

/** IPC 投影不携带令牌和内部持久化时间。 */
function toEndpoint(value: SyncEndpointConfigRecord): SyncEndpointConfig {
  return {
    endpointId: value.endpointId, syncSpaceId: value.syncSpaceId, kind: value.kind, url: value.url,
    displayName: value.displayName, enabled: value.enabled,
    localBindAddress: value.localBindAddress ?? null,
    lastError: value.lastError
  }
}
