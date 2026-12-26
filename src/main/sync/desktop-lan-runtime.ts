import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncNetworkDiagnostics } from '../../shared/sync-control'
import type { DesktopSyncLanListener } from './desktop-sync-lan-listener'
import type { DesktopMdnsAdvertisementProvider, DesktopMdnsAdvertisementOptions, SyncDiscoveryProvider } from './sync-discovery'
import type { LanInterfaces } from './sync-lan-interfaces'
import type { SyncApplicationLifetime } from './sync-application-lifetime'
import type { DesktopPairingCoordinator } from './sync-pairing-coordinator'
import type { SyncLanReconnectScheduler } from './sync-lan-reconnect'
import { readLanRequested, writeLanRequested } from './sync-lan-preferences'
import { finishAll, type SyncOutboundQueue } from './sync-outbound-queue'

/** 沿用现有网卡检查周期，独立于发现重连的调度周期。 */
const INTERFACE_POLL_MS = 3_000
/** 每代监听使用不同的短匿名标识，不能从广播跟踪长期身份。 */
const DISCOVERY_ID_LENGTH = 12

type Listener = Pick<DesktopSyncLanListener, 'listen' | 'close' | 'tlsPort'>
type Advertisement = Pick<DesktopMdnsAdvertisementProvider, 'start' | 'close'>
type LanState = { enabled: boolean; port: number | null }

interface LanPorts {
  readonly database: DatabaseSync
  readonly lifetime: SyncApplicationLifetime
  readonly pairing: Pick<DesktopPairingCoordinator, 'stop'>
  readonly outbound: Pick<SyncOutboundQueue, 'pauseLan' | 'stopLan'>
  readonly reconnect: Pick<SyncLanReconnectScheduler, 'start' | 'stop'>
  readonly discovery: Pick<SyncDiscoveryProvider, 'close'>
  readonly interfaces: () => LanInterfaces
  readonly listener: () => Listener
  readonly advertise: (options: DesktopMdnsAdvertisementOptions) => Advertisement
  readonly requireReady: () => void
  readonly pauseSnapshots: () => Promise<void>
}

interface ActiveListener {
  readonly listener: Listener
  readonly port: number
  readonly discoveryId: string
  readonly signature: string
}

/** 仅此处拥有 LAN 开关、监听代次、广播及网卡监视时钟。云端队列不随换网关闭。 */
export class DesktopLanRuntime {
  private active?: ActiveListener
  private advertisementInstance?: Advertisement
  private advertisementStatus: { ok: boolean; error: string | null } = { ok: false, error: null }
  private requested: boolean
  private suspendedReason: string | null = null
  private lifecycleTimer: ReturnType<typeof setInterval> | null = null
  private lifecycleBusy = false
  private lifecycleTask: Promise<unknown> = Promise.resolve()

  /** 只读取已保存的开关，启动恢复由宿主完成所有服务装配后触发。 */
  constructor(private readonly ports: LanPorts) {
    this.requested = readLanRequested(ports.database)
  }

  get discoveryId(): string | null { return this.active?.discoveryId ?? null }

  /** 同时公开用户意图与实际监听状态，网络挂起不能被展示成用户关闭。 */
  status() {
    return {
      isLanRequested: this.requested,
      isLanEnabled: !!this.active,
      lanPort: this.active?.port ?? null,
      lanSuspendedReason: this.suspendedReason
    }
  }

  /** 服务关闭或切换网卡期间，迟到的握手不得使用先前监听的 TLS 端口。 */
  pairingPort(): number {
    this.ports.lifetime.requireOpen(true)
    const port = this.active?.listener.tlsPort
    if (!port) throw new Error('Local LAN listener port is not ready for pairing')
    return port
  }

  diagnostics(): SyncNetworkDiagnostics {
    return this.ports.interfaces().diagnostics(this.advertisementStatus)
  }

  /** 关闭应用不改写用户开关；即使最后一次启动失败也要释放其已占用的资源。 */
  close(): Promise<void> {
    this.stopLifecycleMonitor()
    this.ports.reconnect.stop()
    const stop = async (): Promise<void> => {
      this.requested = false
      this.stopLifecycleMonitor()
      await this.stopResources()
    }
    // 应用已关闭准入；立即接管在途发现，不能等队列排空后才观察其释放结果。
    return this.drainLan([this.lifecycleTask.then(stop, stop)])
  }

  /** 将用户操作和恢复、网卡变化放在同一个顺序队列中。 */
  async setLanSyncEnabled(enabled: boolean): Promise<LanState> {
    return this.serializeLifecycle(() => this.updateLanSyncEnabled(enabled))
  }

  /** 用户开关与启动恢复按到达顺序执行，避免旧监听在关闭操作后才发布。 */
  private async updateLanSyncEnabled(enabled: boolean): Promise<LanState> {
    writeLanRequested(this.ports.database, enabled)
    this.requested = enabled
    if (!enabled) {
      this.stopLifecycleMonitor()
      this.suspendedReason = null
      await this.stopRuntime(true)
      return { enabled: false, port: null }
    }
    const result = await this.startRuntime()
    this.startLifecycleMonitor()
    return result
  }

  /** 睡眠只停止本代网络任务，保留持久化开关和未完成的快照。 */
  async suspendLanForSystem(reason = 'SYSTEM_SUSPEND'): Promise<void> {
    return this.serializeLifecycle(async () => {
      if (!this.requested) return
      this.suspendedReason = reason
      await this.stopRuntime()
    })
  }

  /** 启动恢复和系统唤醒共用当前开关，不自动打开被用户关闭的监听。 */
  async resumeLanAfterSystem(): Promise<void> {
    return this.serializeLifecycle(async () => {
      if (!this.requested) return
      this.suspendedReason = null
      await this.startRuntime()
      this.startLifecycleMonitor()
    })
  }

  /** 队列只负责排序；上一项失败后仍可关闭，原任务的拒绝继续交给调用者处理。 */
  private serializeLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    this.ports.lifetime.requireOpen()
    const result = this.lifecycleTask.then(operation, operation)
    this.lifecycleTask = result
    return result
  }

  /** 端口绑定成功后才发布该代身份；组播不可用时保留手动连接能力并显示原因。 */
  private async startRuntime(): Promise<LanState> {
    if (!this.requested || this.active) return { enabled: !!this.active, port: this.active?.port ?? null }
    this.ports.requireReady()
    const network = this.ports.interfaces()
    if (!network.hasUsableLanAddress) {
      this.suspendedReason = 'NO_LAN_INTERFACE'
      return { enabled: false, port: null }
    }
    const listener = this.ports.listener()
    const { port } = await listener.listen()
    const discoveryId = `desk-${randomUUID().replace(/-/g, '').slice(0, DISCOVERY_ID_LENGTH)}`
    this.active = { listener, port, discoveryId, signature: network.signature }
    const advertisement = this.ports.advertise({
      port, deviceId: discoveryId, discoveryId, displayName: 'OrigRead Desktop', protocol: 'https'
    })
    this.advertisementInstance = advertisement
    try {
      await advertisement.start(network)
      this.advertisementStatus = { ok: true, error: null }
    } catch (error) {
      // 广播仅用于发现，失败不能撤销已可用的引导端口，保留诊断供设置页展示。
      this.advertisementStatus = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    this.suspendedReason = null
    this.ports.reconnect.start()
    return { enabled: true, port }
  }

  /** 先发送受理作业的暂停请求，再取消普通出站传输；所有资源都必须等到释放。 */
  private async stopRuntime(explicit = false): Promise<void> {
    const remotePause = explicit ? this.ports.outbound.pauseLan() : undefined
    const localPause = explicit ? this.ports.pauseSnapshots() : undefined
    await this.drainLan([remotePause, localPause, this.stopResources()])
  }

  /** 先同步中止本代调度和探测，其他资源并行释放，不等待互相依赖的配对或会话。 */
  private stopResources(): Promise<void> {
    this.ports.reconnect.stop()
    return finishAll([this.ports.lifetime.stopLan(), this.ports.pairing.stop(), this.ports.outbound.stopLan(),
      this.stopAdvertisement(), this.stopListener()], 'LAN resource shutdown failed')
  }

  /** 生命周期只等待探测终止，发现器另行报告 UDP 回收结果，两者均结束后才能开放下一代。 */
  private async drainLan(tasks: readonly (Promise<void> | undefined)[]): Promise<void> {
    try {
      await finishAll([...tasks, this.ports.discovery.close()], 'LAN shutdown failed')
    } finally {
      this.ports.lifetime.resetLan()
    }
  }

  /** 停广播失败时保留实例，避免误报已停止。 */
  private async stopAdvertisement(): Promise<void> {
    await this.advertisementInstance?.close()
    this.advertisementInstance = undefined
    this.advertisementStatus = { ok: false, error: null }
  }

  /** 监听端口确认关闭后才清理该代端口、网卡签名及匿名 ID。 */
  private async stopListener(): Promise<void> {
    await this.active?.listener.close()
    this.active = undefined
  }

  /** 重复启用只持有一个时钟。 */
  private startLifecycleMonitor(): void {
    if (this.lifecycleTimer) return
    this.lifecycleTimer = setInterval(() => {
      void this.reconcileLanInterfaces().catch((error) => {
        // 网卡重建失败保留用户意图，并完整暴露原因以便下一轮排查。
        console.error('LAN interface reconciliation failed:', error)
      })
    }, INTERFACE_POLL_MS)
    this.lifecycleTimer.unref?.()
  }

  /** 显式关闭和退出时不再排入网卡检查。 */
  private stopLifecycleMonitor(): void {
    if (!this.lifecycleTimer) return
    clearInterval(this.lifecycleTimer)
    this.lifecycleTimer = null
  }

  /** 避免慢速换网期间重复积压相同检查。 */
  private async reconcileLanInterfaces(): Promise<void> {
    if (!this.requested || this.lifecycleBusy || this.suspendedReason === 'SYSTEM_SUSPEND') return
    this.lifecycleBusy = true
    try {
      await this.serializeLifecycle(() => this.refreshLanInterfaces())
    } finally {
      this.lifecycleBusy = false
    }
  }

  /** 进入队列后再检查最新开关和系统状态，过期的网卡检查不重新打开监听。 */
  private async refreshLanInterfaces(): Promise<void> {
    if (!this.requested || this.suspendedReason === 'SYSTEM_SUSPEND') return
    const selection = this.ports.interfaces()
    if (!selection.hasUsableLanAddress) {
      this.suspendedReason = 'NO_LAN_INTERFACE'
      await this.stopRuntime()
      return
    }
    if (!this.active || this.active.signature !== selection.signature) {
      await this.stopRuntime()
      this.suspendedReason = null
      await this.startRuntime()
    }
  }
}
