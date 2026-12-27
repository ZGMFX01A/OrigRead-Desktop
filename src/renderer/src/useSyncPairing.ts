import i18n from 'i18next'
import { useLayoutEffect, useRef, useState } from 'react'
import type { OrigReadDesktopApi } from '../../shared/contracts'
import type { SyncDiscoveredPeer } from '../../shared/sync-protocol'
import type { PublicPairingStatusDto as Session } from '../../shared/sync-pairing-status'
import type { SyncNotice, SyncSettingsController } from './syncSettingsState'

/** 主进程可能已完成本地授权，但回执或通知失败不能表现为已完成。 */
function pairingNotice(session: Session): SyncNotice | null {
  if (session.status === 'CANCELLED' && session.cancellationOrigin === 'PEER') {
    return { type: 'info', message: session.failureMessage ?? i18n.t('syncPeerCancelled') }
  }
  if (session.failureMessage) return { type: 'error', message: session.failureMessage }
  switch (session.status) {
    case 'CONFIRMED': return { type: 'success', message: i18n.t('syncPairSuccess') }
    case 'CANCELLED': return { type: 'info', message: i18n.t('syncPairCancelled') }
    case 'REJECTED': return { type: 'error', message: i18n.t('syncPairRejected') }
    case 'EXPIRED': return { type: 'error', message: i18n.t('syncPairExpired') }
    default: return null
  }
}

/** 两种等待状态仍需保留确认和取消入口。 */
function pending(session: Session): boolean {
  return session.status === 'WAITING_CONFIRMATION' || session.status === 'WAITING_PEER'
}

type PairAction = 'initiate' | 'confirm' | 'cancel'
interface PairingView { active?: Session; notice: SyncNotice | null; busy?: PairAction }
interface PairingRequest { kind: PairAction; updated: Set<string> }

/** 会话按到达顺序排队；轮询、操作占用和错误只属于各自的 sessionId。 */
class PairingQueue {
  private readonly sessions = new Map<string, Session>()
  private readonly requests = new Map<string | undefined, PairingRequest>()
  private selected?: string
  private notice: SyncNotice | null = null
  private restoring?: Set<string>

  constructor(private readonly controller: SyncSettingsController, private readonly publish: (view: PairingView) => void) {}

  /** 先订阅再读列表。恢复期间已更新的会话逐个跳过，不能漏掉其他待确认设备。 */
  subscribe(api: OrigReadDesktopApi): () => void {
    const updates = new Set<string>()
    this.restoring = updates
    const unsubscribe = api.onSyncPairingUpdated(session => this.receive(session))
    const reset = api.onSyncPairingReset(reason => {
      if (reason !== 'LAN') return
      this.clear()
      this.display()
      this.controller.resetLan()
    })
    void api.listSyncPairingSessions().then(sessions => {
      if (this.restoring !== updates) return
      for (const session of sessions) {
        if (pending(session) && !updates.has(session.sessionId) && session.expiresAt > Date.now()) {
          this.sessions.set(session.sessionId, session)
        }
      }
      this.restoring = undefined
      this.display()
    }).catch(error => {
      // 列表失败只报告给当前账户，不关闭已经从事件恢复的验证码。
      if (this.restoring !== updates) return
      this.restoring = undefined
      this.notice = { type: 'error', message: i18n.t('syncSessionsError', { error: String(error) }) }
      this.display()
    })
    return () => {
      this.clear()
      unsubscribe()
      reset()
    }
  }

  /** 使旧列表和所有在途操作同时失去写权。 */
  private clear(): void {
    this.restoring = undefined
    this.sessions.clear()
    this.requests.clear()
    this.selected = undefined
    this.notice = null
  }

  /** 优先处理待核对的设备；均在等待对端时保持当前选择，避免取消或重试作用于另一台设备。 */
  private display(): void {
    const current = this.selected ? this.sessions.get(this.selected) : undefined
    const queued = [...this.sessions.values()]
    const active = current?.status === 'WAITING_CONFIRMATION' ? current :
      queued.find(session => session.status === 'WAITING_CONFIRMATION') ?? current ?? queued[0]
    this.selected = active?.sessionId
    this.publish({ active, notice: this.notice, busy: this.requests.get(this.selected)?.kind })
  }

  /** 同一会话的主进程事件优先于 IPC 回包；其他会话的终态不触碰当前对话框。 */
  private receive(session: Session): void {
    const id = session.sessionId
    this.restoring?.add(id)
    this.requests.get(id)?.updated.add(id)
    this.requests.get(undefined)?.updated.add(id)
    if (pending(session)) {
      this.sessions.set(id, session)
    } else {
      this.sessions.delete(id)
      this.requests.delete(id)
      this.notice = pairingNotice(session)
      this.controller.pairingEnded(session.status === 'CONFIRMED')
    }
    this.display()
  }

  /** 允许取消尚未返回的确认；失败只标在发起该操作的会话上。 */
  async run(kind: PairAction, id: string | undefined, action: () => Promise<Session | void>): Promise<void> {
    const previous = this.requests.get(id)
    if (previous && !(kind === 'cancel' && previous.kind === 'confirm')) return
    const token: PairingRequest = { kind, updated: new Set() }
    this.requests.set(id, token)
    this.display()
    try {
      const result = await action()
      if (this.requests.get(id) !== token) return
      this.applyReply(id, token, result)
    } catch (error) {
      // 主进程已发布该会话的错误或终态时保留原消息。
      if (this.requests.get(id) === token) this.reportError(id, kind, error)
    } finally {
      if (this.requests.get(id) === token) {
        this.requests.delete(id)
        this.display()
      }
    }
  }

  /** 没有相应更新事件时才消费操作回包，取消成功的回包没有会话内容。 */
  private applyReply(id: string | undefined, token: PairingRequest, result: Session | void): void {
    if (result && !token.updated.has(result.sessionId)) this.receive(result)
    if (!result && id && !token.updated.has(id)) this.sessions.delete(id)
  }

  /** 发起失败没有会话，确认或取消失败则保留当前验证码供重试。 */
  private reportError(id: string | undefined, kind: PairAction, error: unknown): void {
    const labels = { initiate: 'syncPairError', confirm: 'syncConfirmError', cancel: 'syncCancelError' }
    const message = i18n.t(labels[kind], { error: String(error) })
    const session = id && this.sessions.get(id)
    if (!session) this.notice = { type: 'error', message }
    else if (!session.failureMessage) this.sessions.set(session.sessionId, { ...session, failureMessage: message })
  }

  /** 页面通知与当前会话的验证错误相互独立。 */
  dismiss(): void {
    this.notice = null
    this.display()
  }
}

/** 公开会话及其对应操作同帧绑定，用户确认的就是此刻看到的设备。 */
export function useSyncPairing(controller: SyncSettingsController | null) {
  const queue = useRef<PairingQueue | null>(null)
  const [view, setView] = useState<PairingView>({ notice: null })
  useLayoutEffect(() => {
    if (!controller) return
    const current = new PairingQueue(controller, setView)
    queue.current = current
    const stop = current.subscribe(window.origread)
    return () => { queue.current = null; stop() }
  }, [controller])

  const id = view.active?.sessionId
  return {
    ...view, dismiss: () => queue.current?.dismiss(),
    // 保留发现时的网卡；确认与取消不得取用之后切换到的新会话。
    initiate: (peer: SyncDiscoveredPeer) => queue.current?.run('initiate', undefined,
      () => window.origread.initiateSyncPairing(peer.host, peer.port, peer.localBindAddress)),
    confirm: () => id && queue.current?.run('confirm', id, () => window.origread.confirmSyncPairing(id)),
    cancel: () => id && queue.current?.run('cancel', id, () => window.origread.cancelSyncPairing(id))
  }
}

export type SyncPairing = ReturnType<typeof useSyncPairing>
