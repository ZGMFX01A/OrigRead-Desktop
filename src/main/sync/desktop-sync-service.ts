import { lanDeviceId, lanEndpointId } from './sync-lan-endpoint'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import { randomUUID } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import type { SecretStore } from '../security/secret-store'
import type {
  SyncDesktopRunResult,
  SyncDesktopStatus,
  SyncDiscoverySnapshot,
  SyncEndpointConfig,
  SyncEndpointInput,
  SyncPeerRegistration,
  SyncTrustedDeviceSummary,
  SyncNetworkDiagnostics
} from '../../shared/sync-control'
import type { SyncAuthProtocolObject, SyncDiscoveredPeer } from '../../shared/sync-protocol'
import { sha256Hex } from './sync-operation-canonicalizer'
import { authObjectId, authSigningDigest, authSigningMaterial } from './sync-auth-wire'
import { SyncHttpEndpointSession } from './sync-http-session'
import { DesktopMdnsDiscoveryProvider, DesktopMdnsAdvertisementProvider } from './sync-discovery'
import { SyncStateRepository, type SyncEndpointConfigRecord, type SyncTrustedDeviceRecord } from './sync-state-repository'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncEndpointUrl } from './sync-endpoint-url'
import { cloudAddress, provisionServer } from './sync-cloud-endpoint'
import { SyncSessionCoordinator } from './sync-session-coordinator'
import { SyncIdentityRepository } from './sync-identity-repository'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { DesktopGenesisSnapshotService, type DesktopGenesisCutoverResult } from './genesis-snapshot-service'
import { DesktopSyncLanListener } from './desktop-sync-lan-listener'
import { createDesktopPairing, type DesktopPairingCoordinator, type ActivePairingSession } from './sync-pairing-coordinator'
import { SyncLanPeerTlsClient } from './sync-lan-tls'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import { DesktopSyncRunHistory, type SyncRunHistoryRecord } from './sync-run-history'
import { SyncLanReconnectScheduler } from './sync-lan-reconnect'
import { readLanRequested, writeLanRequested } from './sync-lan-preferences'
import { SyncOutboundAttempt, upgradeLegacyLanEndpointUrl } from './sync-outbound-attempt'
import { SyncOutboundQueue, finishAll, type OutboundTarget } from './sync-outbound-queue'
import { EndpointProbeRemovedError, SyncApplicationLifetime, type EndpointProbe } from './sync-application-lifetime'

/** 本机凭据存储键由端点主键隔离。 */
const TOKEN_PREFIX = 'origread.sync.endpoint.token.'
/** 独立于 LAN 开关及网络连接检查本地维护机会，实际工作每日一次。 */
const MAINTENANCE_POLL_MS = 60_000
/** 自动发现与手动探测沿用各自的网络等待窗口。 */
const DISCOVERY_MS = 1_500
const MANUAL_PROBE_MS = 3_000
/** 引导端口后的相邻端口必须可以用于 TLS。 */
const MAX_BOOTSTRAP_PORT = 65_534
const DEFAULT_MANUAL_PORT = 8787

export class DesktopSyncService {
  private lanListenerInstance: DesktopSyncLanListener | null = null
  private advertisementInstance: DesktopMdnsAdvertisementProvider | null = null
  private readonly pairingCoordinatorInstance: DesktopPairingCoordinator
  private readonly authLedgerInstance: DesktopAuthLedgerService
  private activeLanPort: number | null = null
  private activeLanTlsPort: number | null = null
  private activeDiscoveryId: string | null = null
  private advertisementStatus: { ok: boolean; error: string | null } = { ok: false, error: null }
  private desiredLanEnabled = false
  private lanSuspendedReason: string | null = null
  private lanLifecycleTimer: ReturnType<typeof setInterval> | null = null
  private lanLifecycleBusy = false
  private lanLifecycleTask: Promise<unknown> = Promise.resolve()
  private lastLanInterfaceSignature: string | null = null
  private readonly lifetime = new SyncApplicationLifetime()
  private readonly outbound: SyncOutboundQueue
  private readonly history: DesktopSyncRunHistory
  private shutdown?: Promise<void>
  private businessDataChangedListener?: (localAccountId: number) => void
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null
  private readonly reconnect = new SyncLanReconnectScheduler({
    discover: async (signal) => { await this.discoverLan(DISCOVERY_MS, signal) },
    sync: async (signal) => {
      const binding = this.runtime.findBinding(this.localAccountId())
      if (!binding) return
      const failures: unknown[] = []
      for (const endpoint of this.state.listEndpoints(binding.syncSpaceId)) {
        signal.throwIfAborted()
        if (!endpoint.enabled || !lanDeviceId(endpoint.syncSpaceId, endpoint.endpointId)) continue
        try { await this.outbound.automatic(this.target(endpoint), signal) } catch (error) {
          // 一台离线设备不阻止其他在线设备收敛；仍向调度器暴露本轮失败以进入退避。
          failures.push(error)
        }
      }
      if (failures.length) throw new AggregateError(failures, 'LAN peer synchronization failed')
    },
    onError: (error) => console.error('LAN rediscovery/sync failed:', error)
  })

  constructor(
    private readonly runtime: SyncRuntimeRepository,
    private readonly state: SyncStateRepository,
    private readonly identity: SyncIdentityRepository,
    private readonly sessions: SyncSessionCoordinator,
    private readonly keys: DesktopSyncDeviceSigningKeyStore,
    private readonly secrets: SecretStore,
    private readonly localAccountId: () => number,
    private readonly genesis: DesktopGenesisSnapshotService,
    beforeRun: (syncSpaceId: string) => void = () => {},
    private readonly isAccountSyncEligible: (localAccountId: number) => boolean = () => true,
    private readonly inbound: { apply: SyncApplyCoordinator; signer: DesktopSyncOperationSigner },
    private readonly localBlobStore?: DesktopSyncLocalBlobStore,
    private readonly snapshotInstaller?: DesktopSnapshotInstallService
  ) {
    this.history = new DesktopSyncRunHistory(runtime.databaseHandle())
    const attempt = new SyncOutboundAttempt({
      runtime, state, sessions, history: this.history, beforeRun,
      account: () => this.requirePhaseAAccount(),
      token: id => secrets.get(TOKEN_PREFIX + id),
      sign: (device, material) => keys.signBase64(device, material),
      open: options => new SyncHttpEndpointSession(options),
      notify: account => this.businessDataChangedListener?.(account)
    })
    this.outbound = new SyncOutboundQueue(job => attempt.execute(job))
    this.desiredLanEnabled = readLanRequested(this.runtime.databaseHandle())
    this.authLedgerInstance = new DesktopAuthLedgerService(this.runtime, this.state, this.inbound.apply)
    this.maintenanceTimer = setInterval(() => this.pollMaintenance(), MAINTENANCE_POLL_MS)
    this.maintenanceTimer.unref?.()
    this.pairingCoordinatorInstance = createDesktopPairing({
      runtime, state, keys, authLedger: this.authLedgerInstance, signer: this.inbound.signer,
      accountId: this.localAccountId,
      // 服务关闭或切换网卡后禁止迟到的入站请求再创建会话。
      listenerPort: () => {
        this.lifetime.requireOpen(true)
        this.requirePhaseAAccount()
        if (!this.activeLanTlsPort) throw new Error('Local LAN listener port is not ready for pairing')
        return this.activeLanTlsPort
      },
      prepareJoinedSpaceIdentities: (syncSpaceId, localAccountId, now) => {
        const report = this.genesis.backfillIdentitiesForSpace(syncSpaceId, localAccountId, now)
        if (report.conflicts.length > 0) {
          throw new Error(`Space join identity backfill found ${report.conflicts.length} canonical identity conflict(s)`)
        }
      }
    })
  }

  status(): SyncDesktopStatus {
    const localAccountId = this.localAccountId()
    const binding = this.runtime.findBinding(localAccountId)
    const device = this.runtime.findDeviceIdentity()
    return {
      localAccountId,
      syncSpaceId: binding?.syncSpaceId ?? null,
      lifecycleState: binding?.lifecycleState ?? null,
      snapshotInstalling: binding ? this.snapshotInstaller?.snapshotJobs?.isInstalling(binding.syncSpaceId) ?? false : false,
      deviceId: device?.deviceId ?? null,
      coverage: binding ? this.state.getCoverage(binding.syncSpaceId) : null,
      endpoints: binding ? this.state.listEndpoints(binding.syncSpaceId).map(toEndpoint) : [],
      lastDiagnostics: binding ? this.state.listEndpoints(binding.syncSpaceId).flatMap((endpoint) => endpoint.lastError ? [endpoint.lastError] : []) : [],
      isLanRequested: this.desiredLanEnabled,
      isLanEnabled: this.activeLanPort !== null,
      lanPort: this.activeLanPort,
      lanSuspendedReason: this.lanSuspendedReason
    }
  }

  /** 共用时钟但独立执行，离线基线缺件时仍需云同步补回内容。 */
  private pollMaintenance(): void {
    let binding
    try {
      binding = this.runtime.findBinding(this.localAccountId())
    } catch (error) {
      // 读不到当前绑定时，两项任务都没有合法的目标空间。
      console.error('Sync maintenance binding lookup failed:', error)
      return
    }
    if (!binding) return
    try {
      this.sessions.maintainLocal(binding.syncSpaceId)
    } catch (error) {
      // 压缩失败保留原始异常和空间信息，不取消本轮独立的云端机会。
      console.error('Local Sync maintenance failed:', binding.syncSpaceId, error)
    }
    if (binding.lifecycleState !== 'ACTIVE') return
    try {
      this.refreshCloud(binding.syncSpaceId)
    } catch (error) {
      // 端点枚举或准入失败与已启动的异步网络任务分开诊断。
      console.error('Cloud synchronization scheduling failed:', binding.syncSpaceId, error)
    }
  }

  /** 复用维护时钟触发空闲云端点，不重复启动手动会话或盲重试需要用户处理的授权错误。 */
  private refreshCloud(space: string): void {
    for (const endpoint of this.state.listEndpoints(space)) {
      if (endpoint.kind !== 'SERVER' || !endpoint.enabled) continue
      if (endpoint.lastError && /Sync endpoint (401|403)|AUTH_REVOKED|SNAPSHOT_INCOMPATIBLE/.test(endpoint.lastError)) continue
      void this.outbound.automatic(this.target(endpoint)).catch(error => {
        // 后台调用没有交互式错误接收者，保留网络和持久化失败的完整原因。
        console.error('Cloud synchronization failed:', error)
      })
    }
  }

  activateGenesis(): Promise<DesktopGenesisCutoverResult> {
    return this.lifetime.use(false, () => this.genesis.runPagedAsync({ localAccountId: this.requirePhaseAAccount() }))
  }

  /** 用户只在空服务器上提交一次设置令牌。网络失败或账户切换都不能留下错误的绑定。 */
  async connectEndpoint(input: SyncEndpointInput): Promise<SyncEndpointConfig> {
    if (input.kind !== 'SERVER') {
      this.lifetime.requireOpen(true)
      return this.configureEndpoint(input)
    }
    const endpointId = input.endpointId?.trim()
    return this.lifetime.probe({ lan: false, endpointId }, probe => this.connect({ ...input, endpointId }, probe.signal))
  }

  /** 网络初始化与配置落库共享应用生命周期；退出期间不再新建绑定。 */
  private async connect(input: SyncEndpointInput, signal: AbortSignal): Promise<SyncEndpointConfig> {
    const account = this.requirePhaseAAccount()
    const space = this.runtime.findBinding(account)?.syncSpaceId
    if (!space || input.syncSpaceId !== space) throw new Error('请先在当前本地账户启用同步')
    const url = cloudAddress(input.url)
    if (input.setupToken) {
      const original = input.endpointId ? this.state.findEndpoint(input.endpointId) : null
      this.requireEndpointOwner(input, original)
      const root = this.provisioningRoot(space)
      // 初始化可跨越删除、编辑或切换账户；迟到的回执不能覆盖更新后的目标。
      await provisionServer({ url, root, token: input.setupToken, signal })
      signal.throwIfAborted()
      if (input.endpointId && this.state.findEndpoint(input.endpointId)?.url !== original?.url) {
        throw new Error('服务器地址已变更，请重新连接')
      }
    }
    if (account !== this.requirePhaseAAccount() || this.runtime.findBinding(account)?.syncSpaceId !== space) {
      throw new Error('同步空间已切换，请重新连接')
    }
    return this.configureEndpoint({ ...input, url })
  }

  /** 建库证明只能使用当前设备创建的空间根，不可用已配对成员代替。 */
  private provisioningRoot(space: string): SyncAuthProtocolObject {
    const root = this.runtime.listAuthObjects(space)[0]
    if (!root || root.authorDeviceId !== this.runtime.findDeviceIdentity()?.deviceId) {
      throw new Error('请在创建该同步空间的设备上初始化服务器')
    }
    return root
  }

  /** 初始化前及配置提交时核验归属，不能把现有端点移交其他空间或传输类型。 */
  private requireEndpointOwner(input: SyncEndpointInput, existing: SyncEndpointConfigRecord | null): void {
    if (existing && (existing.kind !== input.kind || existing.syncSpaceId !== input.syncSpaceId)) {
      throw new Error('端点不能更改所属空间或传输类型')
    }
  }

  /** 仅历史 LAN 地址按原端口规则升级，云端点保留用户指定的协议。 */
  private endpointAddress(input: SyncEndpointInput): SyncEndpointUrl {
    const parsed = new SyncEndpointUrl(input.url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Sync endpoint URL must use http or https')
    if ((input.kind === 'LAN' || input.kind === 'MANUAL') && parsed.protocol === 'http:') {
      upgradeLegacyLanEndpointUrl(parsed)
    }
    return parsed
  }

  /** 只在 LAN 设备键冲突时分配空间键；云端和手工配置的普通标识原样使用。 */
  private resolveEndpointId(input: SyncEndpointInput): string {
    const id = input.endpointId?.trim() || randomUUID()
    const device = input.kind === 'LAN' ? lanDeviceId(input.syncSpaceId, id) : null
    return device ? lanEndpointId(this.state, input.syncSpaceId, device) : id
  }

  /** 保留同一端点的本地网卡；换目标地址时不得沿用原有凭据和游标。 */
  configureEndpoint(input: SyncEndpointInput): SyncEndpointConfig {
    this.requirePhaseAAccount()
    const now = Date.now()
    const endpointId = this.resolveEndpointId(input)
    const existing = this.state.findEndpoint(endpointId)
    this.requireEndpointOwner(input, existing)
    const parsed = this.endpointAddress(input)
    const normalizedUrl = parsed.toString()
    if (
      existing &&
      existing.url !== normalizedUrl
    ) {
      this.state.deleteCursor(endpointId)
      this.secrets.delete(`${TOKEN_PREFIX}${endpointId}`)
    }
    const record: SyncEndpointConfigRecord = {
      endpointId, syncSpaceId: input.syncSpaceId, kind: input.kind, url: normalizedUrl,
      // 手动探测选出的网卡用于正式 TLS 连接；普通编辑省略该字段时保留原绑定。
      localBindAddress: input.localBindAddress === undefined ? existing?.localBindAddress : input.localBindAddress,
      displayName: input.displayName.trim().slice(0, 200) || parsed.host, enabled: input.enabled ?? true,
      createdAt: existing?.createdAt ?? now, updatedAt: now, lastError: null
    }
    this.state.upsertEndpoint(record)
    if (input.accessToken !== undefined) this.secrets.put(`${TOKEN_PREFIX}${endpointId}`, input.accessToken)
    return toEndpoint(record)
  }

  /** 删除先撤销执行权，等已发起的协议不再写游标后再移除端点及凭据。 */
  async removeEndpoint(endpointId: string): Promise<void> {
    return this.lifetime.use(false, async () => {
      const endpoint = this.state.findEndpoint(endpointId)
      if (endpoint) this.state.upsertEndpoint({ ...endpoint, enabled: false, updatedAt: Date.now() })
      this.lifetime.invalidateProbes(endpointId)
      await this.outbound.cancel(endpointId)
      // 排空在途会话期间新开始的探测也早于本次删除提交。
      this.lifetime.invalidateProbes(endpointId)
      this.state.deleteCursor(endpointId)
      this.state.deleteEndpoint(endpointId)
      this.secrets.delete(TOKEN_PREFIX + endpointId)
    })
  }

  registerPeer(value: SyncPeerRegistration): { fingerprint: string } {
    this.requirePhaseAAccount()
    const normalized = value.publicKeySpkiBase64.trim()
    if (!normalized) throw new Error('Peer public key is required for pairing')
    this.state.registerPeer({
      syncSpaceId: value.syncSpaceId, deviceId: value.deviceId.trim(), publicKeySpkiBase64: normalized,
      status: 'ACTIVE', authEpoch: value.authEpoch ?? 0, updatedAt: Date.now()
    })
    return { fingerprint: fingerprint(normalized) }
  }

  /** 手动同步由端点队列负责实际准入，不能与后台机会共用已固定的目标。 */
  async run(endpointId: string, signal?: AbortSignal, beforeStart?: () => void): Promise<SyncDesktopRunResult> {
    this.lifetime.requireOpen()
    signal?.throwIfAborted()
    const endpoint = this.state.findEndpoint(endpointId)
    if (!endpoint?.enabled) throw new Error(`Sync endpoint ${endpointId} is not enabled`)
    return this.outbound.manual(this.target(endpoint), signal, beforeStart)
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

  listRunHistory(limit = 100): SyncRunHistoryRecord[] {
    const binding = this.runtime.findBinding(this.localAccountId())
    if (!binding) return []
    return this.history.list(binding.syncSpaceId, limit)
  }

  /** 发现与生命周期共同取消，避免停用后写入过期地址。 */
  async discoverLan(timeoutMs = DISCOVERY_MS, signal?: AbortSignal): Promise<SyncDiscoverySnapshot> {
    return this.lifetime.probe({ lan: true, signal }, probe => this.scanLan(timeoutMs, probe))
  }

  /** 发现跨越 mDNS 和 TLS 请求，旧代次结果不得写入端点配置。 */
  private async scanLan(timeoutMs: number, probe: EndpointProbe): Promise<SyncDiscoverySnapshot> {
    const { signal } = probe
    const discovered = await new DesktopMdnsDiscoveryProvider().discover(timeoutMs)
    signal.throwIfAborted()
    const peers = discovered.peers.filter(peer => peer.deviceId !== this.activeDiscoveryId)
    const binding = this.runtime.findBinding(this.localAccountId())
    if (!binding) return { ...discovered, peers }
    let diagnostic = discovered.diagnostic
    // 逐个挑战长期公钥，匿名广播只提供候选地址，不能直接更新已信任设备。
    for (const peer of peers) {
      signal.throwIfAborted()
      try {
        await this.refreshPeer(peer, binding.syncSpaceId, probe)
      } catch (error) {
        // 取消停止整轮；已删除的目标不再参与发现，普通故障保留首条诊断。
        signal.throwIfAborted()
        if (error instanceof EndpointProbeRemovedError) continue
        const message = error instanceof Error ? error.message : String(error)
        diagnostic ??= { code: 'TLS_PEER_UNAVAILABLE', message, retryable: true, at: Date.now() }
      }
    }
    return { peers, diagnostic }
  }

  /** 握手后用最新信任状态核验身份，避免等待网络期间撤销的设备更新地址。 */
  private async refreshPeer(peer: SyncDiscoveredPeer, space: string, probe: EndpointProbe): Promise<void> {
    if (peer.protocol !== 'https') throw new Error('Discovered peer does not advertise the required TLS transport; update the peer app before pairing')
    if (peer.port < 1 || peer.port > MAX_BOOTSTRAP_PORT) throw new Error('Discovered LAN bootstrap port cannot be paired with a TLS port')
    const url = formatSyncUrl(peer.host, peer.port + 1)
    const matched = await this.probePeer({ url, localBindAddress: peer.localBindAddress, manual: false }, space, probe)
    probe.signal.throwIfAborted()
    if (!matched) return
    probe.requireCurrent(lanEndpointId(this.state, space, matched.deviceId))
    // 地址选择与落库同一写事务，不能覆盖并行建立的其他空间端点。
    this.runtime.writeTransaction(() => this.updatePeerAddress(matched, peer, url))
  }

  /** 仅在地址或绑定实际变化时写入，保留用户禁用设置。 */
  private updatePeerAddress(matched: SyncTrustedDeviceRecord, peer: SyncDiscoveredPeer, url: string): void {
    const space = matched.syncSpaceId
    const endpointId = lanEndpointId(this.state, space, matched.deviceId)
    const existing = this.state.findEndpoint(endpointId)
    const localBindAddress = peer.localBindAddress ?? null
    if (existing?.url === url && existing.localBindAddress === localBindAddress && existing.syncSpaceId === space) return
    this.state.upsertEndpoint({
      endpointId, syncSpaceId: space, kind: 'LAN', url, displayName: peer.displayName,
      enabled: existing?.enabled ?? true, localBindAddress, lastError: null,
      createdAt: existing?.createdAt ?? Date.now(), updatedAt: Date.now()
    })
  }

  /** 手动连接和自动发现都须通过 TLS 挑战与健康探测，未知设备只允许走后续配对。 */
  private async probePeer(input: { url: string; localBindAddress?: string; manual: boolean }, space: string,
    probe: EndpointProbe): Promise<SyncTrustedDeviceRecord | null> {
    const { signal } = probe
    const timeout = input.manual ? MANUAL_PROBE_MS : DISCOVERY_MS
    const tls = await SyncLanPeerTlsClient.connect(input.url, undefined, undefined, timeout, input.localBindAddress)
    try {
      signal.throwIfAborted()
      // 设备真实身份首次可见，避免删除后再向旧目标发送健康请求。
      probe.requireCurrent(lanEndpointId(this.state, space, tls.identity.deviceId))
      const health = await tls.fetch(input.url + '/healthz', { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) })
      await health.body?.cancel()
      signal.throwIfAborted()
      if (!health.ok) throw new Error(`TLS health check failed: HTTP ${health.status}`)
      probe.requireCurrent(lanEndpointId(this.state, space, tls.identity.deviceId))
      const peer = this.state.findTrustedDevice(space, tls.identity.deviceId)
      if (!peer) return null
      if (peer.trustState !== 'TRUSTED') {
        if (input.manual) return null
        throw new Error('LAN peer trust is revoked; pair again before syncing')
      }
      if (peer.staticPublicKey !== tls.identity.publicKeySpkiBase64) {
        throw new Error('LAN peer identity key changed; pair this device again before syncing')
      }
      return peer
    } finally {
      tls.close()
    }
  }

  publicKeyFingerprint(deviceId?: string): string | null {
    const device = this.runtime.findDeviceIdentity()
    const id = deviceId ?? device?.deviceId
    if (!id) return null
    return fingerprint(this.keys.publicKeySpkiBase64(id))
  }

  async setLanSyncEnabled(enabled: boolean): Promise<{ enabled: boolean; port: number | null }> {
    return this.serializeLanLifecycle(() => this.updateLanSyncEnabled(enabled))
  }

  /** 用户开关与启动恢复按到达顺序执行，避免旧监听在关闭操作后才发布。 */
  private async updateLanSyncEnabled(enabled: boolean): Promise<{ enabled: boolean; port: number | null }> {
    writeLanRequested(this.runtime.databaseHandle(), enabled)
    this.desiredLanEnabled = enabled
    if (!enabled) {
      this.stopLanLifecycleMonitor()
      this.lanSuspendedReason = null
      await this.stopLanRuntime(true)
      return { enabled: false, port: null }
    }
    const result = await this.startLanRuntime()
    this.startLanLifecycleMonitor()
    return result
  }

  async suspendLanForSystem(reason = 'SYSTEM_SUSPEND'): Promise<void> {
    return this.serializeLanLifecycle(async () => {
      if (!this.desiredLanEnabled) return
      this.lanSuspendedReason = reason
      await this.stopLanRuntime()
    })
  }

  /** 显式关闭才请求暂停本地快照；不对其他空间重复广播取消。 */
  private async pauseLanSnapshots(): Promise<void> {
    const binding = this.runtime.findBinding(this.localAccountId())
    if (!binding) return
    this.genesis.snapshotOwners?.requestCancel(binding.syncSpaceId)
    this.snapshotInstaller?.snapshotJobs?.cancelForSpace(binding.syncSpaceId)
  }

  async resumeLanAfterSystem(): Promise<void> {
    return this.serializeLanLifecycle(async () => {
      if (!this.desiredLanEnabled) return
      this.lanSuspendedReason = null
      await this.startLanRuntime()
      this.startLanLifecycleMonitor()
    })
  }

  /** 队列只负责排序；上一项失败后仍可关闭，原任务的拒绝继续交给调用者处理。 */
  private serializeLanLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    this.lifetime.requireOpen()
    const result = this.lanLifecycleTask.then(operation, operation)
    this.lanLifecycleTask = result
    return result
  }

  private async startLanRuntime(): Promise<{ enabled: boolean; port: number | null }> {
    if (!this.desiredLanEnabled || this.lanListenerInstance) {
      return { enabled: this.activeLanPort !== null, port: this.activeLanPort }
    }
    const localAccountId = this.requirePhaseAAccount()
    const binding = this.runtime.findBinding(localAccountId)
    const device = this.runtime.findDeviceIdentity()
    if (!binding || !device) throw new Error('Sync Space or device identity is not initialized')

    const selection = desktopLanInterfaceSelection()
    if (!selection.hasUsableLanAddress) {
      this.lanSuspendedReason = 'NO_LAN_INTERFACE'
      return { enabled: false, port: null }
    }

    const listener = new DesktopSyncLanListener(
      this.runtime,
      this.state,
      this.keys,
      { ledger: this.authLedgerInstance, signer: this.inbound.signer },
      this.inbound.apply,
      this.pairingCoordinatorInstance,
      this.localBlobStore,
      { port: 0, host: '::', onBusinessDataChanged: (space) => {
        const binding = this.runtime.findBindingBySpace(space)
        if (binding) this.businessDataChangedListener?.(binding.localAccountId)
      } },
      this.genesis,
      this.snapshotInstaller,
      this.localAccountId
    )
    const { port } = await listener.listen()
    this.lanListenerInstance = listener
    this.activeLanPort = port
    this.activeLanTlsPort = listener.tlsPort

    const discoveryId = `desk-${randomUUID().replace(/-/g, '').slice(0, 12)}`
    this.activeDiscoveryId = discoveryId
    const advertisement = new DesktopMdnsAdvertisementProvider({
      port,
      deviceId: discoveryId,
      discoveryId,
      displayName: 'OrigRead Desktop',
      hostAddress: selection.ipv4,
      hostIpv6Address: selection.ipv6,
      protocol: 'https'
    })
    try {
      await advertisement.start()
      this.advertisementStatus = { ok: true, error: null }
    } catch (error) {
      this.advertisementStatus = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    this.advertisementInstance = advertisement
    this.lastLanInterfaceSignature = selection.signature
    this.lanSuspendedReason = null
    this.reconnect.start()
    return { enabled: true, port }
  }

  /** 先发送受理作业的暂停请求，再取消普通出站传输；所有资源都必须等到释放。 */
  private async stopLanRuntime(explicit = false): Promise<void> {
    const remotePause = explicit ? this.outbound.pauseLan() : undefined
    const localPause = explicit ? this.pauseLanSnapshots() : undefined
    this.reconnect.stop()
    try {
      await finishAll([remotePause, localPause, this.lifetime.stopLan(), this.pairingCoordinatorInstance.stop(),
        this.outbound.stopLan(),
        this.stopAdvertisement(), this.stopListener()], 'LAN shutdown failed')
    } finally {
      this.lifetime.resetLan()
    }
  }

  /** 停广播失败时保留实例，避免误报已停止。 */
  private async stopAdvertisement(): Promise<void> {
    await this.advertisementInstance?.close()
    this.advertisementInstance = null
    this.advertisementStatus = { ok: false, error: null }
  }

  /** 监听端口确认关闭后才清理展示状态。 */
  private async stopListener(): Promise<void> {
    await this.lanListenerInstance?.close()
    this.lanListenerInstance = null
    this.activeLanPort = null
    this.activeLanTlsPort = null
    this.activeDiscoveryId = null
  }

  private startLanLifecycleMonitor(): void {
    if (this.lanLifecycleTimer) return
    this.lanLifecycleTimer = setInterval(() => {
      void this.reconcileLanInterfaces().catch((error) => {
        // 网卡重建失败保留用户意图，并完整暴露原因以便下一轮排查。
        console.error('LAN interface reconciliation failed:', error)
      })
    }, 3_000)
    this.lanLifecycleTimer.unref?.()
  }

  private stopLanLifecycleMonitor(): void {
    if (!this.lanLifecycleTimer) return
    clearInterval(this.lanLifecycleTimer)
    this.lanLifecycleTimer = null
  }

  private async reconcileLanInterfaces(): Promise<void> {
    if (!this.desiredLanEnabled || this.lanLifecycleBusy || this.lanSuspendedReason === 'SYSTEM_SUSPEND') return
    this.lanLifecycleBusy = true
    try {
      await this.serializeLanLifecycle(() => this.refreshLanInterfaces())
    } finally {
      this.lanLifecycleBusy = false
    }
  }

  /** 进入队列后再检查最新开关和系统状态，过期的网卡检查不重新打开监听。 */
  private async refreshLanInterfaces(): Promise<void> {
    if (!this.desiredLanEnabled || this.lanSuspendedReason === 'SYSTEM_SUSPEND') return
    const selection = desktopLanInterfaceSelection()
    if (!selection.hasUsableLanAddress) {
      this.lanSuspendedReason = 'NO_LAN_INTERFACE'
      await this.stopLanRuntime()
      return
    }
    if (!this.lanListenerInstance || this.lastLanInterfaceSignature !== selection.signature) {
      await this.stopLanRuntime()
      this.lanSuspendedReason = null
      await this.startLanRuntime()
    }
  }

  getPairingCoordinator(): DesktopPairingCoordinator {
    return this.pairingCoordinatorInstance
  }

  async initiatePairing(targetHost: string, targetPort: number, localBindAddress?: string): Promise<ActivePairingSession> {
    this.requirePhaseAAccount()
    return this.lifetime.use(true, () => this.pairingCoordinatorInstance.initiatePairing(
      targetHost, targetPort, { localBindAddress }
    ))
  }

  async confirmPairingSession(sessionId: string): Promise<ActivePairingSession> {
    this.requirePhaseAAccount()
    return this.lifetime.use(true, () => this.pairingCoordinatorInstance.confirmSession(sessionId))
  }

  async cancelPairingSession(sessionId: string): Promise<void> {
    return this.lifetime.use(true, () => this.pairingCoordinatorInstance.cancelSession(sessionId))
  }

  listTrustedDevices(): SyncTrustedDeviceSummary[] {
    const localAccountId = this.localAccountId()
    const binding = this.runtime.findBinding(localAccountId)
    if (!binding) return []
    const devices = this.state.listTrustedDevices(binding.syncSpaceId)
    const history = this.runtime.listAuthObjects(binding.syncSpaceId)
    const ownerId = history.at(-1)?.ownerDeviceId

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
      isOwner: dev.deviceId === ownerId
    }))
  }

  /** 授权撤销先持久化，随后终止目标设备所有在途及待执行任务。 */
  async revokeTrustedDevice(deviceId: string): Promise<void> {
    const localAccountId = this.requirePhaseAAccount()
    const binding = this.runtime.findBinding(localAccountId)
    const localDevice = this.runtime.findDeviceIdentity()
    if (!binding || !localDevice) throw new Error('Sync Space or device identity is not initialized')

    const head = this.runtime.listAuthObjects(binding.syncSpaceId).at(-1)
    if (!head || head.ownerDeviceId !== localDevice.deviceId) {
      throw new Error('Only the current OWNER device may revoke member authorization')
    }

    const revokeObject = this.signRevocation({ space: binding.syncSpaceId, owner: localDevice.deviceId, head }, deviceId)
    this.authLedgerInstance.append(binding.syncSpaceId, [revokeObject])

    // 授权已持久化即中止传输，不因本地展示状态写入失败而继续发送。
    const endpointId = lanEndpointId(this.state, binding.syncSpaceId, deviceId)
    await finishAll([this.outbound.cancel(endpointId), this.disableRevokedPeer(revokeObject, deviceId, endpointId)],
      'Revoked peer cleanup failed')
  }

  /** 撤销对象已落账，更新本地信任投影和对应端点，不误停其他设备。 */
  private async disableRevokedPeer(revoke: SyncAuthProtocolObject, deviceId: string, endpointId: string): Promise<void> {
    const { syncSpaceId, authEpoch } = revoke
    this.state.updateTrustedDeviceState(syncSpaceId, deviceId, 'REVOKED', authEpoch, Date.now())
    this.state.registerPeer({
      syncSpaceId, deviceId, authEpoch, status: 'REVOKED', updatedAt: Date.now(),
      publicKeySpkiBase64: this.state.findPeer(syncSpaceId, deviceId)?.publicKeySpkiBase64 ?? ''
    })
    const endpoint = this.state.findEndpoint(endpointId)
    if (endpoint) this.state.upsertEndpoint({ ...endpoint, enabled: false, updatedAt: Date.now() })
  }

  /** 固定撤销时刻的授权头与保留前缀，签名材料遵循 R10 MEMBER_REVOKE。 */
  private signRevocation(input: { space: string; owner: string; head: SyncAuthProtocolObject }, deviceId: string): SyncAuthProtocolObject {
    const { space, owner, head } = input
    const payloadJson = '{}'
    const payloadHash = sha256Hex(payloadJson)
    const nextSequence = (head.authSequence ?? 0) + 1
    const objectId = authObjectId(space, head.authEpoch, 'MEMBER_REVOKE', owner, payloadHash, nextSequence)

    const unsignedRevoke: SyncAuthProtocolObject = {
      protocolVersion: 1,
      authObjectId: objectId,
      syncSpaceId: space,
      authEpoch: head.authEpoch,
      authSequence: nextSequence,
      objectType: 'MEMBER_REVOKE',
      authorDeviceId: owner,
      ownerDeviceId: head.ownerDeviceId,
      targetDeviceId: deviceId,
      previousEpochFinalAcceptedPrefixByActorLane: {},
      revokeCutoffByActorLane: this.state.getCoverage(space).retained,
      payloadJson,
      payloadHash,
      signingDigest: '',
      authorSignature: ''
    }

    const signingDigest = authSigningDigest(unsignedRevoke)
    const authorSignature = this.keys.signBase64(owner, authSigningMaterial(unsignedRevoke))
    return {
      ...unsignedRevoke,
      signingDigest,
      authorSignature
    }
  }

  /**
   * 手动连接指定的局域网对端地址
   * 1. 规范化 IPv4/IPv6 与端口 (B24)
   * 2. 探针 /healthz 获取设备身份并检测连通性 (B22)
   * 3. 若为新设备，自动触发配对与 SAS 握手 (B22)
   * 4. 若为已受信任设备，更新 endpoint 并执行增量同步
   */
  async connectManual(urlOrHost: string): Promise<SyncDesktopRunResult> {
    return this.lifetime.probe({ lan: true }, probe => this.probeManual(urlOrHost, probe))
  }

  /** 手动探测属于当前 LAN 代次，停用期间不能再发起配对或启动同步。 */
  private async probeManual(urlOrHost: string, probe: EndpointProbe): Promise<SyncDesktopRunResult> {
    const { signal } = probe
    this.requirePhaseAAccount()
    const { parsed, targetPort } = parseManualHost(urlOrHost)
    const origin = this.pairingCoordinatorInstance.captureOrigin()
    const { binding } = origin
    const targetHost = parsed.socketHostname
    const secureBaseUrl = formatSyncUrl(targetHost, targetPort + 1)
    const localBindAddress = inferManualLanBindAddress(targetHost)
    let peer: SyncTrustedDeviceRecord | null
    try {
      peer = await this.probePeer({ url: secureBaseUrl, localBindAddress, manual: true }, binding.syncSpaceId, probe)
    } catch (error) {
      // 用户取消、删除与真实探测失败分开报告，保留底层网络原因。
      signal.throwIfAborted()
      if (error instanceof EndpointProbeRemovedError) throw error
      throw new Error(`PEER_UNREACHABLE: Cannot connect to manual endpoint (${parsed.host}). Note: Manual connection cannot bypass AP isolation, firewall blocks, or VPN routing conflicts. Detail: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    signal.throwIfAborted()
    this.pairingCoordinatorInstance.requireOrigin(origin)
    if (!peer) {
      // 未信任设备：触发 SAS 配对握手流程并通知用户
      const session = await this.pairingCoordinatorInstance.initiatePairing(
        targetHost,
        targetPort,
        { localBindAddress, origin }
      )
      throw new Error(`PAIRING_REQUIRED: 目标设备 (${parsed.host}) 尚未配对。已自动向目标发起配对握手（会话ID: ${session.sessionId}，SAS验证码: ${session.sasCode}）。请在两端设备核对并确认 SAS 码后即可建立双向信任并同步。`)
    }

    const endpointId = lanEndpointId(this.state, binding.syncSpaceId, peer.deviceId)
    probe.requireCurrent(endpointId)
    // 取得写权后复核原绑定，防止另一连接已经暂停或重建该空间。
    const endpointConfig = this.runtime.writeTransaction(() => {
      this.pairingCoordinatorInstance.requireOrigin(origin)
      return this.configureEndpoint({
        endpointId,
        syncSpaceId: binding.syncSpaceId,
        kind: 'LAN',
        url: secureBaseUrl,
        displayName: `Manual (${parsed.host})`,
        enabled: true,
        // 手动探测未绑定网卡表示由系统选路，与编辑时省略网卡字段不同。
        localBindAddress: localBindAddress ?? null
      })
    })
    const current = AbortSignal.any([signal, origin.signal])
    return this.run(endpointConfig.endpointId, current, () => this.pairingCoordinatorInstance.requireOrigin(origin))
  }

  async diagnostics(): Promise<SyncNetworkDiagnostics> {
    const rawInterfaces = networkInterfaces()
    const list: SyncNetworkDiagnostics['interfaces'] = []
    const selection = desktopLanInterfaceSelection()
    const warnings: string[] = []

    for (const [name, addrs] of Object.entries(rawInterfaces)) {
      if (!addrs) continue
      for (const addr of addrs) {
        list.push({
          name,
          address: addr.address,
          family: String(addr.family),
          internal: addr.internal
        })
      }
    }

    if (!selection.hasUsableLanAddress) {
      warnings.push('No usable physical LAN interface detected; VPN/TUN/virtual adapters are not treated as LAN reachability')
    }
    if (this.advertisementStatus.error) {
      warnings.push(`mDNS advertisement error: ${this.advertisementStatus.error}`)
    }
    if (process.platform === 'win32') {
      warnings.push('Windows Defender Firewall may block incoming mDNS (UDP 5353) or HTTP sync ports if network is Public')
    }

    return {
      interfaces: list,
      hasUsableLanAddress: selection.hasUsableLanAddress,
      multicastBindOk: this.advertisementStatus.ok,
      firewallSuspected:
        process.platform === 'win32' &&
        selection.hasUsableLanAddress &&
        !this.advertisementStatus.ok,
      warnings
    }
  }

  /** Electron 在该屏障后才可关闭数据库；多次退出请求等待同一批资源。 */
  close(): Promise<void> {
    this.shutdown ??= this.shutdownAll()
    return this.shutdown
  }

  /** 先禁止新工作，再串接最后一次 LAN 停止，不能让旧启动任务在退出后恢复调度。 */
  private async shutdownAll(): Promise<void> {
    const pending = this.lifetime.close()
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer)
    this.maintenanceTimer = null
    this.stopLanLifecycleMonitor()
    this.reconnect.stop()
    const stop = async (): Promise<void> => {
      this.desiredLanEnabled = false
      this.stopLanLifecycleMonitor()
      await this.stopLanRuntime()
    }
    await finishAll([pending, this.outbound.close(), this.lanLifecycleTask.then(stop, stop)], 'Sync shutdown failed')
  }

  private requirePhaseAAccount(): number {
    this.lifetime.requireOpen()
    const localAccountId = this.localAccountId()
    if (!this.isAccountSyncEligible(localAccountId)) {
      throw new Error('R10 Phase A only supports Local Account')
    }
    return localAccountId
  }
}

/** 补齐手动地址，裸 IPv6 按不带端口解析，已带方括号的地址保留显式端口。 */
function parseManualHost(input: string): { parsed: SyncEndpointUrl; targetPort: number } {
  const parsed = new SyncEndpointUrl(normalizeManualUrl(input.trim()))
  if (parsed.protocol === 'http:') parsed.protocol = 'https:'
  if (parsed.protocol !== 'https:') throw new Error('Manual LAN peer must use HTTPS')
  const targetPort = parsed.port ? Number(parsed.port) : DEFAULT_MANUAL_PORT
  if (!Number.isSafeInteger(targetPort) || targetPort < 1 || targetPort > MAX_BOOTSTRAP_PORT) {
    throw new Error('LAN bootstrap port must be between 1 and 65534')
  }
  return { parsed, targetPort }
}

/** 仅没有协议的手填地址需补默认端口和 IPv6 zone 转义。 */
function normalizeManualUrl(host: string): string {
  let url = host
  if (!host.startsWith('http://') && !host.startsWith('https://')) {
    const bareV6 = !host.startsWith('[') && host.split(':').length > 2
    const address = bareV6 ? '[' + host.replaceAll('%', '%25') + ']' : host
    const hasPort = address.slice(address.indexOf(']') + 1).includes(':')
    url = 'https://' + address + (hasPort ? '' : ':' + DEFAULT_MANUAL_PORT)
  }
  return url
}

function desktopLanInterfaceSelection(): {
  hasUsableLanAddress: boolean
  ipv4?: string
  ipv6?: string
  signature: string
} {
  const candidates: Array<{ name: string; address: string; family: string; scopeid?: number; penalty: number }> = []
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.internal) continue
      const family = String(addr.family)
      const isV4 = family === 'IPv4' || family === '4'
      const isV6 = family === 'IPv6' || family === '6'
      if (!isV4 && !isV6) continue
      const virtual = /^(tun|tap|vpn|wg|utun|tailscale|zerotier|vethernet|docker|br-|vmnet|virbr)/i.test(name)
      candidates.push({
        name,
        address: addr.address,
        family: isV4 ? 'IPv4' : 'IPv6',
        scopeid: isV6 ? (addr as typeof addr & { scopeid?: number }).scopeid : undefined,
        penalty: virtual ? 10 : 0
      })
    }
  }
  candidates.sort((a, b) =>
    a.penalty - b.penalty ||
    (a.family === 'IPv4' ? 0 : 1) - (b.family === 'IPv4' ? 0 : 1) ||
    a.name.localeCompare(b.name) ||
    a.address.localeCompare(b.address)
  )
  const usableCandidates = candidates.filter((entry) => entry.penalty === 0)
  const ipv4 = usableCandidates.find((entry) => entry.family === 'IPv4')
  const ipv6 = usableCandidates.find((entry) => entry.family === 'IPv6')
  const scopedIpv6 = ipv6 && ipv6.address.toLowerCase().startsWith('fe80:') && !ipv6.address.includes('%') && ipv6.scopeid
    ? `${ipv6.address}%${ipv6.scopeid}`
    : ipv6?.address
  return {
    hasUsableLanAddress: usableCandidates.length > 0,
    ipv4: ipv4?.address,
    ipv6: scopedIpv6,
    signature: usableCandidates
      .map((entry) => `${entry.name}|${entry.family}|${entry.address}|${entry.scopeid ?? ''}`)
      .sort()
      .join(';')
  }
}

function inferManualLanBindAddress(remoteHost: string): string | undefined {
  const normalizedHost = remoteHost.replace(/%25/gi, '%')
  const remoteV4 = ipv4ToInt(normalizedHost)
  const interfaces = networkInterfaces()
  if (remoteV4 != null) {
    for (const [name, addrs] of Object.entries(interfaces)) {
      if (/^(tun|tap|vpn|wg|utun|tailscale|zerotier|vethernet|docker|br-|vmnet|virbr)/i.test(name)) continue
      for (const addr of addrs ?? []) {
        const family = String(addr.family)
        if (addr.internal || (family !== 'IPv4' && family !== '4')) continue
        const local = ipv4ToInt(addr.address)
        const mask = ipv4ToInt(addr.netmask)
        if (local != null && mask != null && (local & mask) === (remoteV4 & mask)) {
          return addr.address
        }
      }
    }
    return undefined
  }

  const zoneIndex = normalizedHost.lastIndexOf('%')
  if (zoneIndex <= 0 || !normalizedHost.slice(0, zoneIndex).toLowerCase().startsWith('fe80:')) {
    return undefined
  }
  const zone = normalizedHost.slice(zoneIndex + 1)
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (/^(tun|tap|vpn|wg|utun|tailscale|zerotier|vethernet|docker|br-|vmnet|virbr)/i.test(name)) continue
    for (const addr of addrs ?? []) {
      const family = String(addr.family)
      if (addr.internal || (family !== 'IPv6' && family !== '6')) continue
      const scopeid = Number((addr as typeof addr & { scopeid?: number }).scopeid ?? 0)
      if (name !== zone && String(scopeid) !== zone) continue
      if (!addr.address.toLowerCase().startsWith('fe80:')) continue
      return addr.address.includes('%') || scopeid <= 0 ? addr.address : `${addr.address}%${scopeid}`
    }
  }
  return undefined
}

function ipv4ToInt(value: string): number | null {
  const parts = value.split('.')
  if (parts.length !== 4) return null
  let result = 0
  for (const part of parts) {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    result = ((result << 8) | n) >>> 0
  }
  return result
}

function toEndpoint(value: SyncEndpointConfigRecord): SyncEndpointConfig {
  return {
    endpointId: value.endpointId, syncSpaceId: value.syncSpaceId, kind: value.kind, url: value.url,
    displayName: value.displayName, enabled: value.enabled,
    localBindAddress: value.localBindAddress ?? null,
    lastError: value.lastError
  }
}

function fingerprint(publicKeySpkiBase64: string): string {
  const digest = Buffer.from(publicKeySpkiBase64, 'base64').toString('hex').match(/.{1,2}/g)?.join(':') ?? ''
  return digest.slice(0, 47).toUpperCase()
}

/**
 * 格式化局域网同步服务基础 URL，规范处理 IPv6 方括号与端口 (B24)
 * @param host 主机名、IPv4 或 IPv6 地址
 * @param port 目标服务端口
 */
export function formatSyncUrl(host: string, port: number): string {
  const trimmed = host.trim()
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `https://[${trimmed}]:${port}`
  }
  return `https://${trimmed}:${port}`
}
