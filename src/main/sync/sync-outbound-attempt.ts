import type { SyncHttpEndpointOptions, SyncHttpEndpointSession } from './sync-http-session'
import { cloudAddress } from './sync-cloud-endpoint'
import { SyncEndpointUrl } from './sync-endpoint-url'
import type { OutboundAttempt, OutboundTarget } from './sync-outbound-queue'
import type { DesktopSyncRunHistory, SyncSessionProgress } from './sync-run-history'
import { computeActiveGrant, type SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncSessionCoordinator, SyncSessionRunResult } from './sync-session-coordinator'
import type { SyncEndpointConfigRecord, SyncStateRepository } from './sync-state-repository'

/** 运行历史与端点诊断共享原有消息长度。 */
const MAX_ERROR_LENGTH = 1_000
/** LAN 端点以配对设备 ID 索引，不能用普通地址替代身份。 */
const LAN_PREFIX = 'lan:'
/** 旧 LAN 配置的 HTTP 引导端口与相邻 TLS 业务端口约束。 */
const DEFAULT_BOOTSTRAP_PORT = 80
const MAX_BOOTSTRAP_PORT = 65_534

interface AttemptDependencies {
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  sessions: SyncSessionCoordinator
  history: DesktopSyncRunHistory
  beforeRun: (space: string) => void
  account: () => number
  token: (id: string) => string | undefined
  sign: (device: string, material: string) => string
  open: (options: SyncHttpEndpointOptions) => SyncHttpEndpointSession
  notify: (account: number) => void
}

/** 仅实际获准的执行拥有一次运行历史、一个传输和业务投影通知。 */
export class SyncOutboundAttempt {
  constructor(private readonly deps: AttemptDependencies) {}

  /** 排队后重新确认身份及配置；传输关闭完成之前不写成功终态。 */
  async execute(attempt: OutboundAttempt): Promise<SyncSessionRunResult & { endpointId: string }> {
    const { target, signal } = attempt
    const { endpointId, syncSpaceId, localAccountId } = target
    const { runtime, history } = this.deps
    const endpoint = this.currentEndpoint(target)
    const device = runtime.findDeviceIdentity()
    if (!device) throw new Error('Activate a Sync Space before starting anti-entropy')
    const remoteDeviceId = endpointId.startsWith(LAN_PREFIX) ? endpointId.slice(LAN_PREFIX.length) : null
    let record = history.start({ syncSpaceId, endpointId, transport: endpoint.kind, remoteDeviceId })
    const progress = (value: SyncSessionProgress): void => {
      signal.throwIfAborted()
      record = history.progress(record, value)
    }
    try {
      const result = await withRelease(async () => {
        this.deps.beforeRun(syncSpaceId)
        const session = this.connect(endpoint, device.deviceId, signal)
        attempt.onPause(() => session.requestSnapshotPause())
        return withRelease(() => this.exchange(target, session, progress), () => session.close())
      }, () => this.deps.notify(localAccountId))
      progress(finalProgress(result))
      this.setDiagnostic(endpoint, null)
      history.succeed(record, finalStage(result))
      return { endpointId, ...result }
    } catch (error) {
      // 失败写入与诊断独立执行，任何清理错误均不能替换原始失败。
      const errors = [error]
      try { history.fail(record, error) } catch (writeError) {
        // 历史不可写仍尝试报告端点错误。
        errors.push(writeError)
      }
      try {
        if (!signal.aborted) this.setDiagnostic(endpoint, errorMessage(error))
      } catch (writeError) {
        // 端点诊断不可写时向调用方保留两个原因。
        errors.push(writeError)
      }
      if (errors.length > 1) throw new AggregateError(errors, errorMessage(error))
      throw error
    }
  }

  /** 续跑和排队手动任务都不得借用切换后的账户或空间。 */
  private currentEndpoint(target: OutboundTarget): SyncEndpointConfigRecord {
    const { endpointId, syncSpaceId, localAccountId } = target
    const { state, account, runtime } = this.deps
    if (account() !== localAccountId || runtime.findBinding(localAccountId)?.syncSpaceId !== syncSpaceId) {
      throw new Error('同步空间已切换，请重新同步')
    }
    const endpoint = state.findEndpoint(endpointId)
    if (!endpoint?.enabled) throw new Error(`Sync endpoint ${endpointId} is not enabled`)
    if (endpoint.syncSpaceId !== syncSpaceId || endpoint.kind !== target.kind) throw new Error('Sync endpoint binding changed')
    if (endpoint.kind === 'SERVER') cloudAddress(endpoint.url)
    if (!target.lan || !endpoint.url.startsWith('http://')) return endpoint
    const url = new SyncEndpointUrl(endpoint.url)
    upgradeLegacyLanEndpointUrl(url)
    const upgraded = { ...endpoint, url: url.toString(), updatedAt: Date.now() }
    state.upsertEndpoint(upgraded)
    return upgraded
  }

  /** 每个请求都重查授权，不复用建连时的信任结论。 */
  private peerKey(space: string, id: string): string {
    const { state, runtime } = this.deps
    const peer = state.findPeer(space, id)
    if (peer?.status !== 'ACTIVE' || state.findTrustedDevice(space, id)?.trustState !== 'TRUSTED' ||
        !computeActiveGrant(runtime.listAuthObjects(space), id)) {
      throw new Error('AUTH_REVOKED: LAN peer has no active trust and member authorization')
    }
    return peer.publicKeySpkiBase64
  }

  /** LAN 使用配对公钥，云端保留原 HTTP/HTTPS 地址和可选代理令牌。 */
  private connect(endpoint: SyncEndpointConfigRecord, deviceId: string, signal: AbortSignal): SyncHttpEndpointSession {
    const { endpointId, syncSpaceId } = endpoint
    if (endpoint.kind !== 'SERVER' && !endpointId.startsWith(LAN_PREFIX)) {
      throw new Error('AUTH_FAILED: LAN endpoint must identify a paired device')
    }
    const authorize = endpointId.startsWith(LAN_PREFIX)
      ? () => this.peerKey(syncSpaceId, endpointId.slice(LAN_PREFIX.length)) : undefined
    signal.throwIfAborted()
    return this.deps.open({
      baseUrl: endpoint.url, syncSpaceId, deviceId, signal, accessToken: this.deps.token(endpointId),
      signer: material => this.deps.sign(deviceId, material),
      peerPublicKeySpkiBase64: authorize?.(), authorizeRequest: authorize,
      localBindAddress: endpoint.localBindAddress ?? undefined
    })
  }

  /** 协议层接收当前端点能力和按需查证的作者，不持有运行历史。 */
  private exchange(target: OutboundTarget, session: SyncHttpEndpointSession, onProgress: (value: SyncSessionProgress) => void) {
    return this.deps.sessions.run(target.syncSpaceId, session, {
      endpointId: target.endpointId, localAccountId: target.localAccountId,
      durableServer: target.kind === 'SERVER', automaticMaintenance: true, onProgress,
      resolvePeerKey: (space, device) => {
        const peer = this.deps.state.findPeer(space, device)
        return peer ? { publicKeySpkiBase64: peer.publicKeySpkiBase64, status: peer.status, authEpoch: peer.authEpoch } : null
      }
    })
  }

  /** 不能用过期地址的执行结果复活已删除的端点，或覆盖新地址的诊断。 */
  private setDiagnostic(endpoint: SyncEndpointConfigRecord, lastError: string | null): void {
    const current = this.deps.state.findEndpoint(endpoint.endpointId)
    if (current?.syncSpaceId !== endpoint.syncSpaceId || current.url !== endpoint.url) return
    this.deps.state.upsertEndpoint({ ...current, lastError, updatedAt: Date.now() })
  }
}

/** 外层业务通知和内层传输都必须释放；清理失败不能掩盖网络、业务或持久化错误。 */
async function withRelease<T>(action: () => Promise<T>, release: () => void | Promise<void>): Promise<T> {
  const errors: unknown[] = []
  try {
    return await action()
  } catch (error) {
    // 先保留原始失败，正常清理时原样抛回。
    errors.push(error)
    throw error
  } finally {
    try { await release() } catch (error) {
      // 单独标识释放失败，使关闭屏障也能报告它。
      errors.push(error)
      throw new AggregateError(errors, errors.map(errorMessage).join('; '))
    }
  }
}

/** 最终计数来自完成的协议结果，不能沿用上次阶段的中间进度。 */
function finalProgress(result: SyncSessionRunResult): SyncSessionProgress {
  return {
    stage: 'FINALIZING', pushedOperations: result.pushedOperationIds.length,
    pulledOperations: result.pulledOperationIds.length, appliedOperations: result.appliedOperationIds.length,
    rejectedOperations: result.rejectedOperationIds.length, blobBytesSent: result.blobBytesSent,
    blobBytesReceived: result.blobBytesReceived
  }
}

/** 积压优先于维护提示，保留历史页面既有阶段。 */
function finalStage(result: SyncSessionRunResult): string {
  if (result.status === 'MORE_WORK') return 'MORE_WORK'
  return result.maintenanceStatus === 'AUTH_STABILITY_PENDING' ? result.maintenanceStatus : 'COMPLETED'
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH)
}

/** 仅升级旧 LAN 引导地址；云 HTTP 不能走这个转换。 */
export function upgradeLegacyLanEndpointUrl(url: URL): void {
  const bootstrapPort = Number(url.port || DEFAULT_BOOTSTRAP_PORT)
  if (!Number.isSafeInteger(bootstrapPort) || bootstrapPort < 1 || bootstrapPort > MAX_BOOTSTRAP_PORT) {
    throw new Error('Legacy LAN endpoint has no valid adjacent TLS port')
  }
  url.protocol = 'https:'
  url.port = String(bootstrapPort + 1)
}
