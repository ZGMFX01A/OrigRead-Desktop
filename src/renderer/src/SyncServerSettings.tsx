import { Cloud, RefreshCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import type { SyncEndpointConfig } from '../../shared/sync-control'
import type { SyncSettingsController, SyncSettingsState } from './syncSettingsState'

interface Props {
  space: string
  endpoints: SyncEndpointConfig[]
  busy: SyncSettingsState['busy']
  controller: SyncSettingsController
}

/** 按当前空间展示服务器；停用端点不能同步，移除仍可中断现有传输。 */
export function SyncServerSettings({ space, endpoints, controller, busy }: Props): React.JSX.Element {
  const servers = endpoints.filter(item => item.kind === 'SERVER' && item.syncSpaceId === space)
  return <section className="settings-section">
    <h3><Cloud size={18} />云同步</h3>
    {servers.map(server => <div key={server.endpointId}>
      <div className="sync-row">
        <span className="sync-grow">{server.url}</span>
        <button type="button" className="button button-secondary" disabled={!server.enabled || !!busy.transfer || !!busy.remove}
          onClick={() => void controller.sync(server.endpointId)}>
          <RefreshCw size={14} /> {server.enabled ? '立即同步' : '已停用'}
        </button>
        <button type="button" className="button button-secondary" aria-label="移除云端连接" disabled={!!busy.remove}
          onClick={() => void controller.remove(server.endpointId)}><Trash2 size={15} /></button>
      </div>
      {server.lastError && <p role="alert">{server.lastError}</p>}
    </div>)}
    <ServerForm space={space} busy={busy} controller={controller} />
  </section>
}

/** 令牌提交时即从输入框移除，失败也不保存；协议和反向代理路径由状态层原样提交。 */
function ServerForm({ space, busy, controller }: Omit<Props, 'endpoints'>): React.JSX.Element {
  const [url, setUrl] = useState('')
  const [setup, setSetup] = useState('')
  const disabled = !!busy.transfer || !!busy.remove

  // 端点落库后清空已使用的地址；验证或初始化失败时允许直接修改。
  function submit(): void {
    setSetup('')
    void controller.connect({ space, url, setup }, () => setUrl(''))
  }

  return <>
    <input className="input" type="url" aria-label="同步服务器地址" placeholder="http://192.168.1.10:18787 或 https://sync.example.org"
      value={url} disabled={disabled} onChange={event => setUrl(event.target.value)} />
    {/^http:\/\//i.test(url.trim()) && <span>HTTP 不加密同步内容。公网建议使用 HTTPS。</span>}
    <input className="input" type="password" autoComplete="off" aria-label="服务器初始化令牌"
      placeholder="初始化令牌（已有空间请留空）" value={setup} disabled={disabled} onChange={event => setSetup(event.target.value)} />
    <div className="sync-row">
      <span className="sync-grow">首次连接由空间创建者初始化。其他设备先配对，再填写相同地址。</span>
      <button type="button" className="button button-primary" disabled={!url.trim() || disabled} onClick={submit}>
        连接并同步
      </button>
    </div>
  </>
}
