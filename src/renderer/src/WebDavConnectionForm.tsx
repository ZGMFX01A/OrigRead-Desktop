import { useState } from 'react'
import type { WebDavModel } from './useWebDavSettings'

export function WebDavConnectionForm({model, dirty, accountOptions}: {
  model: WebDavModel
  dirty: boolean
  accountOptions: React.ReactNode
}) {
  const {result, accounts, draft, password, setPassword, run, label, t} = model
  const [clearing, setClearing] = useState(false)
  if (!result || !accounts) return null
  const s = result.settings
  const missing = draft.account !== null && !accounts.accounts.some(a => a.id === draft.account)
  function change(patch: Partial<typeof draft>) {
    setClearing(false)
    model.change(patch)
  }
  return <>
      <div className="dav-fields setting-control">
        <label>{label('url')}<input type="url" value={draft.url} spellCheck={false} placeholder="https://dav.jianguoyun.com/dav/OrigRead/" onChange={e => change({url:e.target.value})}/></label>
        <label>{label('bound_account')}<select value={draft.account ?? ''} onChange={e => change({account:Number(e.target.value) || null})}>
          <option value="">{label('account_default')}</option>
          {missing && <option value={draft.account!}>{label('bound_account_deleted')}</option>}
          {accountOptions}
        </select></label>
        <label>{label('username')}<input autoComplete="off" value={draft.username} onChange={e => change({username:e.target.value})}/></label>
        <label>{label('app_password')}<input type="password" autoComplete="new-password" value={password} onChange={e => {change({});setPassword(e.target.value)}}/></label>
      </div>
      {result.password !== 'missing' && <span>{label(result.password === 'saved' ? 'password_saved' : 'password_unreadable')}</span>}
      <div className="dav-actions">
        <button className="mini-action" disabled={!draft.url.trim() || !draft.username.trim() || missing} onClick={() => run({type:'test',connection:draft,password})}>{label('test')}</button>
        {result.message === 'directory_missing' && !dirty && <button className="mini-action" onClick={() => run({type:'create',connection:draft,password})}>{label('create_directory')}</button>}
        {s.url && <button className="mini-action danger" onClick={() => setClearing(true)}>{label('clear')}</button>}
        {dirty && s.url && <span>{label('save_changes')}</span>}
      </div>
      {clearing && <div className="dav-box">
        {label('clear_confirm')}
        <div className="dav-actions">
          <button className="mini-action" onClick={() => setClearing(false)}>{t('cancel')}</button>
          <button className="mini-action danger" onClick={() => {setClearing(false); void run({type:'clear'})}}>{label('clear')}</button>
        </div>
      </div>}
  </>
}
