import { useTranslation } from 'react-i18next'
import { Laptop, Link2, Radio, RefreshCw, Shield, ShieldCheck, Smartphone, Tablet } from 'lucide-react'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { SyncDesktopStatus, SyncPeerCandidate, SyncTrustedDeviceSummary } from '../../shared/sync-control'
import type { PublicPairingStatusDto } from '../../shared/sync-pairing-status'
import type { SyncSettingsController, SyncSettingsState } from './syncSettingsState'
import type { SyncPairing } from './useSyncPairing'

interface LanProps {
  status: SyncDesktopStatus
  state: SyncSettingsState
  controller: SyncSettingsController
  pairing: SyncPairing
}

/** 广播只提供地址；使用 TLS 验证的精确设备和端点，且必须仍在当前空间受信任。 */
function verifiedDevice(peer: SyncPeerCandidate, { status, state }: LanProps) {
  const identity = peer.verified
  if (!identity) return
  return state.devices?.find(item => item.syncSpaceId === status.syncSpaceId &&
    item.deviceId === identity.deviceId && item.trustState === 'TRUSTED')
}

/** 手动探测可直接连接已配对地址；只有新握手要求本机监听已就绪。 */
export function SyncLanSettings(props: LanProps): React.JSX.Element {
  const { t } = useTranslation()
  const { state, status, controller } = props
  const scanning = !!state.busy.scan
  const canProbe = !!status.syncSpaceId && !!status.deviceId && status.lifecycleState !== 'PAUSED'
  return <>
    <section className="settings-section">
      <div className="sync-row">
        <h3 className="sync-grow"><Radio size={18} />{t('syncNearby')}</h3>
        <button type="button" className="button button-primary" disabled={scanning} onClick={() => void controller.scan()}>
          <RefreshCw size={13} className={scanning ? 'spin' : ''} />
          {scanning ? t('syncScanning') : t('syncScan')}
        </button>
      </div>
      {state.peers.length === 0 && <div className="sync-empty">
        {scanning ? t('syncDiscovering') : t('syncNoPeers')}
      </div>}
      {state.peers.map(peer => <Peer key={peer.endpointId} peer={peer} context={props}
        canPair={canProbe && !!status.isLanEnabled} />)}
    </section>
    <ManualConnection controller={controller} disabled={!canProbe || !!state.busy.transfer} />
    {state.devices && <TrustedDevices devices={state.devices} controller={controller} revoking={!!state.busy.revoke} />}
  </>
}

/** 可信端点停用时明确说明，不按 ID 片段猜测，也不误发起配对。 */
function Peer({ peer, context, canPair }: { peer: SyncPeerCandidate; context: LanProps; canPair: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const { status, state, controller, pairing } = context
  const trusted = verifiedDevice(peer, context)
  const endpoint = status.endpoints.find(item => item.syncSpaceId === status.syncSpaceId &&
    item.kind === 'LAN' && item.endpointId === peer.verified?.endpointId)
  return <div className="sync-row sync-card">
    <PeerIdentity peer={peer} trusted={trusted} />
    {trusted ?
      <button type="button" className="button button-secondary" disabled={!endpoint?.enabled || !!state.busy.transfer}
        onClick={() => endpoint && void controller.sync(endpoint.endpointId)}>
        {endpoint?.enabled ? t('syncEndpointNow') : t('syncUnavailable')}
      </button> :
      <button type="button" className="button button-primary" disabled={!canPair || !!pairing.busy}
        title={canPair ? undefined : t('syncPairPrerequisite')} onClick={() => void pairing.initiate(peer)}>
        {t('syncPair')}
      </button>}
  </div>
}

/** 匿名广播只展示发现标识，不能冒充公钥核验过的设备。 */
function PeerIdentity({ peer, trusted }: {
  peer: SyncPeerCandidate; trusted?: SyncTrustedDeviceSummary
}): React.JSX.Element {
  const { t } = useTranslation()
  return <div className="sync-grow">
    <strong>{trusted?.displayName ?? peer.displayName}</strong> {trusted && <span>{t('syncTrusted')}</span>}
    <div className="sync-meta">{t('syncAddress')} {peer.host}:{peer.port}
      {trusted ? <> · {t('syncDeviceId')} {trusted.deviceId}</> : <> · {t('syncDiscoveryId')} {peer.deviceId}</>}
    </div>
  </div>
}

/** 仅保存输入中的地址，成功连接后清空。 */
function ManualConnection({ controller, disabled }: { controller: SyncSettingsController; disabled: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const [address, setAddress] = useState('')
  return <section className="settings-section">
    <h3><Link2 size={18} />{t('syncManualTitle')}</h3>
    <div className="sync-row">
      <input type="text" className="input sync-grow" aria-label={t('syncManualAddress')} disabled={disabled}
        placeholder={t('syncManualHint')}
        value={address} onChange={event => setAddress(event.target.value)} />
      <button type="button" className="button button-secondary" disabled={disabled || !address.trim()}
        onClick={() => void controller.manual(address, () => setAddress(''))}>{t('syncConnect')}</button>
    </div>
  </section>
}

/** 设备类型只影响图标，不参与身份判定。 */
function PlatformIcon({ platform }: { platform: string }): React.JSX.Element {
  if (/tablet/i.test(platform)) return <Tablet size={16} />
  if (/android|phone/i.test(platform)) return <Smartphone size={16} />
  return <Laptop size={16} />
}

/** 设备列表保留撤销记录，临时信任不计入已授权数量。 */
function TrustedDevices({ devices, controller, revoking }: {
  devices: SyncTrustedDeviceSummary[]; controller: SyncSettingsController; revoking: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const count = devices.filter(device => device.trustState === 'TRUSTED').length
  const labels = { TRUSTED: t('syncTrusted'), PROVISIONAL: t('syncProvisional'), REVOKED: t('syncRevoked') }
  // 只在用户明确确认后提交撤销。
  function confirmRevoke(device: SyncTrustedDeviceSummary): void {
    if (window.confirm(t('syncConfirmRevoke', { name: device.displayName }))) {
      void controller.revoke(device.deviceId)
    }
  }
  return <section className="settings-section">
    <h3><Shield size={18} />{t('syncTrustedTitle', { total: count })}</h3>
    {!devices.length && <div className="sync-empty">{t('syncNoDevices')}</div>}
    {devices.map(device => <div key={device.id} className="sync-row sync-card">
      <div className="sync-grow">
        <div className="sync-row">
          <PlatformIcon platform={device.platform} /><strong>{device.displayName}</strong>
          <span>[{device.platform}] {labels[device.trustState]} {device.isOwner && '· OWNER'}</span>
        </div>
        <div className="sync-meta">{t('syncFingerprint')} <code>{device.fingerprint}</code></div>
        <div className="sync-meta">{t('syncPairedAt')} {new Date(device.pairedAt).toLocaleString()}</div>
      </div>
      {device.canRevoke && <button type="button" className="button button-danger" disabled={revoking}
        onClick={() => confirmRevoke(device)}>{t('syncRevoke')}</button>}
    </div>)}
  </section>
}

/** 根据握手角色展示双方指纹，验证码始终来自当前公开会话。 */
function Fingerprints({ session }: { session: PublicPairingStatusDto }): React.JSX.Element {
  const { t } = useTranslation()
  const initiator = session.role === 'INITIATOR'
  return <>
    <ShieldCheck size={36} />
    <h3>{t('syncVerifyCode')}</h3>
    <p>{t('syncVerifyHint')}</p>
    <code className="sync-sas">{session.sas}</code>
    <div>{t('syncPeer')} {session.peerDisplayName} ({session.peerPlatform})</div>
    <div>{t('syncPeerFingerprint')} <code>{initiator ? session.responderFingerprint : session.initiatorFingerprint}</code></div>
    <div>{t('syncLocalFingerprint')} <code>{initiator ? session.initiatorFingerprint : session.responderFingerprint}</code></div>
  </>
}

/** 握手失败在弹窗内说明；对端确认未完成时保留取消、重试入口。 */
export function SyncPairingDialog({ session, pairing }: {
  session: PublicPairingStatusDto; pairing: SyncPairing
}): React.JSX.Element {
  const { t } = useTranslation()
  const waiting = session.status === 'WAITING_PEER'
  const error = session.failureMessage
  // 设置页切换动画会改变 fixed 的定位父级；验证码必须始终位于可视区域。
  return createPortal(<div className="sync-settings-pane sync-pairing-backdrop">
    <div className="sync-pairing-dialog" role="dialog" aria-modal="true" aria-label={t('syncPairing')}>
      {waiting ? <>
        <h3>{t('syncWaitPeer')}</h3>
        <div>{t('syncPeer')} {session.peerDisplayName} ({session.peerPlatform})</div>
        <div>{t('syncDeviceId')} <code>{session.peerDeviceId}</code></div>
        {!error && <p>{t('syncWaitReceipt')}</p>}
      </> : <Fingerprints session={session} />}
      {error && <p role="alert">{error}</p>}
      <div className="sync-row">
        <button type="button" className="button button-secondary sync-grow" disabled={pairing.busy === 'cancel'}
          onClick={pairing.cancel}>{waiting ? t('syncCancel') : t('syncMismatch')}</button>
        <button type="button" className="button button-primary sync-grow" disabled={!!pairing.busy}
          onClick={pairing.confirm}>{waiting ? t('syncRetryConfirm') : t('syncMatch')}</button>
      </div>
    </div>
  </div>, document.body)
}
