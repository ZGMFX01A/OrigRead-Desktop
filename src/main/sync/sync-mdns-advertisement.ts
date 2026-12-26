import { randomUUID } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import { hostname } from 'node:os'
import { DNS_IN, DNS_TYPE, SYNC_MDNS_SERVICE } from './sync-mdns-packet'

/** 所有 DNS-SD 应答沿用同一缓存期限，单位为秒。 */
const RECORD_TTL = 120
/** DNS 标签上限、OrigRead 主机标签和单条 TXT 编码的现有长度。 */
const MAX_LABEL_BYTES = 63
const HOST_LABEL_LENGTH = 59
const TXT_LENGTH = 254
/** 未指定广播名称时只生成短随机标识，不发布真实设备 ID。 */
const RANDOM_ID_LENGTH = 8
const RANDOM_HOST_LENGTH = 16
/** 纯十六进制 IPv6 的八个网络字节序分组。 */
const GROUP_COUNT = 8
const WORD_BYTES = 2
const DWORD_BYTES = 4
const HEX_RADIX = 16
/** DNS 头的标志位：查询不递归，响应为权威回答。 */
const AUTHORITATIVE_REPLY = 0x8400

export interface DesktopMdnsAdvertisementOptions {
  port: number
  deviceId: string
  displayName: string
  discoveryId?: string
  protocol?: 'http' | 'https'
  syncSpaceIds?: string[]
  fingerprint?: string
  hostAddress?: string
  hostIpv6Address?: string
  hostName?: string
}

/** 查询只请求服务实例的 PTR，附加地址由对端按返回路由填写。 */
export function buildQuery(): Buffer {
  const header = Buffer.concat([u16(0), u16(0), u16(1), u16(0), u16(0), u16(0)])
  return Buffer.concat([header, encodeDnsName(SYNC_MDNS_SERVICE), u16(DNS_TYPE.PTR), u16(DNS_IN)])
}

/** 广播中仅包含匿名发现信息，端口始终是引导端口而非受信 TLS 端口。 */
export function buildMdnsAdvertisement(options: DesktopMdnsAdvertisementOptions): Buffer {
  const id = options.discoveryId ?? randomUUID().slice(0, RANDOM_ID_LENGTH)
  const instance = encodeDnsName(`${id}.${SYNC_MDNS_SERVICE}`)
  const target = encodeDnsName(`${hostLabel(options.hostName ?? hostname())}.local.`)
  const txt = encodeTxt([
    `discoveryId=${id}`, `name=${options.displayName}`, `tls=${options.protocol === 'https' ? '1' : '0'}`,
    ...(options.fingerprint ? [`fingerprint=${options.fingerprint}`] : [])
  ])
  const srv = Buffer.concat([u16(0), u16(0), u16(options.port), target])
  const additional = [
    dnsRecord(instance, DNS_TYPE.SRV, srv),
    dnsRecord(instance, DNS_TYPE.TXT, txt),
    ...addressRecords(target, options)
  ]
  const header = Buffer.concat([u16(0), u16(AUTHORITATIVE_REPLY), u16(0), u16(1), u16(0), u16(additional.length)])
  return Buffer.concat([header, dnsRecord(encodeDnsName(SYNC_MDNS_SERVICE), DNS_TYPE.PTR, instance), ...additional])
}

/** 地址字段只写网络层地址，IPv6 zone 由接收端按本机网卡重新决定。 */
function addressRecords(target: Buffer, options: DesktopMdnsAdvertisementOptions): Buffer[] {
  const records: Buffer[] = []
  const address = options.hostAddress
  if (address && isIPv4(address)) {
    records.push(dnsRecord(target, DNS_TYPE.A, Buffer.from(address.split('.').map(Number))))
  }
  const ipv6 = options.hostIpv6Address?.split('%')[0]
  if (ipv6 && isIPv6(ipv6) && !ipv6.includes('.')) {
    records.push(dnsRecord(target, DNS_TYPE.AAAA, ipv6Bytes(ipv6)))
  }
  return records
}

/** 仅接收已校验的纯 IPv6 地址，将双冒号展开为缺失的全零组。 */
function ipv6Bytes(address: string): Buffer {
  const [left, right] = address.split('::')
  const head = left ? left.split(':') : []
  const tail = right ? right.split(':') : []
  const zeros = Array<string>(GROUP_COUNT - head.length - tail.length).fill('0')
  const groups = [...head, ...zeros, ...tail]
  return Buffer.concat(groups.map(group => u16(Number.parseInt(group, HEX_RADIX))))
}

/** 资源记录都属于 IN 类，长度按已编码的字节数计算。 */
function dnsRecord(name: Buffer, type: number, data: Buffer): Buffer {
  return Buffer.concat([name, u16(type), u16(DNS_IN), u32(RECORD_TTL), u16(data.length), data])
}

/** 分标签写入 UTF-8 字节长度，最终零长度标签表示根。 */
function encodeDnsName(value: string): Buffer {
  const labels = value.replace(/\.+$/, '').split('.').filter(Boolean)
  const parts: Buffer[] = []
  for (const label of labels) {
    const bytes = Buffer.from(label, 'utf8')
    if (bytes.length > MAX_LABEL_BYTES) throw new Error('DNS label is too long')
    parts.push(Buffer.from([bytes.length]), bytes)
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

/** 每个 TXT 键值独立编码，保持与 Android 的发现字段一致。 */
function encodeTxt(values: string[]): Buffer {
  return Buffer.concat(values.map((value) => {
    const bytes = Buffer.from(value.slice(0, TXT_LENGTH), 'utf8')
    return Buffer.concat([Buffer.from([bytes.length]), bytes])
  }))
}

/** 清除不能用作单个 DNS 标签的主机名字符。 */
function hostLabel(value: string): string {
  const sanitized = value.trim().replace(/[^a-zA-Z0-9-]/g, '-').slice(0, HOST_LABEL_LENGTH)
  return sanitized || randomUUID().replaceAll('-', '').slice(0, RANDOM_HOST_LENGTH)
}

/** 端口、类型、计数和长度使用网络字节序。 */
function u16(value: number): Buffer {
  const buffer = Buffer.alloc(WORD_BYTES)
  buffer.writeUInt16BE(value)
  return buffer
}

/** DNS TTL 使用四字节无符号整数。 */
function u32(value: number): Buffer {
  const buffer = Buffer.alloc(DWORD_BYTES)
  buffer.writeUInt32BE(value)
  return buffer
}
