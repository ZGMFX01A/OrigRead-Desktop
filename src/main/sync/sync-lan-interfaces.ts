import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import type { SyncNetworkDiagnostics } from '../../shared/sync-control'

/** VPN 和虚拟网卡保留在故障诊断中，不用于物理 LAN 发现及手动绑定。 */
const VIRTUAL_NIC = /^(tun|tap|vpn|wg|utun|tailscale|zerotier|vethernet|docker|br-|vmnet|virbr)/i
/** 按无符号网络字节序将 IPv4 四段合并，供子网匹配使用。 */
const IPV4_OCTETS = 4
const OCTET_BITS = 8
const OCTET_MAX = 255

type InterfaceList = SyncNetworkDiagnostics['interfaces']

interface Address {
  readonly name: string
  readonly address: string
  readonly family: 'IPv4' | 'IPv6'
  readonly netmask: string
  readonly scopeid?: number
  readonly scopedAddress: string
}

export interface LanRoute {
  readonly name: string
  readonly ipv4Address: string
  readonly ipv6Address?: string
}

/** 同一次选路、诊断及网卡变更判断只读取一次系统网卡表。 */
export class LanInterfaces {
  private readonly physical: readonly Address[]
  readonly interfaces: InterfaceList
  readonly ipv4: readonly Address[]
  readonly ipv6: readonly Address[]
  readonly signature: string

  /** 子网匹配使用系统枚举顺序，广播使用稳定排序，避免枚举顺序改变触发重启。 */
  constructor(network = networkInterfaces()) {
    const physical: Address[] = []
    const interfaces: InterfaceList = []
    for (const [name, entries] of Object.entries(network)) {
      for (const entry of entries ?? []) {
        interfaces.push({ name, address: entry.address, family: String(entry.family), internal: entry.internal })
        const address = physicalAddress(name, entry)
        if (address) physical.push(address)
      }
    }
    this.interfaces = interfaces
    this.physical = physical
    this.ipv4 = physical.filter(entry => entry.family === 'IPv4').sort(compareAddress)
    this.ipv6 = physical.filter(entry => entry.family === 'IPv6').sort(compareAddress)
    this.signature = physical.map(entry =>
      `${entry.name}|${entry.family}|${entry.address}|${entry.scopeid ?? ''}`).sort().join(';')
  }

  get hasUsableLanAddress(): boolean { return this.physical.length > 0 }

  /** mDNS 回包从 IPv4 网段推断收包网卡，同时保留该网卡可用的链路本地 IPv6。 */
  route(remote: string): LanRoute | undefined {
    const v4 = ipv4ToInt(remote)
    if (v4 === null) return
    const local = this.physical.find(entry => sameSubnet(entry, v4))
    if (!local) return
    const link = this.physical.find(entry => entry.name === local.name && linkLocal(entry))
    return { name: local.name, ipv4Address: local.address, ipv6Address: link?.scopedAddress }
  }

  /** 手动 IPv6 地址的 zone 可以是网卡名或 scope id；无显式路由时交给系统。 */
  manualBindAddress(host: string): string | undefined {
    const remote = host.replace(/%25/gi, '%')
    const delimiter = remote.lastIndexOf('%')
    if (delimiter <= 0) return this.route(remote)?.ipv4Address
    if (!remote.toLowerCase().startsWith('fe80:')) return
    const zone = remote.slice(delimiter + 1)
    return this.physical.find(entry =>
      linkLocal(entry) && (entry.name === zone || String(entry.scopeid ?? 0) === zone))?.scopedAddress
  }

  /** 区分系统无物理网卡和有网卡但组播不可用，诊断不改变 LAN 开关。 */
  diagnostics(advertisement: { ok: boolean; error: string | null }): SyncNetworkDiagnostics {
    const windows = process.platform === 'win32'
    const warnings: string[] = []
    if (!this.hasUsableLanAddress) {
      warnings.push('No usable physical LAN interface detected; VPN/TUN/virtual adapters are not treated as LAN reachability')
    }
    if (advertisement.error) warnings.push(`mDNS advertisement error: ${advertisement.error}`)
    if (windows) {
      warnings.push('Windows Defender Firewall may block incoming mDNS (UDP 5353) or HTTP sync ports if network is Public')
    }
    return {
      interfaces: this.interfaces,
      hasUsableLanAddress: this.hasUsableLanAddress,
      multicastBindOk: advertisement.ok,
      firewallSuspected: windows && this.hasUsableLanAddress && !advertisement.ok,
      warnings
    }
  }
}

/** Node 的地址族在不同版本中有名称和数字两种表示。 */
function physicalAddress(name: string, entry: NetworkInterfaceInfo): Address | undefined {
  if (entry.internal || VIRTUAL_NIC.test(name)) return
  const { address, netmask } = entry
  const family = String(entry.family)
  if (family === 'IPv4' || family === '4') return { name, address, netmask, family: 'IPv4', scopedAddress: address }
  if (family !== 'IPv6' && family !== '6') return
  const scopeid = 'scopeid' in entry ? entry.scopeid : undefined
  return { name, address, netmask, family: 'IPv6', scopeid, scopedAddress: scopedIpv6(address, scopeid) }
}

/** 仅链路本地地址需要补接口 scope，已有 zone 不重复拼接。 */
function scopedIpv6(address: string, scopeid?: number): string {
  if (!scopeid || address.includes('%') || !address.toLowerCase().startsWith('fe80:')) return address
  return `${address}%${scopeid}`
}

function linkLocal(entry: Address): boolean {
  return entry.family === 'IPv6' && entry.address.toLowerCase().startsWith('fe80:')
}

function compareAddress(a: Address, b: Address): number {
  return a.name.localeCompare(b.name) || a.address.localeCompare(b.address)
}

/** 只有通过本机接口的掩码匹配，才能将探测绑定至该地址。 */
function sameSubnet(entry: Address, remote: number): boolean {
  if (entry.family !== 'IPv4') return false
  const local = ipv4ToInt(entry.address)
  const mask = ipv4ToInt(entry.netmask)
  return local !== null && mask !== null && (local & mask) === (remote & mask)
}

/** 域名和 IPv6 没有可供比较的 IPv4 子网。 */
function ipv4ToInt(value: string): number | null {
  const parts = value.split('.')
  if (parts.length !== IPV4_OCTETS) return null
  let result = 0
  for (const part of parts) {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > OCTET_MAX) return null
    result = ((result << OCTET_BITS) | n) >>> 0
  }
  return result
}
