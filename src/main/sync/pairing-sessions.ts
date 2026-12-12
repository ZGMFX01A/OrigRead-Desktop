import type { SyncLocalSpaceBindingRecord, SyncRuntimeRepository } from './sync-runtime-repository'
import type { PublicPairingStatusDto } from './sync-pairing'

/** 归属使用原空间绑定；加入另一空间时不能用目标空间反查原账户。 */
export interface PairingOrigin {
  readonly binding: SyncLocalSpaceBindingRecord
  readonly deviceId: string
  readonly signal: AbortSignal
}

export interface PairingEndpoint { host: string; port: number; localBindAddress?: string }

export interface ActivePairingSession {
  readonly origin: PairingOrigin
  readonly sessionId: string
  readonly syncSpaceId: string
  readonly role: 'INITIATOR' | 'RESPONDER'
  readonly remoteDeviceId: string
  readonly remoteDisplayName: string
  readonly remotePlatform: string
  readonly remoteStaticPublicKey: string
  readonly remoteFingerprint: string
  readonly localFingerprint: string
  readonly sasCode: string
  readonly status: PublicPairingStatusDto['status']
  readonly localConfirmed: boolean
  readonly remoteConfirmed: boolean
  /** OWNER 已授予读取 AUTH 的资格，仍需等待对方完成导入。 */
  readonly ownerGrantCommitted?: boolean
  readonly expiresAt: number
  readonly remoteEndpoint: PairingEndpoint
  readonly sessionKeyBase64: string
  readonly failureMessage?: string
  readonly cancellationOrigin?: 'LOCAL' | 'PEER'
}

// 已提交的授权不能通过关闭配对弹窗撤销，错误需要说明这一事实。
export function pairingFailure(session: ActivePairingSession, reason: string): string {
  return session.ownerGrantCommitted ? `本机已授权，对端尚未完成配对：${reason}。如需移除访问权限，请撤销设备授权。` : reason
}

export type PairingSessionListener = (session: ActivePairingSession) => void

/** 只有两种等待状态允许后续确认、取消或超时。 */
export function pending(session: ActivePairingSession): boolean {
  return session.status === 'WAITING_CONFIRMATION' || session.status === 'WAITING_PEER'
}

/** 账户切换、LAN 停止和会话结束共同限定定时任务与异步结果的寿命。 */
export class PairingSessions {
  private generation = new AbortController()
  private readonly sessions = new Map<string, ActivePairingSession>()
  private readonly listeners = new Set<PairingSessionListener>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly runtime: SyncRuntimeRepository, private readonly accountId: () => number) {}

  /** 握手和手动探测都在第一次异步调用前固定归属。 */
  capture(): PairingOrigin {
    const binding = this.runtime.findBinding(this.accountId())
    const device = this.runtime.findDeviceIdentity()
    if (!binding || !device) throw new Error('Local Sync Space or device identity is not initialized')
    if (binding.lifecycleState === 'PAUSED') throw new Error('PAIRING_SPACE_PAUSED: Sync Space is paused')
    return { binding, deviceId: device.deviceId, signal: this.generation.signal }
  }

  /** 首次发布、用户确认与最终事务检查同一份发起绑定，包含重建及恢复产生的版本变化。 */
  requireOrigin(origin: PairingOrigin): void {
    origin.signal.throwIfAborted()
    const { binding, deviceId } = this.capture()
    const original = origin.binding
    if (binding.localAccountId !== original.localAccountId || binding.syncSpaceId !== original.syncSpaceId ||
      binding.lifecycleState !== original.lifecycleState || binding.genesisSessionId !== original.genesisSessionId ||
      binding.createdAt !== original.createdAt || binding.updatedAt !== original.updatedAt || deviceId !== origin.deviceId) {
      throw new Error('PAIRING_ACCOUNT_CHANGED: account, device or Space binding changed')
    }
  }

  /** 切回原账户也不能使用早一代请求的成功响应。 */
  invalidate(): void {
    const old = this.generation
    this.generation = new AbortController()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.sessions.clear()
    old.abort(new Error('Pairing context changed'))
  }

  /** 更新订阅由主进程管理，渲染层只收到筛选后的公开状态。 */
  subscribe(listener: PairingSessionListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 同一个 ID 不能替换原会话，否则已签名的历史回执可能被错误复用。 */
  add(session: ActivePairingSession): void {
    this.requireOrigin(session.origin)
    if (this.sessions.has(session.sessionId)) throw new Error('Pairing session already exists')
    this.save(session)
  }

  /** 读取时也推进超时；终态不能因等待过久被改写。 */
  get(id: string): ActivePairingSession | null {
    const session = this.sessions.get(id)
    if (!session || session.origin.binding.localAccountId !== this.accountId()) return null
    if (pending(session) && session.expiresAt <= Date.now()) {
      const failureMessage = pairingFailure(session, '配对请求已过期')
      return this.save({ ...session, status: 'EXPIRED', failureMessage })
    }
    return session
  }

  /** 在网络返回后重取当前快照，不能只依赖可被另一代复用的 sessionId。 */
  latest(session: ActivePairingSession): ActivePairingSession {
    session.origin.signal.throwIfAborted()
    const current = this.get(session.sessionId)
    if (!current || current.origin !== session.origin) throw new Error('Pairing session is no longer current')
    return current
  }

  /** 仅返回当前账户的会话，列表与单项读取共享过期规则。 */
  list(): ActivePairingSession[] {
    return [...this.sessions.keys()].map(id => this.get(id)).filter((value): value is ActivePairingSession => !!value)
  }

  /** 发布不可变快照；终态取消尚未发出的轮询。 */
  save(session: ActivePairingSession): ActivePairingSession {
    session.origin.signal.throwIfAborted()
    this.sessions.set(session.sessionId, session)
    if (!pending(session)) this.clearTimer(session.sessionId)
    for (const listener of this.listeners) listener(session)
    return session
  }

  /** 每个等待会话只允许一个挂起的下一轮；当前请求完成后才调度。 */
  schedule(session: ActivePairingSession, delay: number, action: () => void): void {
    const id = session.sessionId
    this.clearTimer(id)
    const timer = setTimeout(() => {
      this.timers.delete(id)
      action()
    }, delay)
    timer.unref()
    this.timers.set(id, timer)
  }

  /** 取消旧任务，避免用户重试和后台轮询交错。 */
  clearTimer(id: string): void {
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
  }
}

/** LAN 公开状态和 IPC 共用白名单，不传播账号、密钥或控制信号。 */
export function publicPairingStatus(session: ActivePairingSession): PublicPairingStatusDto {
  return {
    sessionId: session.sessionId,
    syncSpaceId: session.syncSpaceId,
    role: session.role,
    status: session.status,
    peerDeviceId: session.remoteDeviceId,
    peerDisplayName: session.remoteDisplayName,
    peerPlatform: session.remotePlatform,
    sas: session.sasCode,
    initiatorFingerprint: session.role === 'INITIATOR' ? session.localFingerprint : session.remoteFingerprint,
    responderFingerprint: session.role === 'INITIATOR' ? session.remoteFingerprint : session.localFingerprint,
    expiresAt: session.expiresAt,
    isLocalConfirmed: session.localConfirmed,
    isPeerConfirmed: session.remoteConfirmed,
    targetHost: session.remoteEndpoint?.host ?? null,
    targetPort: session.remoteEndpoint?.port ?? null,
    failureMessage: session.failureMessage,
    cancellationOrigin: session.cancellationOrigin,

    // 兼容别名
    remoteDeviceId: session.remoteDeviceId,
    remoteDisplayName: session.remoteDisplayName,
    remotePlatform: session.remotePlatform,
    remoteFingerprint: session.remoteFingerprint,
    localFingerprint: session.localFingerprint,
    sasCode: session.sasCode,
    localConfirmed: session.localConfirmed,
    remoteConfirmed: session.remoteConfirmed
  }
}
