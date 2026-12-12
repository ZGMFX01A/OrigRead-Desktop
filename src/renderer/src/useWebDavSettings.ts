import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AccountSnapshot } from '../../shared/account'
import type { DavAction, DavConnection, DavResult, DavSettings, Snapshot } from '../../shared/webdav'

function release(token: string) {
  void window.origread.webdav({type:'cancelPreview',token}).catch(error => console.warn('WebDAV preview release failed', error))
}

export function useWebDavSettings(onRestored?: () => void) {
  const {t} = useTranslation()
  const label = (key: string) => t('webdav_' + key)
  const [result, setResult] = useState<DavResult>()
  const [accounts, setAccounts] = useState<AccountSnapshot>()
  const [draft, setDraft] = useState<DavConnection>({url:'',username:'',account:null})
  const [password, setPassword] = useState('')
  const [files, setFiles] = useState<Snapshot[]>()
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  const mounted = useRef(false)
  const previewToken = useRef<string | undefined>(undefined)
  function closePreview() {
    if (previewToken.current) release(previewToken.current)
    previewToken.current = undefined
    setResult(old => old && {...old,preview:undefined})
    setError('')
  }

  useEffect(() => {
    mounted.current = true
    let active = true
    let latest: DavSettings | undefined
    let unsubscribe: (() => void) | undefined
    async function load() {
      unsubscribe = window.origread.onWebDavChanged(settings => {
        latest = settings
        setResult(old => old && {...old,settings})
      })
      const [r,a] = await Promise.all([window.origread.webdav({type:'status'}),window.origread.getAccounts()])
      if (!active) return
      setAccounts(a)
      const settings = latest ?? r.settings
      setResult({...r,settings})
      setDraft({url:settings.url,username:settings.username,account:settings.account})
    }
    void load().catch(e => setError(String(e)))
    return () => {
      active = false
      mounted.current = false
      unsubscribe?.()
      if (previewToken.current) release(previewToken.current)
    }
  }, [])

  async function run(action: DavAction) {
    setBusy(true)
    setNotice('')
    setError('')
    if (action.type !== 'restore') closePreview()
    try {
      const r = await window.origread.webdav(action)
      if (!mounted.current) {
        if (r.preview) release(r.preview.token)
        return
      }
      if (r.preview) previewToken.current = r.preview.token
      if (r.restored) previewToken.current = undefined
      // A newer status event can arrive while the IPC handler refreshes other services.
      setResult(old => ({
        ...r, settings: old?.settings ?? r.settings,
        preview: action.type === 'restore' && r.error ? old?.preview : r.preview
      }))
      if (['test','create','clear'].includes(action.type)) {
        setFiles(undefined)
        if (!r.error) {
          setDraft({url:r.settings.url,username:r.settings.username,account:r.settings.account})
          setPassword('')
        }
      }
      if (r.error) { setError(r.error); return }
      if (r.message) setNotice(label(r.message))
      if (r.snapshots) setFiles(r.snapshots)
      if (action.type === 'upload') setFiles(undefined)
      if (action.type === 'delete') setFiles(old => old?.filter(f => f.name !== action.name))
      if (action.type === 'inspect') setSelected(action.name)
      if (r.warning) setError(r.warning)
      if (r.restored) {
        setNotice(t('restoreSuccess',{feeds:r.restored.feedsAdded,updated:r.restored.feedsUpdated}))
        onRestored?.()
      }
    } catch (e) { setError(String(e)) }
    finally { setBusy(false) }
  }

  function change(patch: Partial<DavConnection>) {
    setDraft({...draft,...patch})
    closePreview()
    setNotice('')
  }

  return {result, accounts, draft, password, setPassword, change, files, selected, busy,
    notice, error, run, closePreview, label, t}
}

export type WebDavModel = ReturnType<typeof useWebDavSettings>
