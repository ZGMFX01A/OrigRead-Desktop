import { CloudUpload, FolderOpen, RefreshCw } from 'lucide-react'
import { accountTypeLabelKey } from './account-type-label'
import { useWebDavSettings } from './useWebDavSettings'
import { WebDavConnectionForm } from './WebDavConnectionForm'
import { WebDavSnapshotList } from './WebDavSnapshotList'
import './webdav.css'

const date = (time: number) => new Date(time).toLocaleString()

export function WebDavSettings({onRestored}: {onRestored?: () => void}) {
  const model = useWebDavSettings(onRestored)
  const {result,accounts,draft,password,busy,notice,error,files,run,label,t} = model
  const s = result?.settings
  if (!s || !accounts) return <div className="settings-banner">{error || label('working')}</div>
  const dirty = draft.url !== s.url || draft.username !== s.username || draft.account !== s.account || !!password
  const ready = !dirty && !!s.url && result.password === 'saved'
  const accountOptions = accounts.accounts.map(a => <option key={a.id} value={a.id}>{a.name} · {t(accountTypeLabelKey(a.type))}</option>)
  const options = {type:'options', automatic:s.automatic, unmetered:s.unmetered, retention:s.retention} as const
  const feedback = <div role="status" className={error ? 'dav-error' : ''}>{busy ? label('working') : error || notice}</div>
  return <>
    <div className="settings-banner"><strong>{label('privacy_title')}</strong><span>{label('privacy_desc')}</span></div>
    <fieldset disabled={busy} className="dav-settings" aria-busy={busy}>
      <WebDavConnectionForm model={model} dirty={dirty} accountOptions={accountOptions}/>
      {(!result.preview || dirty) && feedback}
      {ready && !s.verified && !notice && !error && <span>{label('test_write_first')}</span>}
      {!s.url && s.failure && <span className="dav-error">{s.failure.message}</span>}
      {s.url && <>
        <div className="dav-box">
          <strong>{s.success ? t('webdav_last_success',{value:date(s.success.time),detail:label(s.success.kind)}) : label('never')}</strong>
          {s.failure && <div className="dav-actions dav-error">
            {t('webdav_last_error',{value:date(s.failure.time),detail:s.failure.message})}
            <button className="mini-action" onClick={() => run({type:'dismiss'})}>{label('dismiss_error')}</button>
          </div>}
          <div className="dav-actions">
            <button className="mini-action" disabled={!ready || !s.verified} onClick={() => run({type:'upload'})}><CloudUpload size={14}/>{label('now')}</button>
            <button className="mini-action" disabled={!ready} onClick={() => run({type:'list'})}>{files ? <RefreshCw size={14}/> : <FolderOpen size={14}/>}{label(files ? 'refresh' : 'manage')}</button>
          </div>
        </div>
        <label className="dav-check"><input type="checkbox" checked={s.automatic} disabled={!s.automatic && (!ready || !s.verified)} onChange={e => run({...options,automatic:e.target.checked})}/>{label('auto_enabled')}</label>
        {s.automatic && <>
          <span>{label('auto_debounce')} {s.pending && label(s.waiting ?? 'pending')}</span>
          <label className="dav-check"><input type="checkbox" checked={s.unmetered} disabled={!ready || !s.verified} onChange={e => run({...options,unmetered:e.target.checked})}/>{label('auto_wifi_only')}</label>
          <label className="dav-actions setting-control">{label('retention')}
            <select disabled={!ready || !s.verified} value={s.retention} onChange={e => run({...options,retention:Number(e.target.value)})}>
              {Array.from({length:50},(_,i) => <option key={i}>{i+1}</option>)}
            </select>
            {t('webdav_auto_retention',{value:s.retention})}
          </label>
        </>}
      </>}
      {ready && files && <WebDavSnapshotList model={model} accounts={accounts} accountOptions={accountOptions} feedback={feedback}/>}
    </fieldset>
  </>
}
