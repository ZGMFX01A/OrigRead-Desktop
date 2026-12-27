import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SyncPairingReset } from '../../shared/sync-control'
import type { PublicPairingStatusDto } from '../../shared/sync-pairing-status'
import i18n from './i18n'
import { SyncSettingsPanel } from './SyncSettingsPanel'

/** 使用真实 React 页面，仅控制 Electron 消息的到达顺序。 */
let root: Root | undefined

beforeEach(async () => {
  await i18n.changeLanguage('zh')
})

afterEach(async () => {
  await act(() => root?.unmount())
  root = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** 可指定网络结束和 UI 查询回包的先后关系。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

/** 发现、同步及历史测试共用同一账户与云端。 */
function status() {
  const server = { kind: 'SERVER', syncSpaceId: 'space', enabled: true, endpointId: 'cloud', url: 'https://host/root' }
  return { localAccountId: 1, deviceId: 'desktop', syncSpaceId: 'space', lifecycleState: 'ACTIVE',
    isOwner: true, isLanRequested: true, isLanEnabled: true, lanPort: 8787, endpoints: [server] }
}

/** 主进程短回执只需暴露页面消费的计数。 */
function result() {
  return { pushedOperationIds: ['one'], pulledOperationIds: [], appliedOperationIds: [], diagnostics: [], rejectedOperationIds: [] }
}

/** 通过公开的更新和重置事件驱动同一个实例，不直接写组件状态。 */
async function mount(overrides: Record<string, unknown> = {}) {
  const { window } = parseHTML('<html><body><main></main></body></html>')
  const resets = new Set<(reason: SyncPairingReset) => void>()
  const updates = new Set<(session: PublicPairingStatusDto) => void>()
  const onStatusChange = vi.fn()
  Object.assign(window, { origread: {
    getAccounts: async () => ({ currentAccountId: 1, accounts: [{ id: 1, type: 'local' }] }),
    getSyncStatus: async () => status(),
    getSyncRunHistory: async () => [],
    listSyncTrustedDevices: async () => [],
    listSyncPairingSessions: async () => [],
    getSyncDiagnostics: async () => ({ interfaces: [], warnings: [] }),
    onSyncPairingReset: (listener: (reason: SyncPairingReset) => void) => {
      resets.add(listener)
      return () => resets.delete(listener)
    },
    onSyncPairingUpdated: (listener: (session: PublicPairingStatusDto) => void) => {
      updates.add(listener)
      return () => updates.delete(listener)
    },
    ...overrides
  } })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('HTMLElement', window.HTMLElement)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(window.document.querySelector('main')!)
  await act(async () => root!.render(<SyncSettingsPanel onStatusChange={onStatusChange} />))
  return {
    resets, updates, onStatusChange,
    reset: (reason: SyncPairingReset) => [...resets].forEach(listener => listener(reason)),
    update: (session: PublicPairingStatusDto) => [...updates].forEach(listener => listener(session))
  }
}

/** 按界面真实按钮语义操作。 */
function button(name: string): HTMLButtonElement {
  return [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === name)!
}

/** 跟随同目录 SettingsPanel 测试的受控输入方式，避免 linkedom 缺少原生事件实现。 */
function fill(label: string, value: string): void {
  const input = document.querySelector(`[aria-label="${label}"]`)!
  const key = Object.keys(input).find(item => item.startsWith('__reactProps$'))!
  const props = input as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>
  props[key]!.onChange({ target: { value } })
}

it('重复点击只发一轮，同步结束后的历史不能被迟到的轮询覆盖', async () => {
  vi.useFakeTimers()
  const sync = deferred<ReturnType<typeof result>>()
  const poll = deferred<unknown[]>()
  const syncNow = vi.fn(() => sync.promise)
  const getSyncRunHistory = vi.fn().mockResolvedValueOnce([]).mockReturnValueOnce(poll.promise)
    .mockResolvedValue([{ runId: 'done', status: 'SUCCEEDED', stage: 'COMPLETED' }])
  await mount({ syncNow, getSyncRunHistory })
  await act(async () => {
    button('立即同步').click()
    button('立即同步').click()
    await vi.advanceTimersByTimeAsync(1500)
  })
  expect(syncNow).toHaveBeenCalledExactlyOnceWith('cloud')
  expect(getSyncRunHistory).toHaveBeenCalledTimes(2)
  await act(async () => sync.resolve(result()))
  await act(async () => poll.resolve([{ runId: 'old', status: 'RUNNING', stage: 'SYNCING_SNAPSHOT' }]))
  expect(document.body.textContent).toContain('阶段 已完成')
  expect(document.body.textContent).not.toContain('同步快照')
  expect(getSyncRunHistory).toHaveBeenCalledTimes(3)
})

it('同步异常、轮询失败与最终历史读取失败分别保留，不显示假空历史', async () => {
  const sync = deferred<void>()
  const getSyncRunHistory = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('poll failed'))
    .mockRejectedValueOnce(new Error('final failed'))
  await mount({ syncNow: () => sync.promise, getSyncRunHistory })
  await act(async () => button('立即同步').click())
  await act(async () => sync.reject(new Error('run failed')))
  const errors = [...document.querySelectorAll('[role=alert]')].map(item => item.textContent).join(' ')
  for (const message of ['poll failed', 'run failed', 'final failed']) expect(errors).toContain(message)
  expect(document.body.textContent).not.toContain('暂无同步运行记录')
  expect(button('立即同步').disabled).toBe(false)
})

it('回退恢复不丢诊断，最终状态查询失败不被成功通知掩盖', async () => {
  const getSyncStatus = vi.fn().mockResolvedValueOnce(status()).mockRejectedValueOnce(new Error('status unavailable'))
  const syncNow = async () => ({ ...result(), status: 'MORE_WORK',
    diagnostics: [{ code: 'CURSOR_REWIND', message: '已重读游标', retryable: true }] })
  await mount({ getSyncStatus, syncNow })
  await act(async () => button('立即同步').click())
  expect(document.body.textContent).toContain('已重读游标')
  expect(document.body.textContent).toContain('仍有内容待同步')
  expect(document.querySelector('[role=alert]')?.textContent).toContain('status unavailable')
  expect(document.body.textContent).not.toContain('未初始化')
})

it('卸载停止轮询、配对监听、迟到的整体刷新与外层通知', async () => {
  vi.useFakeTimers()
  const sync = deferred<ReturnType<typeof result>>()
  const getSyncRunHistory = vi.fn(async () => [])
  const { onStatusChange, updates, resets } = await mount({ getSyncRunHistory, syncNow: () => sync.promise })
  await act(async () => button('立即同步').click())
  await act(async () => vi.advanceTimersByTimeAsync(400).then(() => undefined))
  expect(getSyncRunHistory).toHaveBeenCalledTimes(3)
  await act(() => root!.unmount())
  root = undefined
  expect(updates.size + resets.size).toBe(0)
  await vi.advanceTimersByTimeAsync(1000)
  sync.resolve(result())
  await sync.promise
  expect(getSyncRunHistory).toHaveBeenCalledTimes(3)
  expect(onStatusChange).not.toHaveBeenCalled()
})

it.each(['http://nas/root/%E6%B5%8B', 'https://nas/proxy', 'nas/proxy'])('保留云端地址 %s，切换账户后不续发旧端点同步', async url => {
  const configured = deferred<{ endpointId: string }>()
  const configureSyncEndpoint = vi.fn(() => configured.promise)
  const syncNow = vi.fn()
  const { reset } = await mount({ configureSyncEndpoint, syncNow })
  await act(() => {
    fill('同步服务器地址', 'https://nas')
    fill('服务器初始化令牌', 'one-time-input')
    fill('代理令牌', 'proxy-only')
  })
  await act(() => fill('同步服务器地址', url))
  expect(document.querySelector<HTMLInputElement>('[aria-label="服务器初始化令牌"]')!.value).toBe('one-time-input')
  expect(document.querySelector<HTMLInputElement>('[aria-label="代理令牌"]')!.value).toBe('proxy-only')
  await act(async () => button('连接并同步').click())
  expect(configureSyncEndpoint).toHaveBeenCalledWith(expect.objectContaining({
    url: url.includes('://') ? url : 'https://' + url, setupToken: 'one-time-input', accessToken: 'proxy-only'
  }))
  expect(document.querySelector<HTMLInputElement>('[aria-label="服务器初始化令牌"]')!.value).toBe('')
  expect(document.querySelector<HTMLInputElement>('[aria-label="代理令牌"]')!.value).toBe('')
  await act(async () => {
    reset('ACCOUNT')
    configured.resolve({ endpointId: 'old' })
  })
  expect(syncNow).not.toHaveBeenCalled()
})

it('设备列表为空时仍按本机 OWNER 状态切换初始化入口，保留地址和代理令牌', async () => {
  const getSyncStatus = vi.fn().mockResolvedValueOnce(status()).mockResolvedValue({ ...status(), isOwner: false })
  const configureSyncEndpoint = vi.fn(async () => ({ endpointId: 'cloud' }))
  await mount({ getSyncStatus, configureSyncEndpoint, syncNow: async () => result() })
  expect(document.querySelector('[aria-label="服务器初始化令牌"]')).not.toBeNull()
  expect(document.body.textContent).toContain('仅空间创建者首次连接空服务器时需要初始化令牌')
  await act(() => {
    fill('同步服务器地址', 'nas')
    fill('服务器初始化令牌', 'one-time-input')
    fill('代理令牌', 'proxy-only')
  })
  await act(async () => button('立即同步').click())
  expect(document.querySelector('[aria-label="服务器初始化令牌"]')).toBeNull()
  expect(document.body.textContent).toContain('请填写空间创建者已初始化的服务器地址')
  expect(document.body.textContent).not.toContain('首次初始化只发送初始化凭据')
  await act(async () => button('连接并同步').click())
  expect(configureSyncEndpoint).toHaveBeenCalledWith(expect.objectContaining({
    url: 'https://nas', setupToken: undefined, accessToken: 'proxy-only'
  }))
})

it('关 LAN 时先到达的会话失效事件不得清掉开关错误和云地址', async () => {
  const pending = deferred<void>()
  const { reset } = await mount({ toggleLanSync: () => pending.promise })
  await act(() => fill('同步服务器地址', 'nas/proxy'))
  await act(async () => button('关闭局域网同步').click())
  await act(async () => {
    reset('LAN')
    pending.reject(new Error('listener close failed'))
  })
  expect(document.body.textContent).toContain('listener close failed')
  expect(document.querySelector<HTMLInputElement>('[aria-label="同步服务器地址"]')!.value).toBe('nas/proxy')
})

it('扫描使用 TLS 验证后的完整空间端点，拒绝把广播别名或子串当作身份', async () => {
  const verified = { deviceId: 'phone', endpointId: 'lan-space:5:space:phone' }
  const getSyncStatus = vi.fn().mockResolvedValueOnce({ ...status(), endpoints: [] }).mockResolvedValue({
    ...status(), endpoints: ['lan:phone-other', verified.endpointId].map(endpointId => ({
      syncSpaceId: 'space', kind: 'LAN', enabled: true, endpointId
    }))
  })
  const device = { id: 'm', deviceId: 'phone', syncSpaceId: 'space', trustState: 'TRUSTED', platform: 'Android' }
  const peers = [{ endpointId: 'mdns:random', deviceId: 'random', verified },
    { endpointId: 'mdns:phone', deviceId: 'phone' }]
  const syncNow = vi.fn(async () => result())
  await mount({ getSyncStatus, listSyncTrustedDevices: async () => [device], syncNow,
    discoverSyncPeers: async () => ({ peers, diagnostic: { message: '接口不可用' } }) })
  await act(async () => button('扫描附近设备').click())
  expect(document.body.textContent).toContain('接口不可用')
  expect(button('发起配对')).toBeDefined()
  expect(button('撤销权限')).toBeUndefined()
  await act(async () => button('立即同步').click())
  expect(syncNow).toHaveBeenCalledExactlyOnceWith(verified.endpointId)
})

/** 给并发握手设置不同的设备、验证码和指纹，避免用同一份内容掩盖弹窗串线。 */
function handshake(id: string, sas: string): PublicPairingStatusDto {
  return {
    sessionId: id, syncSpaceId: 'space', role: 'RESPONDER', status: 'WAITING_CONFIRMATION',
    peerDeviceId: id, peerDisplayName: '手机' + id, peerPlatform: 'Android', sas,
    initiatorFingerprint: 'initiator-' + id, responderFingerprint: 'responder-' + id, expiresAt: Date.now() + 60000,
    isLocalConfirmed: false, isPeerConfirmed: false
  }
}

it('配对事件优先于迟到的列表和确认回包，终态触发刷新', async () => {
  const initial = deferred<PublicPairingStatusDto[]>()
  const confirm = deferred<PublicPairingStatusDto>()
  const { update, onStatusChange } = await mount({
    listSyncPairingSessions: () => initial.promise, confirmSyncPairing: () => confirm.promise
  })
  const session = handshake('session', '332211')
  await act(async () => { update(session); initial.resolve([]) })
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('332211')
  await act(async () => button('确认一致').click())
  await act(async () => {
    update({ ...session, status: 'CONFIRMED', failureMessage: '对端回执未送达' })
    confirm.resolve({ ...session, status: 'WAITING_PEER' })
  })
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(document.body.textContent).toContain('对端回执未送达')
  expect(onStatusChange).toHaveBeenCalledOnce()
})

it('核对中的设备固定，早先的对端轮询、终态和迟到列表不会替换验证码或错误', async () => {
  const a = handshake('a', '111111')
  const b = handshake('b', '222222')
  const c = handshake('c', '333333')
  const list = deferred<PublicPairingStatusDto[]>()
  const confirmSyncPairing = vi.fn(async () => ({ ...b, status: 'CONFIRMED' }))
  const { update } = await mount({ listSyncPairingSessions: () => list.promise, confirmSyncPairing })
  await act(async () => update({ ...a, status: 'WAITING_PEER' }))
  await act(async () => update(b))
  await act(async () => {
    update({ ...a, status: 'WAITING_PEER', failureMessage: '甲轮询失败' })
    list.resolve([a, c])
  })
  const dialog = () => document.querySelector('[role=dialog]')!.textContent
  expect(dialog()).toContain(b.sas)
  expect(dialog()).not.toContain('甲轮询失败')
  await act(async () => update({ ...a, status: 'CANCELLED', failureMessage: '甲已取消' }))
  expect(dialog()).toContain(b.sas)
  expect(dialog()).not.toContain('甲已取消')
  await act(async () => button('确认一致').click())
  expect(confirmSyncPairing).toHaveBeenCalledExactlyOnceWith('b')
  expect(dialog()).toContain(c.sas)
})

it('两个会话都等待对端时保留刚核对的设备，取消后才显示前一台', async () => {
  const a = { ...handshake('a', '111111'), status: 'WAITING_PEER' as const }
  const b = handshake('b', '222222')
  const cancelSyncPairing = vi.fn(async () => undefined)
  const { update } = await mount({ cancelSyncPairing, confirmSyncPairing: async () => ({ ...b, status: 'WAITING_PEER' }) })
  await act(async () => update(a))
  await act(async () => update(b))
  await act(async () => button('确认一致').click())
  await act(async () => update(a))
  const dialog = () => document.querySelector('[role=dialog]')!
  expect(dialog().textContent).toContain(b.peerDisplayName)
  expect(dialog().querySelector('code')?.textContent).toBe(b.peerDeviceId)
  await act(async () => button('取消').click())
  expect(cancelSyncPairing).toHaveBeenCalledExactlyOnceWith(b.sessionId)
  expect(dialog().textContent).toContain(a.peerDisplayName)
})

it('切换至非本地账户后保留全局监听状态和关闭入口，但不能从该账户开启监听', async () => {
  const getAccounts = vi.fn()
    .mockResolvedValueOnce({ currentAccountId: 1, accounts: [{ id: 1, type: 'local' }] })
    .mockResolvedValue({ currentAccountId: 2, accounts: [{ id: 2, type: 'fever' }] })
  const remote = { ...status(), localAccountId: 2, syncSpaceId: null, endpoints: [] }
  const getSyncStatus = vi.fn().mockResolvedValueOnce(status()).mockResolvedValueOnce(remote)
    .mockResolvedValue({ ...remote, isLanEnabled: false, isLanRequested: false })
  const toggleLanSync = vi.fn(async () => undefined)
  const { reset } = await mount({ getAccounts, getSyncStatus, toggleLanSync })
  await act(async () => reset('ACCOUNT'))
  expect(document.body.textContent).toContain('运行中')
  expect(button('创建同步空间')).toBeUndefined()
  await act(async () => button('关闭局域网同步').click())
  expect(toggleLanSync).toHaveBeenCalledExactlyOnceWith(false)
  expect(document.body.textContent).toContain('已停止')
  expect(button('开启局域网同步')).toBeUndefined()
})

it('手动握手仅由配对弹窗展示验证码，确认后没有遗留错误或旧验证码', async () => {
  const session = handshake('manual', '987654')
  const connectManualSyncPeer = vi.fn().mockResolvedValueOnce({ pairingSessionId: session.sessionId })
    .mockResolvedValue(result())
  const { update } = await mount({ connectManualSyncPeer })
  const address = () => document.querySelector<HTMLInputElement>('[aria-label="手动连接地址"]')!.value
  await act(() => fill('手动连接地址', '192.168.1.2:8787'))
  await act(async () => button('连接').click())
  expect(connectManualSyncPeer).toHaveBeenCalledExactlyOnceWith('192.168.1.2:8787')
  expect(address()).toBe('192.168.1.2:8787')
  expect(document.body.textContent).not.toContain('正在同步')
  await act(async () => update(session))
  expect(document.querySelector('[role=dialog]')!.textContent).toContain(session.sas)
  await act(async () => update({ ...session, status: 'CONFIRMED' }))
  expect(document.body.textContent).not.toContain(session.sas)
  expect(document.querySelector('[role=alert]')).toBeNull()
  expect(document.body.textContent).toContain('设备信任已保存')
  expect(address()).toBe('192.168.1.2:8787')
  await act(async () => button('连接').click())
  expect(connectManualSyncPeer).toHaveBeenLastCalledWith('192.168.1.2:8787')
  expect(address()).toBe('')
})

it('首次配对成功后重新验证匿名设备，使用新创建的精确 LAN 端点同步', async () => {
  const peer = { endpointId: 'mdns:alias', deviceId: 'alias', host: 'localhost', port: 8787 }
  const verified = { deviceId: 'phone', endpointId: 'lan-space:5:space:phone' }
  const session = handshake(verified.deviceId, '112233')
  const discoverSyncPeers = vi.fn().mockResolvedValueOnce({ peers: [peer] })
    .mockResolvedValue({ peers: [{ ...peer, verified }] })
  const syncNow = vi.fn(async () => result())
  const getSyncStatus = vi.fn().mockResolvedValue({ ...status(), endpoints: [] })
  const listSyncTrustedDevices = vi.fn().mockResolvedValue([])
  const { update } = await mount({ discoverSyncPeers, syncNow, getSyncStatus, listSyncTrustedDevices,
    initiateSyncPairing: async () => session })
  await act(async () => button('扫描附近设备').click())
  await act(async () => button('发起配对').click())
  getSyncStatus.mockResolvedValue({ ...status(), endpoints: [{
    endpointId: verified.endpointId, kind: 'LAN', enabled: true, syncSpaceId: 'space'
  }] })
  listSyncTrustedDevices.mockResolvedValue([{ id: 'trusted', deviceId: 'phone', trustState: 'TRUSTED', syncSpaceId: 'space' }])
  await act(async () => update({ ...session, status: 'CONFIRMED' }))
  expect(discoverSyncPeers).toHaveBeenCalledTimes(2)
  expect(button('发起配对')).toBeUndefined()
  await act(async () => button('立即同步').click())
  expect(syncNow).toHaveBeenCalledExactlyOnceWith(verified.endpointId)
})

it('重开设置追踪仍在执行的主进程任务，短暂读取失败可见，终态后停止轮询', async () => {
  vi.useFakeTimers()
  const getSyncRunHistory = vi.fn()
    .mockResolvedValueOnce([{ runId: 'run', status: 'RUNNING', stage: 'SYNCING_SNAPSHOT' }])
    .mockRejectedValueOnce(new Error('读取期间断开'))
    .mockResolvedValue([{ runId: 'run', status: 'SUCCEEDED', stage: 'COMPLETED' }])
  await mount({ getSyncRunHistory })
  expect(document.body.textContent).toContain('进行中')
  await act(async () => { await vi.advanceTimersByTimeAsync(400) })
  expect(document.querySelector('[role=alert]')?.textContent).toContain('读取期间断开')
  await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
  expect(document.body.textContent).toContain('阶段 已完成')
  expect(getSyncRunHistory).toHaveBeenCalledTimes(3)
})

it('五类历史清楚区分运行、失败、成功、积压和等待稳定', async () => {
  const stages = ['SYNCING_SNAPSHOT', 'SYNCING_BLOBS', 'COMPLETED', 'MORE_WORK', 'AUTH_STABILITY_PENDING']
  const history = stages.map((stage, index) => ({
    stage, runId: stage, status: ['RUNNING', 'FAILED'][index] ?? 'SUCCEEDED', blobBytesSent: 2048,
    errorMessage: index === 1 ? '附件写入失败' : null
  }))
  await mount({ getSyncRunHistory: async () => history })
  for (const text of ['进行中', '同步快照', '附件写入失败', '2.0 KiB', '成功', '仍有内容待同步', '等待 OWNER 确认稳定历史']) {
    expect(document.body.textContent).toContain(text)
  }
})

it('英文同步面板的入口、辅助标签和输入提示均不含中文', async () => {
  await i18n.changeLanguage('en')
  await mount()
  expect(button('Connect and sync')).toBeDefined()
  expect(button('Scan for nearby devices')).toBeDefined()
  const panel = document.querySelector('.sync-settings-pane')!
  expect(panel.textContent).toContain('Sync history')
  expect(panel.innerHTML).not.toMatch(/\p{Script=Han}/u)
})
