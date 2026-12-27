import i18n from 'i18next'
import type { OrigReadDesktopApi } from '../../shared/contracts'
import { cloudServerUrl, type SyncDesktopRunResult, type SyncDesktopStatus, type SyncManualResult, type SyncNetworkDiagnostics,
  type SyncPeerCandidate, type SyncRunHistorySummary, type SyncTrustedDeviceSummary } from '../../shared/sync-control'

/** 保留原有的手动发现窗口。 */
const DISCOVERY_MS = 2500
/** 只取设置页能显示的最近十次运行。 */
const RECENT_RUNS = 10
/** 上轮历史读取完成后才开始计时，避免慢 IPC 积压。 */
const PROGRESS_MS = 400

export type SyncNotice = { type: 'info' | 'success' | 'error'; message: string }
type Operation = 'genesis' | 'lan' | 'scan' | 'transfer' | 'remove' | 'revoke'
type Feedback = Operation | 'account' | 'status' | 'devices' | 'diagnostics' | 'history' | 'progress'
export interface SyncSettingsState {
  account?: { id: number; local: boolean }
  status?: SyncDesktopStatus
  devices?: SyncTrustedDeviceSummary[]
  diagnostics?: SyncNetworkDiagnostics
  history?: SyncRunHistorySummary[]
  peers: SyncPeerCandidate[]
  busy: Partial<Record<Operation, boolean>>
  notices: Partial<Record<Feedback, SyncNotice>>
}

export interface ServerRequest { space: string; url: string; setup: string; proxy: string }
type Publish = (state: SyncSettingsState) => void

/** 同步与维护的结果分开：本轮结束不代表没有积压或待确认的历史。 */
function runNotice(result: SyncDesktopRunResult): SyncNotice {
  const counts = i18n.t('syncCounts', {
    sent: result.pushedOperationIds.length, received: result.pulledOperationIds.length,
    applied: result.appliedOperationIds.length
  })
  const details = result.diagnostics.map(item => item.message)
  if (result.rejectedOperationIds.length) details.push(i18n.t('syncRejectedCount', { total: result.rejectedOperationIds.length }))
  // 已恢复的游标回退和可选附件待补取属于本轮诊断，不能把已落库的成功历史改判为失败。
  if (result.rejectedOperationIds.length || result.diagnostics.some(item => !item.retryable)) {
    return { type: 'error', message: i18n.t('syncRunError', { counts, details: details.join(i18n.t('syncDetailSeparator')) }) }
  }
  if (result.status === 'MORE_WORK') details.push(i18n.t('syncRemaining'))
  if (result.maintenanceStatus === 'AUTH_STABILITY_PENDING') {
    details.push(i18n.t('syncAwaitOwner'))
  }
  if (details.length) return { type: 'info', message: i18n.t('syncRunDone', { counts, details: details.join(i18n.t('syncDetailSeparator')) }) }
  return { type: 'success', message: i18n.t('syncDone', { counts }) }
}

/** 设置页只报告当前账户的真实错误，不把刷新异常归到前一个已提交的动作。 */
function failure(label: string, error: unknown): SyncNotice {
  return { type: 'error', message: `${label}: ${error instanceof Error ? error.message : String(error)}` }
}

/** 每个请求独立产生数据或诊断，不用一项失败清空整个面板。 */
function unpack<T>(result: PromiseSettledResult<T>, label: string): { value?: T; error?: SyncNotice } {
  if (result.status === 'fulfilled') return { value: result.value }
  return { error: failure(label, result.reason) }
}

/** 账户实例拥有所有 UI 请求与轮询，不取消由主进程持有的已提交同步。 */
export class SyncSettingsController {
  private state: SyncSettingsState = { peers: [], busy: {}, notices: {} }
  private disposed = false
  private revision = 0
  private historyRevision = 0
  private timer?: ReturnType<typeof setTimeout>
  private tracking = false
  private lanRevision = 0
  private rescanAfterPairing = false

  constructor(private readonly api: OrigReadDesktopApi, private readonly publish: Publish,
    private readonly onStatusChange: () => void) {}

  /** 只在打开或切换账户时读取账户类型，轮询不枚举账户或凭据。 */
  async open(): Promise<void> {
    try {
      const { accounts, currentAccountId } = await this.api.getAccounts()
      if (this.disposed) return
      const current = accounts.find(account => account.id === currentAccountId)
      if (!current) throw new Error(i18n.t('syncMissingAccount'))
      this.update({ account: { id: current.id, local: current.type === 'local' } })
    } catch (error) {
      // 账户读取失败不能当成本地账户继续发出操作。
      this.notice('account', failure(i18n.t('syncAccountError'), error))
      return
    }
    await this.refresh(false)
  }

  /** 立即停止派发，迟到的 IPC 不再写页面或发起下一步。 */
  dispose(): void {
    this.disposed = true
    this.stopProgress()
  }

  /** 换网使原发现结果失效，不中断独立的云端传输。 */
  resetLan(): void {
    this.lanRevision++
    this.rescanAfterPairing = false
    this.update({ peers: [] })
    if (!this.state.busy.lan) void this.refresh(false)
  }

  /** 配对可能换空间。原广播无法证明新身份，必须通过主进程重新作 TLS 挑战。 */
  pairingEnded(confirmed: boolean): void {
    void this.refresh(true)
    if (!confirmed || this.disposed) return
    if (this.state.busy.scan) {
      this.rescanAfterPairing = true
      this.lanRevision++
    } else if (this.state.peers.length) {
      void this.scan()
    }
  }

  /** 通知和动作各自独立，配对终态可与操作失败同时显示。 */
  private update(delta: Partial<SyncSettingsState>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...delta }
    this.publish(this.state)
  }

  /** 只有对应来源能清除自己的消息。 */
  notice(key: Feedback, value?: SyncNotice): void {
    this.update({ notices: { ...this.state.notices, [key]: value } })
  }

  /** 刷新不等待运行历史，诊断失败也不阻止显示已成功读取的身份和设备。 */
  async refresh(changed: boolean): Promise<void> {
    if (this.disposed || !this.state.account) return
    const issued = ++this.revision
    if (!this.tracking) void this.readHistory()
    const results = await Promise.allSettled([
      this.api.getSyncStatus(), this.api.listSyncTrustedDevices(), this.api.getSyncDiagnostics()
    ])
    if (this.disposed || issued !== this.revision) return
    const status = unpack(results[0], i18n.t('syncStatusError'))
    const devices = unpack(results[1], i18n.t('syncDevicesError'))
    const diagnostics = unpack(results[2], i18n.t('syncDiagnosticsError'))
    if (status.value && status.value.localAccountId !== this.state.account.id) return
    this.update({
      status: status.value, devices: devices.value, diagnostics: diagnostics.value,
      notices: { ...this.state.notices, status: status.error, devices: devices.error, diagnostics: diagnostics.error }
    })
    if (changed) this.onStatusChange()
  }

  /** 重新打开页面时，主进程可能仍在执行前一个页面启动的任务。 */
  private followingRun(): boolean {
    return this.tracking || this.state.history?.some(run => run.status === 'RUNNING') === true
  }

  /** 新一次读取或同步结束均使旧回复失效；轮询失败独立保留到用户关闭或下一次执行。 */
  private async readHistory(): Promise<void> {
    clearTimeout(this.timer)
    const issued = ++this.historyRevision
    try {
      const history = await this.api.getSyncRunHistory(RECENT_RUNS)
      if (this.disposed || issued !== this.historyRevision) return
      this.update({ history, notices: { ...this.state.notices, history: undefined } })
    } catch (error) {
      // 不能把读取失败显示为“暂无记录”，也不以成功通知覆盖失败。
      if (this.disposed || issued !== this.historyRevision) return
      if (this.followingRun()) this.notice('progress', failure(i18n.t('syncProgressError'), error))
      else this.update({ history: undefined, notices: { ...this.state.notices, history: failure(i18n.t('syncHistoryError'), error) } })
    }
    if (this.followingRun()) this.timer = setTimeout(() => void this.readHistory(), PROGRESS_MS)
  }

  /** 停掉尚未触发的回调，并让已发出的进度查询失去写权。 */
  private stopProgress(): void {
    clearTimeout(this.timer)
    this.tracking = false
    this.historyRevision++
  }

  /** 同类动作立即去重；关 LAN、撤销或移除端点仍可主动终止在途同步。 */
  private async perform(key: Operation, label: string, action: () => Promise<SyncNotice | void>): Promise<void> {
    if (this.disposed || this.state.busy[key]) return
    this.update({ busy: { ...this.state.busy, [key]: true }, notices: { ...this.state.notices, [key]: undefined } })
    try {
      const result = await action()
      if (result) this.notice(key, result)
    } catch (error) {
      // 主进程可能已部分提交，保留原始失败，随后仍从持久层刷新。
      this.notice(key, failure(label, error))
    } finally {
      if (key === 'transfer') this.stopProgress()
      await this.refresh(key !== 'scan')
      this.update({ busy: { ...this.state.busy, [key]: undefined } })
    }
  }

  /** 本机基线初始化不要求启用 LAN。 */
  activate(): Promise<void> {
    return this.perform('genesis', i18n.t('syncSetupError'), async () => { await this.api.activateSyncGenesis() })
  }

  /** 主进程状态区分监听意图和实际端口；挂起时不提示已开始广播。 */
  toggleLan(enabled: boolean): Promise<void> {
    return this.perform('lan', i18n.t('syncToggleError'), async () => { await this.api.toggleLanSync(enabled) })
  }

  /** 发现可同时返回可用候选和失败诊断；端点可能刚刚由主进程创建。 */
  async scan(): Promise<void> {
    await this.perform('scan', i18n.t('syncScanError'), async () => {
      const issued = this.lanRevision
      this.update({ peers: [] })
      const { peers, diagnostic } = await this.api.discoverSyncPeers(DISCOVERY_MS)
      if (issued !== this.lanRevision) return
      this.update({ peers })
      if (diagnostic) return { type: 'error', message: diagnostic.message }
      if (!peers.length) return { type: 'info', message: i18n.t('syncNoNodes') }
    })
    if (this.rescanAfterPairing && !this.disposed) {
      this.rescanAfterPairing = false
      await this.scan()
    }
  }

  /** 由主进程按当前授权账本撤销成员，不删除本机数据。 */
  revoke(deviceId: string): Promise<void> {
    return this.perform('revoke', i18n.t('syncRevokeError'), async () => {
      await this.api.revokeSyncTrustedDevice(deviceId)
      return { type: 'success', message: i18n.t('syncRevokeDone') }
    })
  }

  /** 移除本机端点，不删除服务器空间。 */
  remove(id: string): Promise<void> {
    return this.perform('remove', i18n.t('syncRemoveError'), () => this.api.removeSyncEndpoint(id))
  }

  /** 连接、手动探测和直接同步共享进度与最终刷新。 */
  private async track(start: () => Promise<SyncManualResult>): Promise<SyncNotice | undefined> {
    this.notice('progress')
    this.notice('transfer', { type: 'info', message: i18n.t('syncTransferring') })
    this.tracking = true
    const work = start()
    void this.readHistory()
    const result = await work
    if ('pairingSessionId' in result) {
      // 验证码和配对结果由该会话的更新事件接管。
      this.notice('transfer')
      return
    }
    return runNotice(result)
  }

  /** 已配置端点由主进程核验归属与身份。 */
  sync(id: string): Promise<void> {
    return this.perform('transfer', i18n.t('syncTransferError'), () => this.track(() => this.api.syncNow(id)))
  }

  /** 仅收到实际同步回执后清空地址，配对完成仍需用原地址发起首次同步。 */
  manual(address: string, connected: () => void): Promise<void> {
    return this.perform('transfer', i18n.t('syncManualError'), async () => {
      const result = await this.track(() => this.api.connectManualSyncPeer(address.trim()))
      if (!this.disposed && result && result.type !== 'error') connected()
      return result
    })
  }

  /** 初始化令牌只在此请求中提交；页面已离开时不得发起第二次 IPC。 */
  connect(input: ServerRequest, saved: () => void): Promise<void> {
    return this.perform('transfer', i18n.t('syncTransferError'), async () => {
      this.notice('transfer', { type: 'info', message: i18n.t('syncConnectingServer') })
      const url = cloudServerUrl(input.url)
      const endpoint = await this.api.configureSyncEndpoint({
        syncSpaceId: input.space, kind: 'SERVER', displayName: new URL(url).host, url,
        setupToken: input.setup.trim() || undefined, accessToken: input.proxy.trim() || undefined
      })
      if (this.disposed) return
      saved()
      return this.track(() => this.api.syncNow(endpoint.endpointId))
    })
  }
}
