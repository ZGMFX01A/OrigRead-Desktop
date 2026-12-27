import { useTranslation } from 'react-i18next'
import { Info, ShieldAlert, ShieldCheck, Wifi, WifiOff, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { SyncDesktopStatus } from '../../shared/sync-control'
import { SyncSettingsController, type SyncNotice, type SyncSettingsState } from './syncSettingsState'
import { SyncServerSettings } from './SyncServerSettings'
import { SyncLanSettings, SyncPairingDialog } from './SyncLanSettings'
import { SyncDiagnostics, SyncHistory } from './SyncHistory'
import { useSyncPairing } from './useSyncPairing'
import './sync-settings.css'

interface SyncSettingsPanelProps { onStatusChange?(): void }

/** 账户事件到达时同步卸载旧实例，不能让晚到的初始化回执在新账户继续同步。 */
export function SyncSettingsPanel(props: SyncSettingsPanelProps): React.JSX.Element {
  const [generation, setGeneration] = useState(0)
  useLayoutEffect(() => window.origread.onSyncPairingReset(reason => {
    if (reason === 'ACCOUNT') flushSync(() => setGeneration(current => current + 1))
  }), [])
  return <AccountSyncSettings key={generation} {...props} />
}

/** 一次挂载对应一个独立的请求作用域，开发模式的二次挂载也不能复用旧请求。 */
function useSyncSettings(onStatusChange: SyncSettingsPanelProps['onStatusChange']) {
  const latest = useRef(onStatusChange)
  latest.current = onStatusChange
  const [controller, setController] = useState<SyncSettingsController | null>(null)
  const [state, setState] = useState<SyncSettingsState>({ peers: [], busy: {}, notices: {} })
  useLayoutEffect(() => {
    const current = new SyncSettingsController(window.origread, setState, () => latest.current?.())
    setController(current)
    void current.open()
    return () => current.dispose()
  }, [])
  return { state, controller, pairing: useSyncPairing(controller) }
}

/** 冷启动和读取失败不能显示为未初始化、监听停止或空历史。 */
function AccountSyncSettings({ onStatusChange }: SyncSettingsPanelProps): React.JSX.Element {
  const { state, controller, pairing } = useSyncSettings(onStatusChange)
  const { status, notices } = state
  return <div className="sync-settings-pane">
    <div className="sync-notices">
      {controller && <Feedback notices={notices} controller={controller} />}
      {pairing.notice && <Notice value={pairing.notice} dismiss={pairing.dismiss} />}
    </div>
    <AccountStatus state={state} />
    {controller && status && <AccountControls status={status} state={state} controller={controller} pairing={pairing} />}
    {state.history && <SyncHistory history={state.history} />}
    {state.diagnostics && <SyncDiagnostics diagnostics={state.diagnostics} listening={status?.isLanEnabled} />}
    {pairing.active && <SyncPairingDialog session={pairing.active} pairing={pairing} />}
  </div>
}

/** 监听属于应用，切换至非本地账户后仍需显示其状态并允许关闭。 */
function AccountControls({ state, status, controller, pairing }: {
  state: SyncSettingsState; status: SyncDesktopStatus; controller: SyncSettingsController; pairing: ReturnType<typeof useSyncPairing>
}): React.JSX.Element {
  const { t } = useTranslation()
  if (!state.account?.local) return <section className="settings-section">
    <h3>{t('syncListener')}</h3>
    <div className="sync-row">
      <Listener status={status} />
      {(status.isLanRequested || status.isLanEnabled) &&
        <button type="button" className="button button-secondary" disabled={state.busy.lan}
          onClick={() => void controller.toggleLan(false)}>{t('syncDisableLan')}</button>}
    </div>
  </section>
  return <>
    <Identity status={status} busy={state.busy} controller={controller} />
    {status.syncSpaceId && <SyncServerSettings key={status.syncSpaceId} space={status.syncSpaceId}
      isOwner={status.isOwner}
      endpoints={status.endpoints} controller={controller} busy={state.busy} />}
    <SyncLanSettings state={state} status={status} controller={controller} pairing={pairing} />
  </>
}

/** 未确定账户身份前不显示可操作的同步入口。 */
function AccountStatus({ state }: { state: SyncSettingsState }): React.JSX.Element | null {
  const { t } = useTranslation()
  const { status, account, notices } = state
  if (!status && !notices.account && !notices.status) return <p role="status">{t('syncLoadingSettings')}</p>
  if (account && !account.local) return <p>{t('syncLocalOnly')}</p>
  return null
}

/** 关键数据缺失时保留错误，避免关闭通知后页面一直显示加载中。 */
function Feedback({ notices, controller }: {
  notices: SyncSettingsState['notices']; controller: SyncSettingsController
}): React.JSX.Element {
  const keys = Object.keys(notices) as (keyof typeof notices)[]
  return <>{keys.map(key => {
    const value = notices[key]
    if (!value) return null
    const persistent = ['account', 'status', 'history', 'devices', 'diagnostics'].includes(key)
    return <Notice key={key} value={value} dismiss={persistent ? undefined : () => controller.notice(key)} />
  })}</>
}

/** 错误消息使用告警语义，进度与结果不会抢占读屏。 */
function Notice({ value, dismiss }: { value: SyncNotice; dismiss?(): void }): React.JSX.Element {
  const { t } = useTranslation()
  const error = value.type === 'error'
  return <div className={`sync-notice sync-notice-${value.type}`} role={error ? 'alert' : 'status'}>
    {error ? <ShieldAlert size={16} /> : <Info size={16} />}
    <span>{value.message}</span>
    {dismiss && <button type="button" aria-label={t('syncDismiss')} onClick={dismiss}><X size={14} /></button>}
  </div>
}

/** 区分用户请求开启和监听服务实际已就绪。 */
function Listener({ status }: { status: SyncDesktopStatus }): React.JSX.Element {
  const { t } = useTranslation()
  if (status.isLanEnabled) return <span className="sync-row"><Wifi size={14} />{t('syncListening', { port: status.lanPort })}</span>
  if (!status.isLanRequested) return <span className="sync-row"><WifiOff size={14} />{t('syncStopped')}</span>
  return <span className="sync-row"><WifiOff size={14} />{t('syncSuspended')} {status.lanSuspendedReason}</span>
}

interface IdentityProps {
  status: SyncDesktopStatus
  busy: SyncSettingsState['busy']
  controller: SyncSettingsController
}

/** 本地账户可独立初始化；关闭已请求的监听不要求再次创建空间。 */
function Identity(props: IdentityProps): React.JSX.Element {
  const { t } = useTranslation()
  const { status } = props
  return <section className="settings-section">
    <h3><ShieldCheck size={18} />{t('syncIdentity')}</h3>
    <div className="sync-card">
      <dl>
        <dt>{t('syncDeviceId')}</dt><dd><code>{status.deviceId ?? t('syncUninitialized')}</code></dd>
        <dt>{t('syncSpaceId')}</dt><dd><code>{status.syncSpaceId ?? t('syncNotCreated')}</code></dd>
        <dt>{t('syncLifecycle')}</dt><dd>{status.lifecycleState ?? 'IDLE'}</dd>
        <dt>{t('syncListenerLabel')}</dt><dd><Listener status={status} /></dd>
      </dl>
      <IdentityActions {...props} />
    </div>
  </section>
}

/** 初始化中断可继续；监听意图已开启时仍允许关闭。 */
function IdentityActions({ status, controller, busy }: IdentityProps): React.JSX.Element {
  const { t } = useTranslation()
  const needsGenesis = !status.syncSpaceId || status.lifecycleState === 'GENESIS_CAPTURING' ||
    status.lifecycleState === 'PREPARING'
  const unavailable = !status.isLanRequested && (!status.deviceId || !status.syncSpaceId)
  return <div className="sync-row sync-actions">
    {needsGenesis && <button type="button" className="button button-primary" disabled={busy.genesis}
      onClick={() => void controller.activate()}>
      {busy.genesis ? t('syncCreatingSnapshot') : status.syncSpaceId ? t('syncResumeSetup') : t('syncCreateSpace')}
    </button>}
    <button type="button" className="button button-secondary" disabled={busy.lan || unavailable}
      onClick={() => void controller.toggleLan(!status.isLanRequested)}>
      {status.isLanRequested ? t('syncDisableLan') : t('syncEnableLan')}
    </button>
  </div>
}
