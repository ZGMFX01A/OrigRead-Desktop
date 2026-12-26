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
  const { state, status, controller } = props
  const scanning = !!state.busy.scan
  const canProbe = !!status.syncSpaceId && !!status.deviceId && status.lifecycleState !== 'PAUSED'
  return <>
    <section className="settings-section">
      <div className="sync-row">
        <h3 className="sync-grow"><Radio size={18} />附近局域网设备</h3>
        <button type="button" className="button button-primary" disabled={scanning} onClick={() => void controller.scan()}>
          <RefreshCw size={13} className={scanning ? 'spin' : ''} />
          {scanning ? '扫描中...' : '扫描附近设备'}
        </button>
      </div>
      {state.peers.length === 0 && <div className="sync-empty">
        {scanning ? '正在通过 mDNS/DNS-SD 搜索附近设备...' : '暂未发现附近局域网节点，请确认两端处于同一局域网并已开启局域网同步'}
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
  const { status, state, controller, pairing } = context
  const trusted = verifiedDevice(peer, context)
  const endpoint = status.endpoints.find(item => item.syncSpaceId === status.syncSpaceId &&
    item.kind === 'LAN' && item.endpointId === peer.verified?.endpointId)
  return <div className="sync-row sync-card">
    <PeerIdentity peer={peer} trusted={trusted} />
    {trusted ?
      <button type="button" className="button button-secondary" disabled={!endpoint?.enabled || !!state.busy.transfer}
        onClick={() => endpoint && void controller.sync(endpoint.endpointId)}>
        {endpoint?.enabled ? '立即同步' : '端点不可用'}
      </button> :
      <button type="button" className="button button-primary" disabled={!canPair || !!pairing.busy}
        title={canPair ? undefined : '请先初始化本机并开启局域网同步'} onClick={() => void pairing.initiate(peer)}>
        发起配对
      </button>}
  </div>
}

/** 匿名广播只展示发现标识，不能冒充公钥核验过的设备。 */
function PeerIdentity({ peer, trusted }: {
  peer: SyncPeerCandidate; trusted?: SyncTrustedDeviceSummary
}): React.JSX.Element {
  return <div className="sync-grow">
    <strong>{trusted?.displayName ?? peer.displayName}</strong> {trusted && <span>已信任</span>}
    <div className="sync-meta">地址: {peer.host}:{peer.port}
      {trusted ? ` · 设备 ID: ${trusted.deviceId}` : ` · 发现 ID: ${peer.deviceId}`}
    </div>
  </div>
}

/** 仅保存输入中的地址，成功连接后清空。 */
function ManualConnection({ controller, disabled }: { controller: SyncSettingsController; disabled: boolean }): React.JSX.Element {
  const [address, setAddress] = useState('')
  return <section className="settings-section">
    <h3><Link2 size={18} />手动连接对端 (IP / 域名)</h3>
    <div className="sync-row">
      <input type="text" className="input sync-grow" aria-label="手动连接地址" disabled={disabled}
        placeholder="输入目标主机 (如 192.168.1.15:8787 或 http://192.168.1.15:8787)"
        value={address} onChange={event => setAddress(event.target.value)} />
      <button type="button" className="button button-secondary" disabled={disabled || !address.trim()}
        onClick={() => void controller.manual(address, () => setAddress(''))}>连接</button>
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
  const count = devices.filter(device => device.trustState === 'TRUSTED').length
  const labels = { TRUSTED: '已信任', PROVISIONAL: '待确认', REVOKED: '已撤销' }
  // 只在用户明确确认后提交撤销。
  function confirmRevoke(device: SyncTrustedDeviceSummary): void {
    if (window.confirm(`确定撤销设备“${device.displayName}”的权限？撤销后该设备将无法同步新增数据。`)) {
      void controller.revoke(device.deviceId)
    }
  }
  return <section className="settings-section">
    <h3><Shield size={18} />已受信任设备 ({count})</h3>
    {!devices.length && <div className="sync-empty">尚未配对任何设备。配对后可自动同步变更。</div>}
    {devices.map(device => <div key={device.id} className="sync-row sync-card">
      <div className="sync-grow">
        <div className="sync-row">
          <PlatformIcon platform={device.platform} /><strong>{device.displayName}</strong>
          <span>[{device.platform}] {labels[device.trustState]} {device.isOwner && '· OWNER'}</span>
        </div>
        <div className="sync-meta">指纹: <code>{device.fingerprint}</code></div>
        <div className="sync-meta">配对时间: {new Date(device.pairedAt).toLocaleString()}</div>
      </div>
      {device.canRevoke && <button type="button" className="button button-danger" disabled={revoking}
        onClick={() => confirmRevoke(device)}>撤销权限</button>}
    </div>)}
  </section>
}

/** 根据握手角色展示双方指纹，验证码始终来自当前公开会话。 */
function Fingerprints({ session }: { session: PublicPairingStatusDto }): React.JSX.Element {
  const initiator = session.role === 'INITIATOR'
  return <>
    <ShieldCheck size={36} />
    <h3>确认配对安全代码</h3>
    <p>请核对对方屏幕上的验证码与指纹是否完全一致</p>
    <code className="sync-sas">{session.sas}</code>
    <div>对端设备: {session.peerDisplayName} ({session.peerPlatform})</div>
    <div>对端指纹: <code>{initiator ? session.responderFingerprint : session.initiatorFingerprint}</code></div>
    <div>本机指纹: <code>{initiator ? session.initiatorFingerprint : session.responderFingerprint}</code></div>
  </>
}

/** 握手失败在弹窗内说明；对端确认未完成时保留取消、重试入口。 */
export function SyncPairingDialog({ session, pairing }: {
  session: PublicPairingStatusDto; pairing: SyncPairing
}): React.JSX.Element {
  const waiting = session.status === 'WAITING_PEER'
  const error = session.failureMessage
  // 设置页切换动画会改变 fixed 的定位父级；验证码必须始终位于可视区域。
  return createPortal(<div className="sync-settings-pane sync-pairing-backdrop">
    <div className="sync-pairing-dialog" role="dialog" aria-modal="true" aria-label="设备配对">
      {waiting ? <>
        <h3>等待对方完成配对确认</h3>
        <div>对端设备: {session.peerDisplayName} ({session.peerPlatform})</div>
        <div>设备 ID: <code>{session.peerDeviceId}</code></div>
        {!error && <p>正在等待对端完成授权并返回签名回执。</p>}
      </> : <Fingerprints session={session} />}
      {error && <p role="alert">{error}</p>}
      <div className="sync-row">
        <button type="button" className="button button-secondary sync-grow" disabled={pairing.busy === 'cancel'}
          onClick={pairing.cancel}>{waiting ? '取消' : '不一致 / 取消'}</button>
        <button type="button" className="button button-primary sync-grow" disabled={!!pairing.busy}
          onClick={pairing.confirm}>{waiting ? '重试确认' : '确认一致'}</button>
      </div>
    </div>
  </div>, document.body)
}
