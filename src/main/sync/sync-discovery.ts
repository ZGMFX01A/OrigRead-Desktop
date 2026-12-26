import type { RemoteInfo, Socket } from 'node:dgram'
import { hostname } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import type { SyncDiagnostic, SyncDiscoveredPeer } from '../../shared/sync-protocol'
import { LanInterfaces } from './sync-lan-interfaces'
import { mdnsResponseAddresses } from './sync-mdns-response-route'
import { buildMdnsAdvertisement, buildQuery, type DesktopMdnsAdvertisementOptions } from './sync-mdns-advertisement'
import { decodeMdnsPeers, isMdnsServiceOrHostQuery } from './sync-mdns-packet'
import { joinMulticast, MDNS_GROUP, MDNS_PORT, MdnsSockets, onInterfaces } from './sync-mdns-sockets'
import { withRelease } from './sync-session-release'
import { finishAll } from './sync-outbound-queue'

export { normalizeDnsName, readDnsName, SYNC_MDNS_SERVICE, type ParsedMdnsRecord } from './sync-mdns-packet'
export type { DesktopMdnsAdvertisementOptions } from './sync-mdns-advertisement'

/** 自动发现沿用现有接收窗口，手动连接单独控制健康探测。 */
export const DISCOVERY_MS = 1_500
/** 组播查询使用系统分配的源端口，通告端口必须在有效范围内。 */
const QUERY_PORT = 0
/** 服务广播不能使用超出 UDP 端口范围的值。 */
const MAX_PORT = 65_535
/** 手动 URL 未指定端口时遵从原协议默认值。 */
const DEFAULT_PORT = { 'https:': 443, 'http:': 80 } as const
/** 同一实例的多条地址沿用既有择优顺序。 */
const HOST_RANK = { ipv4: 0, hostname: 1, global: 2, linkLocal: 3 } as const
/** IPv6 接收接口不应作为 IPv4 字面地址的出站网卡。 */
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/

export interface SyncDiscoveryResult {
  peers: SyncDiscoveredPeer[]
  diagnostic: SyncDiagnostic | null
}

export interface SyncDiscoveryProvider {
  discover(timeoutMs?: number): Promise<SyncDiscoveryResult>
  close(): Promise<void>
}

interface ReceiveInterface { name: string; scopedAddress: string }

/** 一个接收窗口只保留每个实例的最佳候选，不积压原始 UDP 数据报。 */
class MdnsScan {
  private readonly peers = new Map<string, SyncDiscoveredPeer>()
  private readonly query = buildQuery()
  private readonly sockets = new MdnsSockets()
  private readonly network = new LanInterfaces()

  /** IPv4 沿用一个查询源端口，IPv6 每个接口单独绑定，才能还原收包网卡。 */
  async collect(timeoutMs: number, signal: AbortSignal): Promise<SyncDiscoveryResult> {
    signal.throwIfAborted()
    await this.sockets.open({
      type: 'udp4', port: QUERY_PORT, receive: () => (message, remote) => this.receive(message, remote)
    }, socket => this.queryIpv4(socket))
    for (const entry of this.network.ipv6) {
      signal.throwIfAborted()
      await this.sockets.open({
        type: 'udp6', port: QUERY_PORT, receive: () => (message, remote) => this.receive(message, remote, entry)
      }, socket => {
        socket.setMulticastInterface(entry.scopedAddress)
        socket.send(this.query, MDNS_PORT, MDNS_GROUP.udp6)
      })
    }
    this.sockets.requireActive()
    await wait(timeoutMs, undefined, { signal })
    const peers = [...this.peers.values()].sort((a, b) => a.endpointId.localeCompare(b.endpointId))
    return {
      peers,
      diagnostic: peers.length ? null : {
        code: 'DISCOVERY_EMPTY', message: 'No OrigRead Sync peer was announced on the local network',
        retryable: true, at: Date.now()
      }
    }
  }

  /** 无物理 IPv4 地址时按原约定由系统选择默认的组播接口。 */
  private queryIpv4(socket: Socket): void {
    const addresses = this.network.ipv4.map(entry => entry.address)
    if (!addresses.length) {
      socket.addMembership(MDNS_GROUP.udp4)
      socket.send(this.query, MDNS_PORT, MDNS_GROUP.udp4)
      return
    }
    onInterfaces(addresses, address => {
      socket.addMembership(MDNS_GROUP.udp4, address)
      socket.setMulticastInterface(address)
      socket.send(this.query, MDNS_PORT, MDNS_GROUP.udp4)
    })
  }

  /** 相同发现 ID 跨网卡合并；匿名 ID 的有效范围仅限这一轮。 */
  private receive(message: Buffer, remote: RemoteInfo, entry?: ReceiveInterface): void {
    const route = this.network.route(remote.address)
    for (const parsed of decodeMdnsPeers(message, route)) {
      const peer = entry ? this.v6Candidate(parsed, entry) : parsed
      const existing = this.peers.get(peer.endpointId)
      if (!existing || preferMdnsHost(peer.host, existing.host)) this.peers.set(peer.endpointId, peer)
    }
  }

  /** IPv6 回包中如果选用了 A 记录，必须按 IPv4 地址重新选路。 */
  private v6Candidate(peer: SyncDiscoveredPeer, entry: ReceiveInterface): SyncDiscoveredPeer {
    if (!IPV4_LITERAL.test(peer.host)) {
      return { ...peer, interfaceName: entry.name, localBindAddress: entry.scopedAddress }
    }
    const route = this.network.route(peer.host)
    return { ...peer, interfaceName: route?.name ?? peer.interfaceName ?? entry.name,
      localBindAddress: route?.ipv4Address ?? peer.localBindAddress }
  }

  close(): Promise<void> { return this.sockets.close() }
}

/** 每次调用独占一次探测，外部关闭同时等待所有在途窗口释放。 */
export class DesktopMdnsDiscoveryProvider implements SyncDiscoveryProvider {
  private readonly scans = new Map<AbortController, { current: AbortSignal; task: Promise<SyncDiscoveryResult> }>()

  /** 来自服务的取消与主动 close 都只中止对应的查询，不能变成离线诊断。 */
  async discover(timeoutMs = DISCOVERY_MS, signal?: AbortSignal): Promise<SyncDiscoveryResult> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Discovery timeout must be positive')
    const owner = new AbortController()
    const current = signal ? AbortSignal.any([owner.signal, signal]) : owner.signal
    const scan = new MdnsScan()
    const task = withRelease(() => this.collect(scan, timeoutMs, current), () => scan.close())
    this.scans.set(owner, { current, task })
    try {
      return await task
    } finally {
      this.scans.delete(owner)
    }
  }

  /** 只有探测本身的网络异常转换为发现诊断，释放失败保持拒绝。 */
  private async collect(scan: MdnsScan, timeoutMs: number, current: AbortSignal): Promise<SyncDiscoveryResult> {
    try {
      return await scan.collect(timeoutMs, current)
    } catch (error) {
      // 取消和资源回收错误交给调用方，其他网络故障返回原有可诊断结果。
      current.throwIfAborted()
      const message = error instanceof Error ? error.message : String(error)
      return {
        peers: [],
        diagnostic: {
          code: message.toLowerCase().includes('permission') ? 'PERMISSION_DENIED' : 'PEER_UNREACHABLE',
          message, retryable: true, at: Date.now()
        }
      }
    }
  }

  /** 原请求持有取消原因，主动关闭还必须观察套接字回收失败。 */
  async close(): Promise<void> {
    const tasks = [...this.scans].map(async ([owner, { current, task }]) => {
      owner.abort()
      try {
        await task
      } catch (error) {
        // 重连或应用生命周期可能先取消；只排除本轮实际收到的取消原因，不排除聚合的释放错误。
        if (error !== current.reason) throw error
      }
    })
    await finishAll(tasks, 'mDNS discovery shutdown failed')
  }
}

/** 广播只发布发现元数据，按回复实际使用的物理路由填充地址。 */
export class DesktopMdnsAdvertisementProvider {
  private active?: MdnsSockets
  private responding = false
  private readonly replies = new Set<Promise<void>>()

  /** 主机名及协议只是发现提示，不能用于授信。 */
  constructor(private readonly options: DesktopMdnsAdvertisementOptions) {
    if (!Number.isSafeInteger(options.port) || options.port <= 0 || options.port > MAX_PORT) {
      throw new Error('mDNS service port must be valid')
    }
    if (!options.deviceId.trim() || !options.displayName.trim()) throw new Error('mDNS device metadata must not be blank')
  }

  /** 广播由 LAN 生命周期串行启停，IPv4 与 IPv6 独立加入组播。 */
  async start(network = new LanInterfaces()): Promise<void> {
    if (this.active) return
    const target = `${this.options.hostName ?? hostname()}.local.`
    const sockets = new MdnsSockets()
    const receive = (socket: Socket) => (message: Buffer, remote: RemoteInfo): void => {
      if (!this.responding || !isMdnsServiceOrHostQuery(message, target)) return
      const task = this.respond(socket, remote)
      this.replies.add(task)
      void task.finally(() => this.replies.delete(task))
    }
    this.active = sockets
    await sockets.open({ type: 'udp4', port: MDNS_PORT, receive },
      socket => joinMulticast(socket, MDNS_GROUP.udp4, network.ipv4.map(entry => entry.address)))
    if (network.ipv6.length) {
      await sockets.open({ type: 'udp6', port: MDNS_PORT, receive },
        socket => joinMulticast(socket, MDNS_GROUP.udp6, network.ipv6.map(entry => entry.scopedAddress)))
    }
    try {
      sockets.requireActive()
      this.responding = true
    } catch (error) {
      // 两个地址族均失败时没有可保留的活动监听，原错误交给网络诊断。
      this.active = undefined
      throw error
    }
  }

  /** 路由查询可能跨越换网，停止后不再向旧网卡发送应答。 */
  private async respond(socket: Socket, remote: RemoteInfo): Promise<void> {
    try {
      const addresses = await mdnsResponseAddresses(remote)
      if (!this.responding) return
      const response = buildMdnsAdvertisement({ ...this.options, ...addresses })
      await new Promise<void>((resolve, reject) => {
        socket.send(response, remote.port || MDNS_PORT, remote.address, error => error ? reject(error) : resolve())
      })
    } catch (error) {
      // UDP 应答没有交互式接收方，路由与发送失败必须报告真实目标和原因。
      console.error('mDNS response failed:', remote.address, error)
    }
  }

  /** 先阻止新响应，再等待路由查询与已提交的发送结束。 */
  async close(): Promise<void> {
    this.responding = false
    await finishAll([this.active?.close(), ...this.replies], 'mDNS advertisement shutdown failed')
    this.active = undefined
  }
}

/** 手工声明的普通 HTTP 或 HTTPS 端点保留协议及子路径。 */
export class ManualSyncDiscoveryProvider implements SyncDiscoveryProvider {
  constructor(private readonly url: string, private readonly displayName = 'Manual Sync endpoint') {}

  /** 无法从 URL 推断设备身份，留待正式握手核验。 */
  async discover(): Promise<SyncDiscoveryResult> {
    const parsed = new URL(this.url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { peers: [], diagnostic: { code: 'ROUTE_CONFLICT', message: 'Manual Sync endpoint must use http or https', retryable: false, at: Date.now() } }
    }
    return {
      peers: [{
        endpointId: `manual:${parsed.toString()}`,
        deviceId: 'unknown-until-handshake', displayName: this.displayName,
        host: parsed.hostname, port: Number(parsed.port || DEFAULT_PORT[parsed.protocol]),
        protocol: parsed.protocol.slice(0, -1) as 'http' | 'https', syncSpaceIds: [], fingerprint: null, capabilities: null
      }], diagnostic: null
    }
  }

  async close(): Promise<void> { return undefined }
}

/** 单包解析入口与连续发现共用相同地址选择规则。 */
export function parseMdnsPacket(packet: Buffer, sourceAddress?: string): SyncDiscoveredPeer[] {
  const route = sourceAddress ? new LanInterfaces().route(sourceAddress) : undefined
  return decodeMdnsPeers(packet, route)
}

/** 同类地址按字典序稳定选择，避免回包先后顺序造成端点抖动。 */
function preferMdnsHost(candidate: string, current: string): boolean {
  const rank = (host: string): number => {
    const clean = host.split('%')[0] ?? host
    if (IPV4_LITERAL.test(clean)) return HOST_RANK.ipv4
    if (!clean.includes(':')) return HOST_RANK.hostname
    if (clean.toLowerCase().startsWith('fe80:')) return HOST_RANK.linkLocal
    return HOST_RANK.global
  }
  const candidateRank = rank(candidate)
  const currentRank = rank(current)
  return candidateRank < currentRank ||
    (candidateRank === currentRank && candidate.localeCompare(current) < 0)
}
