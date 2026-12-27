import { useTranslation } from 'react-i18next'
import { Cloud, RefreshCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import type { SyncEndpointConfig } from '../../shared/sync-control'
import type { SyncSettingsController, SyncSettingsState } from './syncSettingsState'

interface Props {
  space: string
  isOwner: boolean
  endpoints: SyncEndpointConfig[]
  busy: SyncSettingsState['busy']
  controller: SyncSettingsController
}

/** 按当前空间展示服务器；停用端点不能同步，移除仍可中断现有传输。 */
export function SyncServerSettings({ space, endpoints, controller, busy, isOwner }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const servers = endpoints.filter(item => item.kind === 'SERVER' && item.syncSpaceId === space)
  return <section className="settings-section">
    <h3><Cloud size={18} />{t('syncCloudTitle')}</h3>
    {servers.map(server => <div key={server.endpointId}>
      <div className="sync-row">
        <span className="sync-grow">{server.url}</span>
        <button type="button" className="button button-secondary" disabled={!server.enabled || !!busy.transfer || !!busy.remove}
          onClick={() => void controller.sync(server.endpointId)}>
          <RefreshCw size={14} /> {server.enabled ? t('syncEndpointNow') : t('syncDisabled')}
        </button>
        <button type="button" className="button button-secondary" aria-label={t('syncRemoveCloud')} disabled={!!busy.remove}
          onClick={() => void controller.remove(server.endpointId)}><Trash2 size={15} /></button>
      </div>
      {server.lastError && <p role="alert">{server.lastError}</p>}
    </div>)}
    <ServerForm space={space} busy={busy} controller={controller} isOwner={isOwner} />
  </section>
}

/** 令牌提交时即从输入框移除，失败也不保存；协议和反向代理路径由状态层原样提交。 */
function ServerForm({ space, busy, controller, isOwner }: Omit<Props, 'endpoints'>): React.JSX.Element {
  const { t } = useTranslation()
  const [url, setUrl] = useState('')
  const [setup, setSetup] = useState('')
  const [proxy, setProxy] = useState('')
  const disabled = !!busy.transfer || !!busy.remove

  // 端点落库后清空已使用的地址；验证或初始化失败时允许直接修改。
  function submit(): void {
    setSetup('')
    setProxy('')
    void controller.connect({ space, url, setup: isOwner ? setup : '', proxy }, () => setUrl(''))
  }

  return <>
    <input className="input" type="url" aria-label={t('syncServerAddress')} placeholder={t('syncServerHint')}
      value={url} disabled={disabled} onChange={event => setUrl(event.target.value)} />
    {/^http:\/\//i.test(url.trim()) && <span>{t('syncHttpWarning')}</span>}
    {isOwner && <input className="input" type="password" autoComplete="off" aria-label={t('syncSetupToken')}
      placeholder={t('syncSetupHint')} value={setup} disabled={disabled} onChange={event => setSetup(event.target.value)} />}
    <details className="sync-proxy">
      <summary>{t('syncProxyOptional')}</summary>
      <input className="input" type="password" autoComplete="off" aria-label={t('syncProxyToken')}
        placeholder={t('syncProxyHint')} value={proxy} disabled={disabled} onChange={event => setProxy(event.target.value)} />
    </details>
    {isOwner && setup.trim() && proxy.trim() && <p>{t('syncTokenPolicy')}</p>}
    <div className="sync-row">
      <span className="sync-grow">{isOwner ? t('syncOwnerHint')
        : t('syncMemberHint')}</span>
      <button type="button" className="button button-primary" disabled={!url.trim() || disabled} onClick={submit}>
        {t('syncConnectAndSync')}
      </button>
    </div>
  </>
}
