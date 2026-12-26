import type { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import type { SyncPairingReset } from '../../shared/sync-control'
import type { PairingCancelRequest, PairingConfirmRequest, PairingConfirmResponse,
  PairingStartRequest, PairingStartResponse, PublicPairingStatusDto } from './sync-pairing'
import { PairingHandshake } from './pairing-handshake'
import { PairingPeer } from './pairing-peer'
import { PairingSessions, pending, pairingFailure, publicPairingStatus, type PairingSessionListener,
  type ActivePairingSession, type PairingOrigin } from './pairing-sessions'
import { PairingSignatures, confirmationError, verifyCancellation, verifyReceipt } from './pairing-signatures'
import { PairingTrust, type PairingStorage } from './pairing-trust'

export type { ActivePairingSession, PairingSessionListener } from './pairing-sessions'

/** 沿用 R11 已签名确认的轮询间隔。 */
const POLL_INTERVAL_MS = 1_500

interface PairingDependencies extends PairingStorage {
  keys: DesktopSyncDeviceSigningKeyStore
  accountId: () => number
  listenerPort: () => number
}

interface PairingTargetOptions {
  mode?: PairingStartRequest['mode']
  localBindAddress?: string
  origin?: PairingOrigin
}

/** 配对组装点：网络、签名、会话和持久授权各自只拥有本职责的数据。 */
export function createDesktopPairing(deps: PairingDependencies): DesktopPairingCoordinator {
  const sessions = new PairingSessions(deps.runtime, deps.accountId)
  return new DesktopPairingCoordinator({
    sessions, peer: new PairingPeer(deps.keys), trust: new PairingTrust(deps, sessions),
    handshake: new PairingHandshake(deps.keys, deps.listenerPort), signatures: new PairingSignatures(deps.keys)
  })
}

interface PairingPorts {
  sessions: PairingSessions
  peer: PairingPeer
  trust: PairingTrust
  handshake: PairingHandshake
  signatures: PairingSignatures
}

/** 负责串联握手、用户确认和授权提交。网络期间允许接收回调与取消，返回后重读当前快照。 */
export class DesktopPairingCoordinator {
  private onReset?: (reason: SyncPairingReset) => void
  private readonly outgoing = new Map<PairingOrigin, Promise<ActivePairingSession>>()
  private readonly commits = new Map<PairingOrigin, Promise<ActivePairingSession>>()

  constructor(private readonly ports: PairingPorts) {}

  onSessionUpdated(listener: PairingSessionListener): () => void {
    return this.ports.sessions.subscribe(listener)
  }

  listSessions(): ActivePairingSession[] {
    return this.ports.sessions.list()
  }

  getSession(id: string): ActivePairingSession | null {
    return this.ports.sessions.get(id)
  }

  getSessionPublicDto(id: string): PublicPairingStatusDto | null {
    const session = this.getSession(id)
    return session && publicPairingStatus(session)
  }

  captureOrigin(): PairingOrigin {
    return this.ports.sessions.capture()
  }

  /** 手动地址可能已受信任，仍必须验证与发起时相同的账号代次、空间和设备。 */
  requireOrigin(origin: PairingOrigin): void {
    this.ports.sessions.requireOrigin(origin)
  }

  /** 主进程接收全量失效通知，旧账户会话不逐条广播给新页面。 */
  onSessionsReset(listener: (reason: SyncPairingReset) => void): void {
    this.onReset = listener
  }

  /** 同步撤销旧代次，禁止迟到的网络响应触及新账户。 */
  invalidate(): void {
    this.reset('ACCOUNT')
  }

  /** 两种失效都要中止旧握手，LAN 停止不应销毁本账户的云同步和开关结果。 */
  private reset(reason: SyncPairingReset): void {
    this.ports.sessions.invalidate()
    this.onReset?.(reason)
  }

  /** 关闭服务时连同用户操作之外的轮询、入站授权拉取一起排空。 */
  async stop(): Promise<void> {
    this.reset('LAN')
    await Promise.allSettled([...this.outgoing.values(), ...this.commits.values()])
  }

  /** 只使用签名中的业务端口，不信任临时源端口。 */
  handleStartRequest(request: PairingStartRequest, remoteHost: string, _remotePort: number): PairingStartResponse {
    const { session, response } = this.ports.handshake.accept(this.captureOrigin(), request, remoteHost)
    this.ports.sessions.add(session)
    return response
  }

  /** 手动探测和发现列表共用握手，跨网络等待保留最初账户。 */
  async initiatePairing(host: string, port: number, options: PairingTargetOptions = {}): Promise<ActivePairingSession> {
    const { sessions, handshake, peer } = this.ports
    const origin = options.origin ?? this.captureOrigin()
    sessions.requireOrigin(origin)
    const target = { host, port, localBindAddress: options.localBindAddress }
    const start = handshake.begin(origin, target, options.mode ?? 'MATCH_OR_JOIN')
    const response = await peer.start(target, start.request, origin)
    const session = handshake.finish(start, response)
    sessions.add(session)
    return session
  }

  /** 身份、时间、签名通过前只拒绝本次请求；签名正确的拒绝或 SAS 不符才终止会话。 */
  async handleConfirmRequest(request: PairingConfirmRequest): Promise<PairingConfirmResponse> {
    const { sessionId } = request
    const session = this.getSession(sessionId)
    if (!session) return { sessionId, status: 'EXPIRED', message: 'Pairing session not found' }
    const { sessions, signatures } = this.ports
    const invalid = confirmationError(session, request)
    if (invalid) return { sessionId, status: 'REJECTED', message: invalid }
    const mismatch = request.sasCode !== session.sasCode
    if (mismatch || !request.confirmed) {
      const message = mismatch ? 'SAS code mismatch' : 'Peer rejected pairing'
      if (pending(session)) this.reject(session, 'REJECTED', message)
      return { sessionId, status: 'REJECTED', message }
    }
    if (!pending(session)) return this.terminalReceipt(session)
    sessions.requireOrigin(session.origin)
    // 对端轮询只需要确认本机提交事实；它不能替代本机等待的远端导入回执。
    if (session.ownerGrantCommitted) return signatures.receipt({ ...session, status: 'CONFIRMED', failureMessage: undefined })
    const accepted = sessions.save({ ...session, remoteConfirmed: true, failureMessage: undefined })
    if (!accepted.localConfirmed) return signatures.receipt(accepted)
    return this.acceptPeerConfirmation(accepted)
  }

  /** OWNER 返回自己的提交回执，但入站用户同意并不能证明加入方已经导入 AUTH。 */
  private async acceptPeerConfirmation(session: ActivePairingSession): Promise<PairingConfirmResponse> {
    if (!this.ports.trust.isOwner(session)) return this.terminalReceipt(await this.commit(session))
    const authorized = this.grantOwnerAccess(session)
    // 首次出站和入站签名可能同时到达，正在出站时由其 finally 负责调度。
    if (!this.outgoing.has(session.origin)) this.schedulePoll(authorized)
    return this.ports.signatures.receipt({ ...authorized, status: 'CONFIRMED' })
  }

  /** 成功重放不再读写授权，丢包后只更新签发时间与签名。 */
  private terminalReceipt(session: ActivePairingSession): PairingConfirmResponse {
    if (session.status === 'CONFIRMED') return this.ports.signatures.receipt(session)
    if (session.status === 'WAITING_CONFIRMATION') throw new Error('Local confirmation missing')
    return { sessionId: session.sessionId, status: session.status, message: session.failureMessage }
  }

  /** 用户重试与后台轮询共享一个在途请求。 */
  async confirmSession(id: string): Promise<ActivePairingSession> {
    const session = this.getSession(id)
    if (!session) throw new Error('Pairing session not found')
    if (session.status === 'EXPIRED') throw new Error('Pairing session expired')
    if (!pending(session)) return session
    const { sessions } = this.ports
    sessions.requireOrigin(session.origin)
    const existing = this.outgoing.get(session.origin)
    if (existing) return existing
    sessions.clearTimer(id)
    const accepted = session.localConfirmed ? session : sessions.save({ ...session, localConfirmed: true })
    const task = this.sendConfirmation(accepted)
    this.outgoing.set(session.origin, task)
    try {
      return await task
    } finally {
      this.outgoing.delete(session.origin)
    }
  }

  /** 轮询也走固定公钥、重新签名和回执校验，不信任未签名的状态查询。 */
  private async sendConfirmation(session: ActivePairingSession): Promise<ActivePairingSession> {
    const { sessions, peer, signatures } = this.ports
    try {
      if (session.remoteConfirmed && !session.ownerGrantCommitted && this.ports.trust.isOwner(session)) {
        this.grantOwnerAccess(session)
      }
      const response = await peer.confirm(session, signatures.confirm(session))
      return await this.applyPeerReceipt(sessions.latest(session), response)
    } catch (error) {
      // 对端回调可能已先提交，迟到失败不能改写终态。手动失败仍抛给 IPC。
      return this.confirmationFailure(sessions.latest(session), error)
    } finally {
      if (!session.origin.signal.aborted) this.schedulePoll(session)
    }
  }

  /** 只有对端自己签出的完成回执才能结束本机授权等待；拒绝、取消与过期保持终态。 */
  private async applyPeerReceipt(current: ActivePairingSession, response: PairingConfirmResponse): Promise<ActivePairingSession> {
    const { sessions } = this.ports
    verifyReceipt(current, response)
    if (!pending(current)) return current
    if (response.status === 'CONFIRMED') {
      if (!current.ownerGrantCommitted) return this.commit(current)
      return sessions.save({ ...current, status: 'CONFIRMED', failureMessage: response.message })
    }
    if (response.status !== 'WAITING_PEER') return this.reject(current, response.status, response.message)
    const failureMessage = response.message ? pairingFailure(current, response.message) : undefined
    return sessions.save({ ...current, status: 'WAITING_PEER', failureMessage })
  }

  /** 不论双方确认顺序，OWNER 落地授权后都等对端的签名完成回执。 */
  private grantOwnerAccess(session: ActivePairingSession): ActivePairingSession {
    const { sessions, trust } = this.ports
    trust.commit(session)
    return sessions.save({ ...session, status: 'WAITING_PEER', ownerGrantCommitted: true, failureMessage: undefined })
  }

  /** 持久提交不可撤销；通知失败需明确告知用户，不能伪装成对端已完成。 */
  private confirmationFailure(current: ActivePairingSession, error: unknown): ActivePairingSession {
    if (current.status === 'CONFIRMED') {
      const reason = error instanceof Error ? error.message : String(error)
      return this.ports.sessions.save({ ...current, failureMessage: `配对信任已保存，但通知对端失败：${reason}` })
    }
    if (!pending(current)) return current
    this.recordFailure(current, error)
    throw error
  }

  /** 无等待状态就不调度；轮询异常经会话通知给界面，不能产生无人接收的拒绝。 */
  private schedulePoll(session: ActivePairingSession): void {
    const { sessions } = this.ports
    const current = sessions.latest(session)
    if (current.status !== 'WAITING_PEER') return
    sessions.schedule(current, POLL_INTERVAL_MS, () => {
      void this.confirmSession(current.sessionId).catch(error => {
        // 账户/监听代次已失效时不访问数据库；其他故障记录原始原因。
        if (!current.origin.signal.aborted) console.error('Pairing confirmation poll failed:', error)
      })
    })
  }

  /** 两个方向可能同时确认；同一会话只允许一次授权获取与提交。 */
  private async commit(session: ActivePairingSession): Promise<ActivePairingSession> {
    const existing = this.commits.get(session.origin)
    if (existing) return existing
    const task = this.authorize(session)
    this.commits.set(session.origin, task)
    try {
      return await task
    } catch (error) {
      // 数据库回滚后允许原账户看到授权错误，绝不伪造成功回执。
      const current = this.ports.sessions.latest(session)
      if (pending(current)) this.recordFailure({ ...current, remoteConfirmed: true, status: 'WAITING_PEER' }, error)
      throw error
    } finally {
      this.commits.delete(session.origin)
    }
  }

  /** 远程 AUTH 等待结束后重新判断是否取消、过期或已经提交。 */
  private async authorize(session: ActivePairingSession): Promise<ActivePairingSession> {
    const { sessions, trust, peer } = this.ports
    const page = trust.isOwner(session) ? undefined : await peer.authorization(session)
    const current = sessions.latest(session)
    if (!pending(current)) return current
    const confirmed = { ...current, status: 'CONFIRMED' as const, remoteConfirmed: true, failureMessage: undefined }
    trust.commit(confirmed, page)
    return sessions.save(confirmed)
  }

  /** 只更新有效会话，保留对端或数据库的原始错误信息。 */
  private recordFailure(session: ActivePairingSession, error: unknown): void {
    const failureMessage = error instanceof Error ? error.message : String(error)
    this.ports.sessions.save({ ...session, failureMessage: pairingFailure(session, failureMessage) })
  }

  /** 取消与拒绝清除双方确认标记，不能被后来的在途请求复活。 */
  private reject(session: ActivePairingSession, status: 'CANCELLED' | 'REJECTED' | 'EXPIRED', failureMessage?: string) {
    return this.ports.sessions.save({
      ...session, status, localConfirmed: false, remoteConfirmed: false,
      failureMessage: pairingFailure(session, failureMessage ?? status),
      cancellationOrigin: status === 'CANCELLED' ? 'PEER' : undefined
    })
  }

  /** 取消消息验证通过后，重复取消才视为成功。 */
  handleCancelRequest(request: PairingCancelRequest): void {
    const session = this.getSession(request.sessionId)
    if (!session) throw new Error('Pairing session not found')
    verifyCancellation(session, request)
    if (session.status === 'CANCELLED') return
    if (!pending(session)) throw new Error(`PAIRING_TERMINAL: session is already ${session.status}`)
    this.reject(session, 'CANCELLED', `对端已取消配对（${request.reason}）`)
  }

  /** 本地取消先于通知生效；通知失败不能回到等待状态。 */
  async cancelSession(id: string, reason = 'USER_CANCELLED'): Promise<void> {
    const session = this.getSession(id)
    if (!session) throw new Error('Pairing session not found')
    if (session.status === 'CONFIRMED') throw new Error('PAIRING_TERMINAL: pairing already completed; revoke device authorization to remove access')
    if (!pending(session)) return
    const { sessions, peer, signatures } = this.ports
    const cancelled = sessions.save({
      ...session, status: 'CANCELLED', localConfirmed: false, remoteConfirmed: false,
      cancellationOrigin: 'LOCAL', failureMessage: session.ownerGrantCommitted ? pairingFailure(session, '本机已停止等待') : undefined
    })
    try {
      await peer.cancel(session, signatures.cancel(session, reason))
    } catch (error) {
      // 保留本地终态，明确报告远端可能尚未收到取消。
      const detail = error instanceof Error ? error.message : String(error)
      const failureMessage = pairingFailure(session, `本机已停止配对，未能通知对端：${detail}`)
      sessions.save({ ...cancelled, failureMessage })
      throw new Error(failureMessage, { cause: error })
    }
  }
}
