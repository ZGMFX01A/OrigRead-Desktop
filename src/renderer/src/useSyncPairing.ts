import { useEffect, useRef, useState } from 'react'
import type { SyncDiscoveredPeer } from '../../shared/sync-protocol'
import type { PublicPairingStatusDto } from '../../shared/sync-pairing-status'

type Notice = { type: 'info' | 'error' | 'success'; message: string }
type Publish = (notice: Notice | null) => void

/** 主进程会话是唯一状态源；错误优先于成功提示，避免覆盖持久提交后的通知失败。 */
function pairingNotice(session: PublicPairingStatusDto): Notice | null {
  if (session.status === 'CANCELLED' && session.cancellationOrigin === 'PEER') {
    return { type: 'info', message: session.failureMessage ?? '对端已取消配对' }
  }
  if (session.failureMessage) return { type: 'error', message: session.failureMessage }
  switch (session.status) {
    case 'CONFIRMED': return { type: 'success', message: '设备信任已保存，双方可开始同步' }
    case 'WAITING_PEER': return { type: 'info', message: '本机确认已发送，等待对方确认' }
    case 'CANCELLED': return { type: 'info', message: '已取消配对' }
    case 'REJECTED': return { type: 'error', message: '对方已拒绝配对' }
    case 'EXPIRED': return { type: 'error', message: '配对请求已过期' }
    default: return null
  }
}

/** 恢复当前账户最近的待核对会话，不弹出已终止的历史请求。 */
function latestPending(sessions: PublicPairingStatusDto[]): PublicPairingStatusDto | null {
  const now = Date.now()
  return sessions.filter(session => session.expiresAt > now &&
    (session.status === 'WAITING_CONFIRMATION' || session.status === 'WAITING_PEER')).at(-1) ?? null
}

/** 在当前账户页面内先订阅再读列表；更新事件优先于迟到的列表和 IPC 操作回包。 */
export function useSyncPairing(refresh: () => Promise<void>, publish: Publish) {
  const [activeSession, setActive] = useState<PublicPairingStatusDto | null>(null)
  const revision = useRef(0)
  useEffect(() => {
    const initial = revision.current
    const unsubscribe = window.origread.onSyncPairingUpdated(session => {
      revision.current++
      setActive(session)
      publish(pairingNotice(session))
      // OWNER 可能已先提交授权；即使对端取消或过期，也应刷新可撤销设备。
      if (session.status !== 'WAITING_CONFIRMATION' && session.status !== 'WAITING_PEER') void refresh()
    })
    void window.origread.listSyncPairingSessions().then(sessions => {
      if (revision.current === initial) setActive(latestPending(sessions))
    }).catch(error => {
      // 读取失败不能当作无会话，已离开的页面不再接收结果。
      if (revision.current === initial) publish({ type: 'error', message: String(error) })
    })
    return () => { revision.current++; unsubscribe() }
  }, [])

  // 用户操作通过主进程完成；若期间已收到其他会话或终态，不再发布旧操作的返回值。
  const run = async (label: string, action: () => Promise<PublicPairingStatusDto | void>): Promise<void> => {
    const issued = ++revision.current
    try {
      const result = await action()
      if (revision.current !== issued) return
      if (!result) return setActive(null)
      setActive(result)
      publish(pairingNotice(result))
    } catch (error) {
      // 事件已更新页面时以主进程发布的错误为准，防止迟到失败污染新账户。
      if (revision.current === issued) publish({ type: 'error', message: `${label}失败: ${String(error)}` })
    }
  }

  return {
    activeSession,
    // 网卡绑定与候选设备一起传入，不由弹窗推导地址。
    handleInitiatePairing: (peer: SyncDiscoveredPeer) =>
      run('发起配对', () => window.origread.initiateSyncPairing(peer.host, peer.port, peer.localBindAddress)),
    handleConfirmPairing: () => activeSession && run('确认配对', () => window.origread.confirmSyncPairing(activeSession.sessionId)),
    handleCancelPairing: () => activeSession && run('取消配对', () => window.origread.cancelSyncPairing(activeSession.sessionId))
  }
}
