import { Cloud, RefreshCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { cloudServerUrl, type SyncEndpointConfig } from '../../shared/sync-control'

interface Props {
  space: string
  endpoints: SyncEndpointConfig[]
  refresh(): Promise<void>
  sync(id: string): Promise<void>
  busy: boolean
}

/** 云端与 LAN 共用当前空间和同步入口，设置令牌只在初始化请求期间存在。 */
export function SyncServerSettings({ space, endpoints, refresh, sync, busy }: Props): React.JSX.Element {
  const [url, setUrl] = useState('')
  const [setup, setSetup] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const servers = endpoints.filter(item => item.kind === 'SERVER')
  const disabled = busy || saving

  /** 底层会校验当前账户，并在首次连接时提交本机公开签名根。 */
  async function save(): Promise<void> {
    setSaving(true)
    setError('')
    try {
      const address = cloudServerUrl(url)
      const endpoint = await window.origread.configureSyncEndpoint({
        syncSpaceId: space, kind: 'SERVER', displayName: new URL(address).host, url: address,
        setupToken: setup.trim() || undefined
      })
      setUrl('')
      await refresh()
      await sync(endpoint.endpointId)
    } catch (failure) {
      // 不持久化设置令牌，向用户展示主进程返回的失败原因。
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally { setSetup(''); setSaving(false) }
  }

  /** 移除本机端点，不删除远端空间或其他设备。 */
  async function remove(id: string): Promise<void> {
    try { await window.origread.removeSyncEndpoint(id); await refresh() }
    catch (failure) {
      // 删除失败时保留列表项以便重新操作。
      setError(String(failure))
    }
  }

  return <section className="settings-section" style={{ marginBottom: 24, display: 'grid', gap: 12 }}>
    <h3 style={{ fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}><Cloud size={18} />云同步</h3>
    {servers.map(server => <div key={server.endpointId}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ flex: 1, overflowWrap: 'anywhere' }}>{server.url}</span>
        <button className="button button-secondary" disabled={disabled} onClick={() => void sync(server.endpointId)}>
          <RefreshCw size={14} /> 立即同步
        </button>
        <button className="button button-secondary" aria-label="移除云端连接" disabled={disabled}
          onClick={() => void remove(server.endpointId)}><Trash2 size={15} /></button>
      </div>
      {server.lastError && <p role="alert">{server.lastError}</p>}
    </div>)}
    <input className="input" type="url" aria-label="同步服务器地址" placeholder="http://192.168.1.10:18787 或 https://sync.example.org"
      value={url} disabled={disabled} onChange={event => setUrl(event.target.value)} />
    {/^http:\/\//i.test(url.trim()) && <span style={{ fontSize: 13 }}>
      HTTP 不加密同步内容。公网建议使用 HTTPS。
    </span>}
    <input className="input" type="password" autoComplete="off" aria-label="服务器初始化令牌"
      placeholder="初始化令牌（已有空间请留空）" value={setup} disabled={disabled} onChange={event => setSetup(event.target.value)} />
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
      <span style={{ flex: 1, fontSize: 13 }}>首次连接由空间创建者初始化。其他设备先配对，再填写相同地址。</span>
      <button className="button button-primary" disabled={!url.trim() || disabled} onClick={() => void save()}>
        {saving ? '正在连接…' : '连接并同步'}
      </button>
    </div>
    {error && <span role="alert" style={{ color: 'var(--color-error, #b3261e)' }}>{error}</span>}
  </section>
}
