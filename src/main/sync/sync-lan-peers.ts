import type { SyncDesktopRunResult, SyncDiscoverySnapshot, SyncManualResult, SyncPeerCandidate } from '../../shared/sync-control'
import type { SyncDiscoveredPeer } from '../../shared/sync-protocol'
import { EndpointProbeRemovedError, type EndpointProbe, type SyncApplicationLifetime } from './sync-application-lifetime'
import { DISCOVERY_MS, type DesktopMdnsDiscoveryProvider } from './sync-discovery'
import { SyncEndpointUrl } from './sync-endpoint-url'
import { lanEndpointId } from './sync-lan-endpoint'
import { LanInterfaces } from './sync-lan-interfaces'
import type { SyncLanPeerTlsClient } from './sync-lan-tls'
import type { DesktopPairingCoordinator } from './sync-pairing-coordinator'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository, SyncTrustedDeviceRecord } from './sync-state-repository'
import type { SyncEndpointDirectory } from './sync-endpoint-directory'

/** 手动探测沿用原有的握手与健康检查等待窗口。 */
const MANUAL_PROBE_MS = 3_000
/** 引导端口的后一位保留给 TLS。 */
const MAX_BOOTSTRAP_PORT = 65_534
/** 手填主机未提供端口时使用的引导端口。 */
const DEFAULT_MANUAL_PORT = 8787

interface PeerAccess {
  readonly state: SyncStateRepository
  readonly runtime: SyncRuntimeRepository
  readonly endpoints: Pick<SyncEndpointDirectory, 'configureEndpoint' | 'refreshAddress'>
  readonly pairing: DesktopPairingCoordinator
  readonly lifetime: SyncApplicationLifetime
  readonly discovery: Pick<DesktopMdnsDiscoveryProvider, 'discover'>
  readonly connect: typeof SyncLanPeerTlsClient.connect
  readonly discoveryId: () => string | null
  readonly localAccountId: () => number
  readonly requireAccount: () => number
  readonly run: (id: string, signal: AbortSignal, beforeStart: () => void) => Promise<SyncDesktopRunResult>
}

/** 统一匿名广播与手填地址的身份挑战，只有受信设备才能直接进入同步队列。 */
export class SyncLanPeers {
  constructor(private readonly deps: PeerAccess) {}

  /** 发现与生命周期共同取消，避免停用后写入过期地址。 */
  async discoverLan(timeoutMs = DISCOVERY_MS, signal?: AbortSignal): Promise<SyncDiscoverySnapshot> {
    return this.deps.lifetime.probe({ lan: true, signal }, probe => this.scanLan(timeoutMs, probe))
  }

  /** 发现跨越 mDNS 和 TLS 请求，旧代次结果不得写入端点配置。 */
  private async scanLan(timeoutMs: number, probe: EndpointProbe): Promise<SyncDiscoverySnapshot> {
    const { signal } = probe
    const discovered = await this.deps.discovery.discover(timeoutMs, signal)
    signal.throwIfAborted()
    const candidates = discovered.peers.filter(peer => peer.deviceId !== this.deps.discoveryId())
    const binding = this.deps.runtime.findBinding(this.deps.localAccountId())
    if (!binding) return { ...discovered, peers: candidates }
    const peers: SyncPeerCandidate[] = []
    let diagnostic = discovered.diagnostic
    // 逐个挑战长期公钥，匿名广播只提供候选地址，不能直接更新已信任设备。
    for (const peer of candidates) {
      signal.throwIfAborted()
      try {
        peers.push(await this.refreshPeer(peer, binding.syncSpaceId, probe))
      } catch (error) {
        // 取消停止整轮；已删除的目标不再参与发现，普通故障保留首条诊断。
        signal.throwIfAborted()
        peers.push(peer)
        if (error instanceof EndpointProbeRemovedError) continue
        const message = error instanceof Error ? error.message : String(error)
        diagnostic ??= { code: 'TLS_PEER_UNAVAILABLE', message, retryable: true, at: Date.now() }
      }
    }
    return { peers, diagnostic }
  }

  /** 握手后用最新信任状态核验身份，避免等待网络期间撤销的设备更新地址。 */
  private async refreshPeer(peer: SyncDiscoveredPeer, space: string, probe: EndpointProbe): Promise<SyncPeerCandidate> {
    if (peer.protocol !== 'https') throw new Error('Discovered peer does not advertise the required TLS transport; update the peer app before pairing')
    if (peer.port < 1 || peer.port > MAX_BOOTSTRAP_PORT) throw new Error('Discovered LAN bootstrap port cannot be paired with a TLS port')
    const url = formatSyncUrl(peer.host, peer.port + 1)
    const matched = await this.probePeer({ url, localBindAddress: peer.localBindAddress, manual: false }, space, probe)
    probe.signal.throwIfAborted()
    if (!matched) return peer
    // 地址选择与落库同一写事务，不能覆盖并行建立的其他空间端点。
    const endpointId = this.deps.endpoints.refreshAddress(matched, peer, { url, probe })
    return { ...peer, verified: { deviceId: matched.deviceId, endpointId } }
  }

  /** 手动连接和自动发现都须通过 TLS 挑战与健康探测，未知设备只允许走后续配对。 */
  private async probePeer(input: { url: string; localBindAddress?: string; manual: boolean }, space: string,
    probe: EndpointProbe): Promise<SyncTrustedDeviceRecord | null> {
    const { signal } = probe
    const timeout = input.manual ? MANUAL_PROBE_MS : DISCOVERY_MS
    const tls = await this.deps.connect(input.url, {
      timeoutMs: timeout, localAddress: input.localBindAddress, signal
    })
    try {
      signal.throwIfAborted()
      // 设备真实身份首次可见，避免删除后再向旧目标发送健康请求。
      probe.requireCurrent(lanEndpointId(this.deps.state, space, tls.identity.deviceId))
      const health = await tls.fetch(input.url + '/healthz', { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) })
      await health.body?.cancel()
      signal.throwIfAborted()
      if (!health.ok) throw new Error(`TLS health check failed: HTTP ${health.status}`)
      probe.requireCurrent(lanEndpointId(this.deps.state, space, tls.identity.deviceId))
      const peer = this.deps.state.findTrustedDevice(space, tls.identity.deviceId)
      if (!peer) return null
      if (peer.trustState !== 'TRUSTED') {
        if (input.manual) return null
        throw new Error('LAN peer trust is revoked; pair again before syncing')
      }
      if (peer.staticPublicKey !== tls.identity.publicKeySpkiBase64) {
        throw new Error('LAN peer identity key changed; pair this device again before syncing')
      }
      return peer
    } finally {
      tls.close()
    }
  }

  /** 非信任设备只发起 SAS 配对，已受信设备更新地址并发起独立的手动同步。 */
  async connectManual(urlOrHost: string): Promise<SyncManualResult> {
    return this.deps.lifetime.probe({ lan: true }, probe => this.probeManual(urlOrHost, probe))
  }

  /** 手动探测属于当前 LAN 代次，停用期间不能再发起配对或启动同步。 */
  private async probeManual(urlOrHost: string, probe: EndpointProbe): Promise<SyncManualResult> {
    const { signal } = probe
    this.deps.requireAccount()
    const { parsed, targetPort } = parseManualHost(urlOrHost)
    const origin = this.deps.pairing.captureOrigin()
    const { binding } = origin
    const targetHost = parsed.socketHostname
    const secureBaseUrl = formatSyncUrl(targetHost, targetPort + 1)
    const localBindAddress = new LanInterfaces().manualBindAddress(targetHost)
    let peer: SyncTrustedDeviceRecord | null
    try {
      peer = await this.probePeer({ url: secureBaseUrl, localBindAddress, manual: true }, binding.syncSpaceId, probe)
    } catch (error) {
      // 用户取消、删除与真实探测失败分开报告，保留底层网络原因。
      signal.throwIfAborted()
      if (error instanceof EndpointProbeRemovedError) throw error
      throw new Error(`PEER_UNREACHABLE: Cannot connect to manual endpoint (${parsed.host}). Note: Manual connection cannot bypass AP isolation, firewall blocks, or VPN routing conflicts. Detail: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    signal.throwIfAborted()
    this.deps.pairing.requireOrigin(origin)
    if (!peer) {
      // 未信任设备：触发 SAS 配对握手流程并通知用户
      const session = await this.deps.pairing.initiatePairing(
        targetHost,
        targetPort,
        { localBindAddress, origin }
      )
      // 主进程已发布配对状态，连接回执不重复发送或记录 SAS。
      return { pairingSessionId: session.sessionId }
    }

    const endpointId = lanEndpointId(this.deps.state, binding.syncSpaceId, peer.deviceId)
    probe.requireCurrent(endpointId)
    // 取得写权后复核原绑定，防止另一连接已经暂停或重建该空间。
    const endpointConfig = this.deps.runtime.writeTransaction(() => {
      this.deps.pairing.requireOrigin(origin)
      return this.deps.endpoints.configureEndpoint({
        endpointId,
        syncSpaceId: binding.syncSpaceId,
        kind: 'LAN',
        url: secureBaseUrl,
        displayName: `Manual (${parsed.host})`,
        enabled: true,
        // 手动探测未绑定网卡表示由系统选路，与编辑时省略网卡字段不同。
        localBindAddress: localBindAddress ?? null
      })
    })
    const current = AbortSignal.any([signal, origin.signal])
    return this.deps.run(endpointConfig.endpointId, current, () => this.deps.pairing.requireOrigin(origin))
  }
}

/** 补齐手动地址，裸 IPv6 按不带端口解析，已带方括号的地址保留显式端口。 */
function parseManualHost(input: string): { parsed: SyncEndpointUrl; targetPort: number } {
  const parsed = new SyncEndpointUrl(normalizeManualUrl(input.trim()))
  if (parsed.protocol === 'http:') parsed.protocol = 'https:'
  if (parsed.protocol !== 'https:') throw new Error('Manual LAN peer must use HTTPS')
  const targetPort = parsed.port ? Number(parsed.port) : DEFAULT_MANUAL_PORT
  if (!Number.isSafeInteger(targetPort) || targetPort < 1 || targetPort > MAX_BOOTSTRAP_PORT) {
    throw new Error('LAN bootstrap port must be between 1 and 65534')
  }
  return { parsed, targetPort }
}

/** 仅没有协议的手填地址需补默认端口和 IPv6 zone 转义。 */
function normalizeManualUrl(host: string): string {
  let url = host
  if (!host.startsWith('http://') && !host.startsWith('https://')) {
    const bareV6 = !host.startsWith('[') && host.split(':').length > 2
    const address = bareV6 ? '[' + host.replaceAll('%', '%25') + ']' : host
    const hasPort = address.slice(address.indexOf(']') + 1).includes(':')
    url = 'https://' + address + (hasPort ? '' : ':' + DEFAULT_MANUAL_PORT)
  }
  return url
}

/**
 * 格式化局域网同步服务基础 URL，规范处理 IPv6 方括号与端口 (B24)
 * @param host 主机名、IPv4 或 IPv6 地址
 * @param port 目标服务端口
 */
export function formatSyncUrl(host: string, port: number): string {
  const trimmed = host.trim()
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `https://[${trimmed}]:${port}`
  }
  return `https://${trimmed}:${port}`
}
