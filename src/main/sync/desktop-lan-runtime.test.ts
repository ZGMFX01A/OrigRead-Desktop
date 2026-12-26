import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { applyMigrations } from '../database/migrations'
import { DesktopLanRuntime } from './desktop-lan-runtime'
import { DesktopMdnsDiscoveryProvider } from './sync-discovery'
import { LanInterfaces } from './sync-lan-interfaces'
import { readLanRequested } from './sync-lan-preferences'
import { SyncApplicationLifetime } from './sync-application-lifetime'

/** 跨过一轮网卡监控，避免依赖操作系统实际切换网络。 */
const INTERFACE_POLL_MS = 3_000
/** 受控监听端口对，用于区分公布端口与配对时读取的 TLS 端口。 */
const PORT = 8787

/** 保留真实开关表和取消代次，仅隔离物理网卡、网络监听及外部工作。 */
function fixture() {
  vi.useFakeTimers()
  const database = new DatabaseSync(':memory:')
  applyMigrations(database)
  const lifetime = new SyncApplicationLifetime()
  const available = new LanInterfaces({ eth0: [{
    family: 'IPv4', address: '192.168.32.1', netmask: '255.255.255.0', mac: '', internal: false, cidr: null
  }] })
  const interfaces = vi.fn(() => available)
  const listener = {
    listen: vi.fn(async () => ({ host: '::', port: PORT })),
    close: vi.fn(async () => {}), tlsPort: PORT + 1
  }
  const advertisement = { start: vi.fn(async () => {}), close: vi.fn(async () => {}) }
  const reconnect = { start: vi.fn(), stop: vi.fn() }
  const outbound = { pauseLan: vi.fn(async () => {}), stopLan: vi.fn(async () => {}) }
  const pauseSnapshots = vi.fn(async () => {})
  const lan = new DesktopLanRuntime({
    database, lifetime, interfaces, listener: () => listener, advertise: () => advertisement,
    discovery: new DesktopMdnsDiscoveryProvider(),
    reconnect, outbound, pairing: { stop: async () => {} }, pauseSnapshots, requireReady: () => {}
  })
  return { database, lifetime, interfaces, listener, advertisement, reconnect, outbound, pauseSnapshots, lan }
}

afterEach(() => { vi.useRealTimers() })

it('断网保留开关，睡眠期间不自动重启，只有显式关闭请求快照暂停', async () => {
  const { database, interfaces, listener, reconnect, outbound, pauseSnapshots, lan } = fixture()
  try {
    interfaces.mockReturnValueOnce(new LanInterfaces({}))
    await lan.setLanSyncEnabled(true)
    expect(lan.status()).toMatchObject({ isLanEnabled: false, isLanRequested: true, lanSuspendedReason: 'NO_LAN_INTERFACE' })
    await vi.advanceTimersByTimeAsync(INTERFACE_POLL_MS)
    expect(lan.pairingPort()).toBe(listener.tlsPort)
    await lan.suspendLanForSystem()
    await vi.advanceTimersByTimeAsync(INTERFACE_POLL_MS)
    expect(lan.status().lanSuspendedReason).toBe('SYSTEM_SUSPEND')
    expect(reconnect.start).toHaveBeenCalledTimes(1)
    expect(readLanRequested(database)).toBe(true)
    expect(() => lan.pairingPort()).toThrow(/not ready/)
    await lan.resumeLanAfterSystem()
    expect(reconnect.start).toHaveBeenCalledTimes(2)
    expect(pauseSnapshots).not.toHaveBeenCalled()
    expect(outbound.pauseLan).not.toHaveBeenCalled()
    await lan.setLanSyncEnabled(false)
    expect(readLanRequested(database)).toBe(false)
    expect(outbound.pauseLan).toHaveBeenCalledOnce()
    expect(pauseSnapshots).toHaveBeenCalledOnce()
  } finally {
    await lan.close()
    database.close()
  }
})

it('监听启动与关闭串行化，广播失败可诊断且不影响手工连接', async () => {
  const { database, advertisement, listener, lan } = fixture()
  try {
    advertisement.start.mockRejectedValueOnce(new Error('multicast denied'))
    const opening = lan.setLanSyncEnabled(true)
    const duplicate = lan.setLanSyncEnabled(true)
    await Promise.all([opening, duplicate])
    expect(listener.listen).toHaveBeenCalledOnce()
    expect(lan.status().lanPort).toBe(PORT)
    expect(lan.diagnostics().warnings).toContain('mDNS advertisement error: multicast denied')
    await Promise.all([lan.suspendLanForSystem(), lan.resumeLanAfterSystem(), lan.setLanSyncEnabled(false)])
    expect(advertisement.close).toHaveBeenCalledTimes(2)
    expect(listener.close).toHaveBeenCalledTimes(2)
    expect(lan.status()).toMatchObject({ isLanEnabled: false, isLanRequested: false, lanPort: null })
  } finally {
    await lan.close()
    database.close()
  }
})
