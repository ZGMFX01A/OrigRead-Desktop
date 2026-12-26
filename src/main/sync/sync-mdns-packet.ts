import type { SyncDiscoveredPeer } from '../../shared/sync-protocol'
import type { LanRoute } from './sync-lan-interfaces'

/** OrigRead DNS-SD 服务名与线上的记录类型，查询和应答使用相同编号。 */
export const SYNC_MDNS_SERVICE = '_origread-sync._tcp.local'
export const DNS_TYPE = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33 } as const
/** IN 类的最高位为 cache-flush 标志，不参与记录类型筛选。 */
export const DNS_IN = 1
const CLASS_MASK = 0x7fff
/** DNS 消息头中各区段计数的字节偏移，以及问题和资源记录的固定字段大小。 */
const HEADER = { questions: 4, answers: 6, authority: 8, additional: 10, size: 12 } as const
const QUESTION_FIELDS = 4
const RECORD = { class: 2, ttl: 4, length: 8, size: 10 } as const
/** SRV 的优先级和权重各两字节，后跟端口与目标域名。 */
const SRV = { port: 4, target: 6 } as const
/** 网络地址在 A、AAAA 记录中的长度以及 IPv6 分组宽度。 */
const IPV4_BYTES = 4
const IPV6_BYTES = 16
const GROUP_BYTES = 2
const HEX_RADIX = 16
/** 压缩指针高两位为标志，保留原来的读名步数限制以终止循环指针。 */
const POINTER = 0xc0
const POINTER_HIGH_BITS = 0x3f
const BYTE_BITS = 8
const POINTER_BYTES = 2
const NAME_STEPS = 128

export interface ParsedMdnsRecord {
  name: string
  normalizedName: string
  type: number
  classValue: number
  ttl: number
  data: Buffer
  rdataOffset: number
}

/** 多播中损坏的外部报文只作废本包；程序错误照常上抛。 */
class InvalidDnsPacket extends Error {}

export function normalizeDnsName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, '')
}

/** 压缩指针相对完整报文寻址，返回的 next 只跨过原位置占用的字节。 */
export function readDnsName(packet: Uint8Array, start: number): { value: string; next: number } {
  const labels: string[] = []
  let offset = start
  let next: number | undefined
  for (let step = 0; step < NAME_STEPS; step++) {
    const length = packet[offset]
    if (length === undefined) throw new InvalidDnsPacket('Malformed DNS label')
    if (length === 0) return { value: `${labels.join('.')}.`, next: next ?? offset + 1 }
    if ((length & POINTER) === POINTER) {
      const low = packet[offset + 1]
      if (low === undefined) throw new InvalidDnsPacket('Malformed DNS pointer')
      next ??= offset + POINTER_BYTES
      offset = ((length & POINTER_HIGH_BITS) << BYTE_BITS) | low
      continue
    }
    const end = offset + 1 + length
    if (end > packet.length) throw new InvalidDnsPacket('Malformed DNS label length')
    labels.push(Buffer.from(packet.subarray(offset + 1, end)).toString('utf8'))
    offset = end
  }
  throw new InvalidDnsPacket('Malformed DNS name compression')
}

/** 问题和应答可能同包到达；只解析一次问题区得到资源记录的起始位置。 */
function questions(packet: Buffer): { names: string[]; offset: number } {
  if (packet.length < HEADER.size) throw new InvalidDnsPacket('Truncated DNS header')
  const count = packet.readUInt16BE(HEADER.questions)
  const names: string[] = []
  let offset: number = HEADER.size
  for (let i = 0; i < count; i++) {
    const question = readDnsName(packet, offset)
    offset = question.next + QUESTION_FIELDS
    if (offset > packet.length) throw new InvalidDnsPacket('Truncated DNS question')
    names.push(normalizeDnsName(question.value))
  }
  return { names, offset }
}

/** 仅回应当前服务或目标主机，不把邻居的其他服务查询当成发现请求。 */
export function isMdnsServiceOrHostQuery(packet: Buffer, target: string): boolean {
  try {
    const { names } = questions(packet)
    return names.includes(SYNC_MDNS_SERVICE) || names.includes(normalizeDnsName(target))
  } catch (error) {
    // 损坏的查询没有可供回应的有效目标。
    if (error instanceof InvalidDnsPacket) return false
    throw error
  }
}

/** 记录保留 RDATA 的绝对位置，PTR 和 SRV 中的压缩指针不可在子切片内解析。 */
function readRecord(packet: Buffer, start: number): ParsedMdnsRecord {
  const { value: name, next } = readDnsName(packet, start)
  const rdataOffset = next + RECORD.size
  if (rdataOffset > packet.length) throw new InvalidDnsPacket('Truncated DNS record')
  const end = rdataOffset + packet.readUInt16BE(next + RECORD.length)
  if (end > packet.length) throw new InvalidDnsPacket('Truncated DNS data')
  return {
    name, normalizedName: normalizeDnsName(name), type: packet.readUInt16BE(next),
    classValue: packet.readUInt16BE(next + RECORD.class), ttl: packet.readUInt32BE(next + RECORD.ttl),
    data: packet.subarray(rdataOffset, end), rdataOffset
  }
}

/** 同名同类型沿用最先出现的记录；PTR 保留每个服务实例及其出现顺序。 */
function recordIndex(packet: Buffer) {
  const { offset } = questions(packet)
  const count = packet.readUInt16BE(HEADER.answers) + packet.readUInt16BE(HEADER.authority) +
    packet.readUInt16BE(HEADER.additional)
  const records = new Map<string, ParsedMdnsRecord>()
  const instances: string[] = []
  let cursor = offset
  for (let i = 0; i < count; i++) {
    const record = readRecord(packet, cursor)
    cursor = record.rdataOffset + record.data.length
    if ((record.classValue & CLASS_MASK) !== DNS_IN) continue
    const key = `${record.type}:${record.normalizedName}`
    if (!records.has(key)) records.set(key, record)
    if (record.type === DNS_TYPE.PTR && record.normalizedName === SYNC_MDNS_SERVICE) {
      instances.push(recordName(packet, record))
    }
  }
  return { instances, find: (type: number, name: string) => records.get(`${type}:${name}`) }
}

/** 内联标签须在记录内结束；压缩指针可引用本包其他位置。 */
function recordName(packet: Buffer, record: ParsedMdnsRecord, prefix = 0): string {
  const { value, next } = readDnsName(packet, record.rdataOffset + prefix)
  if (next > record.rdataOffset + record.data.length) throw new InvalidDnsPacket('Truncated DNS target')
  return normalizeDnsName(value)
}

/** 同一实例优先 IPv4；缺少接口 scope 的链路本地 AAAA 保留 SRV 主机名。 */
function advertisedHost(target: string, v4?: Buffer, v6?: Buffer): string {
  if (v4?.length === IPV4_BYTES) return [...v4].join('.')
  if (v6?.length !== IPV6_BYTES) return target
  const parts: string[] = []
  for (let i = 0; i < IPV6_BYTES; i += GROUP_BYTES) parts.push(v6.readUInt16BE(i).toString(HEX_RADIX))
  const address = parts.join(':')
  return address.startsWith('fe80:') ? target : address
}

/** AAAA 唯一可用时，优先取同一物理接口的链路本地 IPv6。 */
function bindAddress(route: LanRoute | undefined, v4?: Buffer, v6?: Buffer): string | undefined {
  if (!v4 && v6) return route?.ipv6Address ?? route?.ipv4Address
  return route?.ipv4Address
}

/** TXT 是发现提示而非身份凭据；优先使用匿名发现 ID，并兼容旧广播。 */
function peerForInstance(instance: string, index: ReturnType<typeof recordIndex>,
  context: { packet: Buffer; route?: LanRoute }): SyncDiscoveredPeer | undefined {
  const srv = index.find(DNS_TYPE.SRV, instance)
  if (!srv || srv.data.length <= SRV.target) return
  const target = recordName(context.packet, srv, SRV.target)
  const values = parseTxt(index.find(DNS_TYPE.TXT, instance)?.data)
  const deviceId = values.discoveryId ?? values.deviceId ?? instance.split('.')[0]!
  const v4 = index.find(DNS_TYPE.A, target)?.data
  const v6 = index.find(DNS_TYPE.AAAA, target)?.data
  const { route } = context
  return {
    endpointId: `mdns:${deviceId}`, deviceId, displayName: values.name ?? deviceId,
    host: advertisedHost(target, v4, v6), port: srv.data.readUInt16BE(SRV.port),
    protocol: values.tls === '1' ? 'https' : 'http', interfaceName: route?.name,
    localBindAddress: bindAddress(route, v4, v6),
    syncSpaceIds: values.space ? values.space.split(',').filter(Boolean) : [],
    fingerprint: values.fingerprint ?? null, capabilities: null
  }
}

/** 每个数据报独立解析，损坏的响应不能影响同一轮其他网卡上的候选。 */
export function decodeMdnsPeers(packet: Buffer, route?: LanRoute): SyncDiscoveredPeer[] {
  try {
    const index = recordIndex(packet)
    const peers: SyncDiscoveredPeer[] = []
    for (const instance of index.instances) {
      const peer = peerForInstance(instance, index, { packet, route })
      if (peer) peers.push(peer)
    }
    return peers
  } catch (error) {
    // 非法长度或指针令整包失效，不能使用半包中未完整验证的地址。
    if (error instanceof InvalidDnsPacket) return []
    throw error
  }
}

/** TXT 使用单字节长度前缀，只在第一个等号处分隔键和值。 */
function parseTxt(data: Buffer | undefined): Record<string, string> {
  const result: Record<string, string> = Object.create(null)
  if (!data) return result
  let offset = 0
  while (offset < data.length) {
    const length = data[offset++] ?? 0
    if (offset + length > data.length) throw new InvalidDnsPacket('Truncated DNS TXT')
    const value = data.subarray(offset, offset + length).toString('utf8')
    offset += length
    const separator = value.indexOf('=')
    if (separator > 0) result[value.slice(0, separator)] = value.slice(separator + 1)
  }
  return result
}
