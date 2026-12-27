import { lanDeviceId, lanEndpointId } from './sync-lan-endpoint'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import type { SecretStore } from '../security/secret-store'
import type {
  SyncDesktopRunResult,
  SyncDesktopStatus,
  SyncDiscoverySnapshot,
  SyncManualResult,
  SyncEndpointConfig,
  SyncEndpointInput,
  SyncPeerRegistration,
  SyncTrustedDeviceSummary,
  SyncNetworkDiagnostics
} from '../../shared/sync-control'
import type { SyncAuthProtocolObject } from '../../shared/sync-protocol'
import { SyncHttpEndpointSession } from './sync-http-session'
import { DesktopMdnsDiscoveryProvider, DesktopMdnsAdvertisementProvider, DISCOVERY_MS } from './sync-discovery'
import type { SyncStateRepository, SyncEndpointConfigRecord } from './sync-state-repository'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncSessionCoordinator } from './sync-session-coordinator'
import type { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import type { DesktopGenesisSnapshotService, DesktopGenesisCutoverResult } from './genesis-snapshot-service'
import { DesktopSyncLanListener } from './desktop-sync-lan-listener'
import { createDesktopPairing, type DesktopPairingCoordinator, type ActivePairingSession } from './sync-pairing-coordinator'
import { SyncLanPeerTlsClient } from './sync-lan-tls'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import { DesktopSyncRunHistory, type SyncRunHistoryRecord } from './sync-run-history'
import { SyncLanReconnectScheduler } from './sync-lan-reconnect'
import { SyncCloudSchedule } from './sync-cloud-schedule'
import { SyncOutboundAttempt } from './sync-outbound-attempt'
import { SyncOutboundQueue, finishAll, type OutboundTarget, type SyncWake } from './sync-outbound-queue'
import { SyncApplicationLifetime } from './sync-application-lifetime'
import { SyncEndpointDirectory } from './sync-endpoint-directory'
import { SyncLanPeers } from './sync-lan-peers'
import { DesktopLanRuntime } from './desktop-lan-runtime'
import { LanInterfaces } from './sync-lan-interfaces'

export { formatSyncUrl } from './sync-lan-peers'

/** 独立于 LAN 开关及网络连接检查本地维护机会，实际工作每日一次。 */
const MAINTENANCE_POLL_MS = 60_000
/** 设置页默认读取最近一百条本空间运行记录。 */
const HISTORY_LIMIT = 100
/** 设备指纹沿用十六个字节和分隔符的展示长度。 */
const FINGERPRINT_LENGTH = 47

interface DesktopSyncDependencies {
  readonly runtime: SyncRuntimeRepository
  readonly state: SyncStateRepository
  readonly sessions: SyncSessionCoordinator
  readonly keys: DesktopSyncDeviceSigningKeyStore
  readonly secrets: SecretStore
  readonly localAccountId: () => number
  readonly genesis: DesktopGenesisSnapshotService
  readonly beforeRun: (syncSpaceId: string) => void
  readonly isAccountSyncEligible: (localAccountId: number) => boolean
  readonly apply: SyncApplyCoordinator
  readonly signer: DesktopSyncOperationSigner
  readonly localBlobStore?: DesktopSyncLocalBlobStore
  readonly snapshotInstaller?: DesktopSnapshotInstallService
}

/** 宿主同步入口统一账户准入、单轮任务队列和退出屏障；LAN 资源不归单次同步所有。 */
export class DesktopSyncService {
  private readonly lifetime = new SyncApplicationLifetime()
  private readonly endpoints: SyncEndpointDirectory
  private readonly peers: SyncLanPeers
  private readonly lan: DesktopLanRuntime
  private readonly pairingCoordinatorInstance: DesktopPairingCoordinator
  private readonly authLedgerInstance: DesktopAuthLedgerService
  private readonly outbound: SyncOutboundQueue
  private readonly history: DesktopSyncRunHistory
  private shutdown?: Promise<void>
  private businessDataChangedListener?: (localAccountId: number) => void
  private readonly maintenanceTimer: ReturnType<typeof setInterval>
  private readonly cloud = new SyncCloudSchedule(space => this.checkSchedule('change', space))

  /** 所有入口共用同一端点目录、授权账本和队列，装配完成后才启动维护时钟。 */
  constructor(private readonly deps: DesktopSyncDependencies) {
    const { runtime, state, sessions, keys, secrets, beforeRun, localAccountId, apply } = deps
    const account = () => this.requirePhaseAAccount()
    this.history = new DesktopSyncRunHistory(runtime.databaseHandle())
    this.endpoints = new SyncEndpointDirectory({
      runtime, state, secrets, account, lifetime: this.lifetime, cancel: id => this.outbound.cancel(id)
    })
    const attempt = new SyncOutboundAttempt({
      runtime, state, sessions, history: this.history, beforeRun, account,
      token: id => this.endpoints.token(id),
      sign: (device, material) => keys.signBase64(device, material),
      open: options => new SyncHttpEndpointSession(options),
      notify: id => this.businessDataChangedListener?.(id)
    })
    this.outbound = new SyncOutboundQueue(job => {
      const task = attempt.execute(job)
      return job.target.lan ? task : this.cloud.track(job.target.endpointId, task)
    })
    this.authLedgerInstance = new DesktopAuthLedgerService(runtime, state, apply)
    this.pairingCoordinatorInstance = this.createPairing()
    // 自动与手动查询共用同一个在途登记表，停机时由 LAN 运行时等待 UDP 释放。
    const discovery = new DesktopMdnsDiscoveryProvider()
    this.peers = new SyncLanPeers({
      runtime, state, localAccountId, requireAccount: account, lifetime: this.lifetime,
      endpoints: this.endpoints, pairing: this.pairingCoordinatorInstance, discoveryId: () => this.lan.discoveryId,
      discovery,
      connect: (url, options) => SyncLanPeerTlsClient.connect(url, options),
      run: (id, signal, check) => this.run(id, signal, check)
    })
    this.lan = this.createLanRuntime(discovery)
    runtime.outbox.onLocalWrite = space => this.cloud.changed(space)
    // 配对会写入成员授权，即使没有文章变更也要让新设备尽早能访问云端。
    this.pairingCoordinatorInstance.onSessionUpdated(session => {
      if (session.status === 'CONFIRMED') this.cloud.changed(session.syncSpaceId)
    })
    this.maintenanceTimer = setInterval(() => this.checkSchedule('timer'), MAINTENANCE_POLL_MS)
    this.maintenanceTimer.unref?.()
  }

  /** 配对只读取当前已绑定的端口，加入新空间时先核验本地身份回填结果。 */
  private createPairing(): DesktopPairingCoordinator {
    const { runtime, state, keys, signer, localAccountId, genesis } = this.deps
    return createDesktopPairing({
      runtime, state, keys, signer, accountId: localAccountId, authLedger: this.authLedgerInstance,
      listenerPort: () => {
        this.requirePhaseAAccount()
        return this.lan.pairingPort()
      },
      prepareJoinedSpaceIdentities: (syncSpaceId, account, now) => {
        const report = genesis.backfillIdentitiesForSpace(syncSpaceId, account, now)
        if (report.conflicts.length > 0) {
          throw new Error(`Space join identity backfill found ${report.conflicts.length} canonical identity conflict(s)`)
        }
      }
    })
  }

  /** 监听重建仅重开局域网调度，自动任务与用户手动任务仍使用同一端点队列。 */
  private createLanRuntime(discovery: DesktopMdnsDiscoveryProvider): DesktopLanRuntime {
    const { runtime } = this.deps
    return new DesktopLanRuntime({
      database: runtime.databaseHandle(), lifetime: this.lifetime, pairing: this.pairingCoordinatorInstance,
      outbound: this.outbound, discovery, pauseSnapshots: () => this.pauseLanSnapshots(),
      interfaces: () => new LanInterfaces(), listener: () => this.createLanListener(),
      advertise: options => new DesktopMdnsAdvertisementProvider(options),
      requireReady: () => {
        const binding = runtime.findBinding(this.requirePhaseAAccount())
        if (!binding || !runtime.findDeviceIdentity()) throw new Error('Sync Space or device identity is not initialized')
      },
      reconnect: new SyncLanReconnectScheduler({
        discover: async signal => { await this.discoverLan(DISCOVERY_MS, signal) },
        sync: signal => this.refreshLan(signal),
        onError: error => console.error('LAN rediscovery/sync failed:', error)
      })
    })
  }

  /** 被动接收和快照提交复用本机服务；事务提交后仅刷新实际发生变更的账户。 */
  private createLanListener(): DesktopSyncLanListener {
    return new DesktopSyncLanListener({
      runtime: this.deps.runtime, state: this.deps.state, keys: this.deps.keys,
      ledger: this.authLedgerInstance, signer: this.deps.signer, apply: this.deps.apply,
      pairing: this.pairingCoordinatorInstance, localBlobStore: this.deps.localBlobStore,
      genesis: this.deps.genesis, snapshotInstaller: this.deps.snapshotInstaller, localAccountId: this.deps.localAccountId
    }, {
      port: 0, host: '::', onBusinessDataChanged: (space) => {
        const binding = this.deps.runtime.findBindingBySpace(space)
        if (binding) this.businessDataChangedListener?.(binding.localAccountId)
      }
    })
  }

  /** 本次状态展示和故障摘要使用同一组端点记录。 */
  status(): SyncDesktopStatus {
    const localAccountId = this.deps.localAccountId()
    const binding = this.deps.runtime.findBinding(localAccountId)
    const device = this.deps.runtime.findDeviceIdentity()
    const endpoints = binding ? this.endpoints.list(binding.syncSpaceId) : []
    // 与 provisioningRoot 一致：当前 OWNER 必须也是空间根的签发设备。
    const history = binding && device ? this.deps.runtime.listAuthObjects(binding.syncSpaceId) : []
    const root = history[0]
    const isOwner = root?.objectType === 'SPACE_ROOT' && root.authorDeviceId === device?.deviceId &&
      history.at(-1)?.ownerDeviceId === device?.deviceId
    return {
      localAccountId,
      syncSpaceId: binding?.syncSpaceId ?? null,
      lifecycleState: binding?.lifecycleState ?? null,
      snapshotInstalling: binding ? this.deps.snapshotInstaller?.snapshotJobs?.isInstalling(binding.syncSpaceId) ?? false : false,
      deviceId: device?.deviceId ?? null,
      isOwner,
      coverage: binding ? this.deps.state.getCoverage(binding.syncSpaceId) : null,
      endpoints,
      lastDiagnostics: endpoints.flatMap(endpoint => endpoint.lastError ? [endpoint.lastError] : []),
      ...this.lan.status()
    }
  }

  /** 对端离线不阻断同轮其他设备，错误汇总交给重连调度器。 */
  private async refreshLan(signal: AbortSignal): Promise<void> {
    const binding = this.deps.runtime.findBinding(this.deps.localAccountId())
    if (!binding) return
    const failures: unknown[] = []
    for (const endpoint of this.deps.state.listEndpoints(binding.syncSpaceId)) {
      signal.throwIfAborted()
      if (!endpoint.enabled || !lanDeviceId(endpoint.syncSpaceId, endpoint.endpointId)) continue
      try { await this.outbound.automatic(this.target(endpoint), signal) } catch (error) {
        // 一台离线设备不阻止其他在线设备收敛；仍向调度器暴露本轮失败以进入退避。
        failures.push(error)
      }
    }
    if (failures.length) throw new AggregateError(failures, 'LAN peer synchronization failed')
  }

  /** 本地维护沿用分钟时钟，不受云轮询退避或写入事件影响。 */
  private maintainLocal(space: string): void {
    try {
      this.deps.sessions.maintainLocal(space)
    } catch (error) {
      // 压缩失败保留原始异常和空间信息，不取消本轮独立的云端机会。
      console.error('Local Sync maintenance failed:', space, error)
    }
  }

  /** 网络恢复不依赖 LAN 开关，也不等待下一轮维护。 */
  networkRestored(): void {
    this.cloud.reset()
    this.checkSchedule('online')
  }

  /** 延时写入事件可能跨越账户切换，不能唤醒其他账户的云端点。 */
  private checkSchedule(reason: SyncWake, changedSpace?: string): void {
    if (this.shutdown) return
    try {
      const binding = this.deps.runtime.findBinding(this.deps.localAccountId())
      if (!binding || (reason === 'change' && changedSpace !== binding.syncSpaceId)) return
      if (reason === 'timer') this.maintainLocal(binding.syncSpaceId)
      if (binding.lifecycleState === 'ACTIVE') this.refreshCloud(binding.syncSpaceId, reason)
    } catch (error) {
      // 端点枚举或准入失败与已启动的异步网络任务分开诊断。
      console.error('Cloud synchronization scheduling failed:', error)
    }
  }

  /** 复用维护时钟触发空闲云端点，不重复启动手动会话或盲重试需要用户处理的授权错误。 */
  private refreshCloud(space: string, reason: SyncWake): void {
    for (const endpoint of this.deps.state.listEndpoints(space)) {
      if (endpoint.kind !== 'SERVER' || !endpoint.enabled) continue
      if (!this.cloud.due(endpoint.endpointId, reason === 'change')) continue
      if (endpoint.lastError && /Sync endpoint (401|403)|AUTH_REVOKED|SNAPSHOT_INCOMPATIBLE/.test(endpoint.lastError)) continue
      void this.outbound.automatic(this.target(endpoint), undefined, reason).catch(error => {
        // 后台调用没有交互式错误接收者，保留网络和持久化失败的完整原因。
        console.error('Cloud synchronization failed:', error)
      })
    }
  }

  /** 以当前本地账户开启基线，关闭数据库前等待基线作业结束。 */
  activateGenesis(): Promise<DesktopGenesisCutoverResult> {
    return this.lifetime.use(false, () => this.deps.genesis.runPagedAsync({ localAccountId: this.requirePhaseAAccount() }))
  }

  connectEndpoint(input: SyncEndpointInput): Promise<SyncEndpointConfig> {
    return this.endpoints.connectEndpoint(input)
  }

  configureEndpoint(input: SyncEndpointInput): SyncEndpointConfig {
    return this.endpoints.configureEndpoint(input)
  }

  async removeEndpoint(endpointId: string): Promise<void> {
    await this.endpoints.removeEndpoint(endpointId)
    this.cloud.reset(endpointId)
  }

  /** 注册长期公钥，返回与设备信息页相同的指纹。 */
  registerPeer(value: SyncPeerRegistration): { fingerprint: string } {
    this.requirePhaseAAccount()
    const normalized = value.publicKeySpkiBase64.trim()
    if (!normalized) throw new Error('Peer public key is required for pairing')
    this.deps.state.registerPeer({
      syncSpaceId: value.syncSpaceId, deviceId: value.deviceId.trim(), publicKeySpkiBase64: normalized,
      status: 'ACTIVE', authEpoch: value.authEpoch ?? 0, updatedAt: Date.now()
    })
    return { fingerprint: fingerprint(normalized) }
  }

  /** 手动同步由端点队列负责实际准入，不能与后台机会共用已固定的目标。 */
  async run(endpointId: string, signal?: AbortSignal, beforeStart?: () => void): Promise<SyncDesktopRunResult> {
    this.lifetime.requireOpen()
    signal?.throwIfAborted()
    const endpoint = this.deps.state.findEndpoint(endpointId)
    if (!endpoint?.enabled) throw new Error(`Sync endpoint ${endpointId} is not enabled`)
    const target = this.target(endpoint)
    return this.outbound.manual(target, signal, () => {
      beforeStart?.()
      if (!target.lan) this.cloud.reset(endpointId)
    })
  }

  /** 在排队前固定发起账户和目标空间，执行时再核验绑定。 */
  private target(endpoint: SyncEndpointConfigRecord): OutboundTarget {
    const lan = endpoint.kind !== 'SERVER' || lanDeviceId(endpoint.syncSpaceId, endpoint.endpointId) !== null
    this.lifetime.requireOpen(lan)
    return { endpointId: endpoint.endpointId, syncSpaceId: endpoint.syncSpaceId, kind: endpoint.kind, lan,
      localAccountId: this.requirePhaseAAccount() }
  }

  /** 接入宿主界面通知；同步服务只报告发生变化的账户，不依赖 Electron。 */
  setBusinessDataChangedListener(listener: (localAccountId: number) => void): void {
    this.businessDataChangedListener = listener
  }

  /** 只读取当前绑定空间的历史。 */
  listRunHistory(limit = HISTORY_LIMIT): SyncRunHistoryRecord[] {
    const binding = this.deps.runtime.findBinding(this.deps.localAccountId())
    if (!binding) return []
    return this.history.list(binding.syncSpaceId, limit)
  }

  discoverLan(timeoutMs = DISCOVERY_MS, signal?: AbortSignal): Promise<SyncDiscoverySnapshot> {
    return this.peers.discoverLan(timeoutMs, signal)
  }

  connectManual(urlOrHost: string): Promise<SyncManualResult> {
    return this.peers.connectManual(urlOrHost)
  }

  /** 未传设备 ID 时展示当前本机设备的指纹。 */
  publicKeyFingerprint(deviceId?: string): string | null {
    const device = this.deps.runtime.findDeviceIdentity()
    const id = deviceId ?? device?.deviceId
    if (!id) return null
    return fingerprint(this.deps.keys.publicKeySpkiBase64(id))
  }

  setLanSyncEnabled(enabled: boolean): Promise<{ enabled: boolean; port: number | null }> {
    return this.lan.setLanSyncEnabled(enabled)
  }

  suspendLanForSystem(reason?: string): Promise<void> {
    return this.lan.suspendLanForSystem(reason)
  }

  resumeLanAfterSystem(): Promise<void> {
    return this.lan.resumeLanAfterSystem()
  }

  async diagnostics(): Promise<SyncNetworkDiagnostics> {
    return this.lan.diagnostics()
  }

  /** 显式关闭才请求暂停本地快照；不对其他空间重复广播取消。 */
  private async pauseLanSnapshots(): Promise<void> {
    const binding = this.deps.runtime.findBinding(this.deps.localAccountId())
    if (!binding) return
    this.deps.genesis.snapshotOwners?.requestCancel(binding.syncSpaceId)
    this.deps.snapshotInstaller?.snapshotJobs?.cancelForSpace(binding.syncSpaceId)
  }

  getPairingCoordinator(): DesktopPairingCoordinator {
    return this.pairingCoordinatorInstance
  }

  /** 将握手注册到本代 LAN 生命周期。 */
  async initiatePairing(targetHost: string, targetPort: number, localBindAddress?: string): Promise<ActivePairingSession> {
    this.requirePhaseAAccount()
    return this.lifetime.use(true, () => this.pairingCoordinatorInstance.initiatePairing(
      targetHost, targetPort, { localBindAddress }
    ))
  }

  /** 只有当前本地账户可以确认仍有效的配对。 */
  async confirmPairingSession(sessionId: string): Promise<ActivePairingSession> {
    this.requirePhaseAAccount()
    return this.lifetime.use(true, () => this.pairingCoordinatorInstance.confirmSession(sessionId))
  }

  async cancelPairingSession(sessionId: string): Promise<void> {
    return this.lifetime.use(true, () => this.pairingCoordinatorInstance.cancelSession(sessionId))
  }

  /** 撤销权限按最近授权对象中的所有者计算。 */
  listTrustedDevices(): SyncTrustedDeviceSummary[] {
    const localAccountId = this.deps.localAccountId()
    const binding = this.deps.runtime.findBinding(localAccountId)
    if (!binding) return []
    const devices = this.deps.state.listTrustedDevices(binding.syncSpaceId)
    const history = this.deps.runtime.listAuthObjects(binding.syncSpaceId)
    const ownerId = history.at(-1)?.ownerDeviceId
    const localOwner = !!ownerId && ownerId === this.deps.runtime.findDeviceIdentity()?.deviceId

    return devices.map((dev) => ({
      id: dev.id,
      syncSpaceId: dev.syncSpaceId,
      deviceId: dev.deviceId,
      staticPublicKey: dev.staticPublicKey,
      fingerprint: dev.fingerprint,
      displayName: dev.displayName,
      platform: dev.platform,
      trustState: dev.trustState,
      pairedAt: dev.pairedAt,
      lastSeenAt: dev.lastSeenAt,
      authEpoch: dev.authEpoch,
      isOwner: dev.deviceId === ownerId,
      canRevoke: localOwner && dev.deviceId !== ownerId && dev.trustState === 'TRUSTED'
    }))
  }

  /** 授权撤销先持久化，随后终止目标设备所有在途及待执行任务。 */
  async revokeTrustedDevice(deviceId: string): Promise<void> {
    const localAccountId = this.requirePhaseAAccount()
    const binding = this.deps.runtime.findBinding(localAccountId)
    if (!binding) throw new Error('Sync Space or device identity is not initialized')
    const revokeObject = this.authLedgerInstance.revokeMember(binding.syncSpaceId, deviceId, this.deps.signer)
    this.cloud.changed(binding.syncSpaceId)

    // 授权已持久化即中止传输，不因本地展示状态写入失败而继续发送。
    const endpointId = lanEndpointId(this.deps.state, binding.syncSpaceId, deviceId)
    await finishAll([this.outbound.cancel(endpointId), this.disableRevokedPeer(revokeObject, deviceId, endpointId)],
      'Revoked peer cleanup failed')
  }

  /** 撤销对象已落账，更新本地信任投影和对应端点，不误停其他设备。 */
  private async disableRevokedPeer(revoke: SyncAuthProtocolObject, deviceId: string, endpointId: string): Promise<void> {
    const { syncSpaceId, authEpoch } = revoke
    this.deps.state.updateTrustedDeviceState({
      syncSpaceId, deviceId, trustState: 'REVOKED', authEpoch, lastSeenAt: Date.now()
    })
    this.deps.state.registerPeer({
      syncSpaceId, deviceId, authEpoch, status: 'REVOKED', updatedAt: Date.now(),
      publicKeySpkiBase64: this.deps.state.findPeer(syncSpaceId, deviceId)?.publicKeySpkiBase64 ?? ''
    })
    const endpoint = this.deps.state.findEndpoint(endpointId)
    if (endpoint) this.deps.state.upsertEndpoint({ ...endpoint, enabled: false, updatedAt: Date.now() })
  }

  /** Electron 在该屏障后才可关闭数据库；多次退出请求等待同一批资源。 */
  close(): Promise<void> {
    this.shutdown ??= this.shutdownAll()
    return this.shutdown
  }

  /** 先禁止新工作，再串接最后一次 LAN 停止，不能让旧启动任务在退出后恢复调度。 */
  private async shutdownAll(): Promise<void> {
    const pending = this.lifetime.close()
    clearInterval(this.maintenanceTimer)
    this.deps.runtime.outbox.onLocalWrite = undefined
    this.cloud.close()
    const lan = this.lan.close()
    await finishAll([pending, this.outbound.close(), lan], 'Sync shutdown failed')
  }

  /** 入队及实际执行均核验当前账户，防止排队期间账户被切换。 */
  private requirePhaseAAccount(): number {
    this.lifetime.requireOpen()
    const localAccountId = this.deps.localAccountId()
    if (!this.deps.isAccountSyncEligible(localAccountId)) {
      throw new Error('R10 Phase A only supports Local Account')
    }
    return localAccountId
  }
}

/** 保持本机公钥与手工登记公钥的指纹展示一致。 */
function fingerprint(publicKeySpkiBase64: string): string {
  const digest = Buffer.from(publicKeySpkiBase64, 'base64').toString('hex').match(/.{1,2}/g)?.join(':') ?? ''
  return digest.slice(0, FINGERPRINT_LENGTH).toUpperCase()
}
