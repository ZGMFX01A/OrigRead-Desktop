import { useEffect, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import type { WebDavModel } from './useWebDavSettings'
import type { AccountSnapshot } from '../../shared/account'

const date = (time: number) => new Date(time).toLocaleString()

export function WebDavSnapshotList({model,accounts,accountOptions,feedback}: {
  model: WebDavModel
  accounts: AccountSnapshot
  accountOptions: React.ReactNode
  feedback: React.ReactNode
}) {
  const {result, files, selected, run, label, t, closePreview} = model
  const preview = result?.preview
  const [target, setTarget] = useState(() => accounts.accounts.find(a => a.type === 'local' && a.id === accounts.currentAccountId)?.id ??
    accounts.accounts.find(a => a.type === 'local')?.id ?? accounts.currentAccountId)
  const [key, setKey] = useState('')
  const [confirm, setConfirm] = useState('')
  const detail = useRef<HTMLDivElement>(null)
  useEffect(() => {
    detail.current?.scrollIntoView({block:'nearest'})
  }, [confirm, preview, files])
  useEffect(() => { setKey('') }, [preview?.token])
  if (!files) return null
  return <>
        <strong>{label(files.length ? 'snapshots' : 'snapshots_empty')}</strong>
        <div ref={!confirm && !preview ? detail : undefined} className="dav-files">{files.map(f => <div className="dav-file" key={f.name}>
          <div><strong>{label(f.kind)} · {label(f.kind === 'external' ? 'unknown_device' : f.local ? 'this_device' : 'other_device')} · {f.time ? date(f.time) : label('unknown_time')} · {f.size === null ? label('unknown_size') : f.size.toLocaleString() + ' B'}</strong><br/>{f.name}</div>
          <div className="dav-actions">
            <button className="mini-action" onClick={() => {setConfirm(''); void run({type:'inspect',name:f.name})}}>{label('inspect')}</button>
            <button className="icon-button danger" aria-label={label('delete')} onClick={() => {closePreview(); setConfirm(f.name)}}><Trash2 size={15}/></button>
          </div>
        </div>)}</div>
        {confirm ? <div ref={detail} className="dav-box">
          {t('webdav_delete_confirm',{value:confirm})}
          <div className="dav-actions">
            <button className="mini-action" onClick={() => setConfirm('')}>{t('cancel')}</button>
            <button className="mini-action danger" onClick={() => {setConfirm(''); void run({type:'delete',name:confirm})}}>{label('delete')}</button>
          </div>
        </div> : preview && <div ref={detail} className="dav-box setting-control">
          <strong>{selected}</strong>
          {date(preview.createdAtEpochMillis)} · {t('webdav_preview',{version:preview.sourceVersion,feeds:preview.feeds,groups:preview.groups})}
          <label className="dav-actions">{label('restore_target')}<select value={target} onChange={e => setTarget(Number(e.target.value))}>{accountOptions}</select></label>
          {label(accounts.accounts.find(a => a.id === target)?.type === 'local' ? 'warning' : 'restore_remote_warning')}
          {preview.hasEncryptedSecrets && <input type="password" aria-label={t('backupPassword')} placeholder={t('backupPassword')} value={key} onChange={e => setKey(e.target.value)}/>}
          <div className="dav-actions">
            <button className="mini-action" disabled={preview.hasEncryptedSecrets && !key} onClick={() => run({type:'restore',token:preview.token,account:target,password:key})}>{t('restoreBackup')}</button>
            <button className="mini-action" onClick={closePreview}>{t('cancel')}</button>
          </div>
          {feedback}
        </div>}
  </>
}
