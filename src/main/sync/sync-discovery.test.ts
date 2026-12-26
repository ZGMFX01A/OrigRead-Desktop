import { expect, it } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import { ManualSyncDiscoveryProvider, parseMdnsPacket, readDnsName, SYNC_MDNS_SERVICE } from './sync-discovery'
import { LanInterfaces } from './sync-lan-interfaces'
import { buildMdnsAdvertisement, buildQuery } from './sync-mdns-advertisement'
import { isMdnsServiceOrHostQuery } from './sync-mdns-packet'

/** 真实广播编码使用临时标识，固定地址便于区分 A、AAAA 与链路本地主机名。 */
const advertisement = {
  deviceId: 'private-device-id', discoveryId: 'public-id', displayName: '书房', hostName: 'Reader',
  port: 8787, protocol: 'https'
} as const

it('仅广播临时身份并从同一报文中优先解析 IPv4', () => {
  const packet = buildMdnsAdvertisement({ ...advertisement, hostAddress: '192.168.32.2', hostIpv6Address: 'fd21::10' })
  expect(packet.includes(advertisement.deviceId)).toBe(false)
  expect(parseMdnsPacket(packet)).toMatchObject([{
    endpointId: 'mdns:public-id', deviceId: 'public-id', displayName: '书房',
    protocol: 'https', port: advertisement.port, host: '192.168.32.2'
  }])
  expect(parseMdnsPacket(packet.subarray(0, -1))).toEqual([])
})

it.each([
  ['fe80::3%5', 'reader.local'],
  ['fd21::3', 'fd21:0:0:0:0:0:0:3']
])('IPv6 %s 不传播发送端 scope', (hostIpv6Address, expected) => {
  const packet = buildMdnsAdvertisement({ ...advertisement, hostIpv6Address })
  expect(parseMdnsPacket(packet)[0]?.host).toBe(expected)
})

it('问题区和 PTR、SRV、A 记录中的压缩指针都相对完整报文寻址', () => {
  const query = buildQuery()
  expect(isMdnsServiceOrHostQuery(query, 'reader.local')).toBe(true)
  // 问题名位于 0x0c，实例位于 0x37，目标主机名位于 0x4d。
  const header = Buffer.from('000084000001000100000002', 'hex')
  const records = Buffer.from([
    'c00c000c00010000007800040178c00c',
    'c03700218001000000780009000000002253016800',
    'c04d00018001000000780004c0a82002'
  ].join(''), 'hex')
  const packet = Buffer.concat([header, query.subarray(header.length), records])
  expect(readDnsName(packet, header.length).value).toBe(SYNC_MDNS_SERVICE + '.')
  expect(parseMdnsPacket(packet)).toMatchObject([{ deviceId: 'x', host: '192.168.32.2', port: advertisement.port }])
  expect(() => readDnsName(Buffer.from([0xc0, 0]), 0)).toThrow(/compression/)
})

it('只从物理网卡推断绑定，签名不因枚举顺序变化而改变', () => {
  const base = { mac: '00:00:00:00:00:00', internal: false, cidr: null }
  const v4: NetworkInterfaceInfo = { ...base, family: 'IPv4', address: '192.168.32.1', netmask: '255.255.255.0' }
  const v6: NetworkInterfaceInfo = { ...base, family: 'IPv6', address: 'fe80::1', scopeid: 5, netmask: 'ffff:ffff:ffff:ffff::' }
  const network = new LanInterfaces({ tun0: [{ ...v4, address: '192.168.32.5' }], eth0: [v4, v6] })
  expect(network.signature).toBe(new LanInterfaces({ eth0: [v6, v4] }).signature)
  expect(network.manualBindAddress('192.168.32.2')).toBe(v4.address)
  expect(network.manualBindAddress('fe80::2%25eth0')).toBe('fe80::1%5')
  expect(network.manualBindAddress('fe80::2%5')).toBe('fe80::1%5')
  expect(network.manualBindAddress('reader.local')).toBeUndefined()
  expect(new LanInterfaces({ tun0: [v4] }).hasUsableLanAddress).toBe(false)
})

it.each(['http://server.local:8000/sync/', 'https://server.local/reader/sync/'])('手工端点保留协议和子路径 %s', async url => {
  const discovery = await new ManualSyncDiscoveryProvider(url).discover()
  expect(discovery.peers[0]?.endpointId).toBe('manual:' + url)
})
