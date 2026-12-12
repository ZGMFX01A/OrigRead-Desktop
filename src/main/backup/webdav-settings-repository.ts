import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DavConnection, DavResult, DavSettings } from '../../shared/webdav'
import type { SecretStore } from '../security/secret-store'
import { backupCorruptFileAndThrow, writeAtomicTextFile } from '../storage/atomic-json-file'
import { directory } from './webdav-client'

const secretKey = 'webdav_backup_password'
const reset = { success: undefined, failure: undefined, baseline: undefined, waiting: undefined }
type State = DavSettings & { id: string; baseline?: string }

function load(file: string): State {
  if (!existsSync(file)) return {
    id: randomBytes(4).toString('hex'), url: '', username: '', account: null,
    verified: false, automatic: false, pending: false, unmetered: false, retention: 10
  }
  const raw = readFileSync(file, 'utf8')
  try {
    const s: State = JSON.parse(raw)
    if (typeof s.id !== 'string' || !/^[0-9a-f]{8}$/.test(s.id) ||
        !Number.isInteger(s.retention) || s.retention < 1 || s.retention > 50 ||
        typeof s.url !== 'string' || typeof s.username !== 'string' ||
        (s.account !== null && !Number.isSafeInteger(s.account)) ||
        [s.verified,s.automatic,s.unmetered,s.pending].some(v => typeof v !== 'boolean')) {
      throw new Error('WebDAV 配置无效')
    }
    if (s.url) directory(s.url)
    return s
  } catch (error) {
    backupCorruptFileAndThrow(file, 'WebDAV 配置', error)
  }
}

export class WebDavSettingsRepository {
  private readonly file: string
  private current: State

  constructor(root: string, private readonly secrets: SecretStore, private readonly changed?: (settings: DavSettings) => void) {
    this.file = join(root, 'webdav.json')
    this.current = load(this.file)
  }

  get state(): Readonly<State> { return this.current }

  private settings(): DavSettings {
    const { id, baseline, ...settings } = this.current
    return settings
  }

  status(): DavResult {
    const settings = this.settings()
    try { return {settings, password: this.password() ? 'saved' : 'missing'} }
    catch { return {settings, password: 'unreadable'} }
  }

  password(): string {
    if (!this.current.url) return ''
    const raw = this.secrets.get(secretKey)
    if (!raw) return ''
    const saved = JSON.parse(raw)
    return saved.origin === directory(this.current.url).origin && saved.username === this.current.username ? saved.password : ''
  }

  // The secret store and settings file are both synchronous. Roll back the
  // opaque snapshot before yielding to another writer if the second write fails.
  save(patch: Partial<State>, secret?: string | null) {
    const next = {...this.current, ...patch}
    if (!next.pending || !next.verified) next.waiting = undefined
    const before = secret !== undefined ? this.secrets.snapshot() : undefined
    if (secret === null) this.secrets.delete(secretKey)
    else if (secret !== undefined) this.secrets.put(secretKey, secret)
    try {
      writeAtomicTextFile(this.file, JSON.stringify(next), 0o600)
    } catch (error) {
      if (before) {
        try { this.secrets.restoreSnapshot(before) }
        catch (rollback) { throw new AggregateError([error, rollback], '保存 WebDAV 配置失败，凭据回滚失败，请重新设置连接') }
      }
      throw error
    }
    this.current = next
    this.changed?.(this.settings())
  }

  connect(connection: DavConnection, password: string) {
    const url = directory(connection.url)
    const username = connection.username.trim()
    if (!username || username.includes(':')) throw new Error('请检查 WebDAV 用户名')
    const s = this.current
    const reuse = !password.trim()
    let previous = ''
    try { previous = this.password() }
    catch (error) { if (reuse) throw error }
    if (reuse && (!previous || username !== s.username || directory(s.url).origin !== url.origin)) {
      throw new Error('请重新输入应用密码')
    }
    const changed = s.url !== url.href || s.username !== username || s.account !== connection.account || (!reuse && previous !== password)
    this.save({url: url.href, username, account: connection.account, verified: false, ...(changed ? reset : {})},
      reuse ? undefined : JSON.stringify({origin: url.origin, username, password}))
  }

  verified(url: string, writable: boolean) {
    this.save({...(url !== this.current.url ? reset : {}), url, verified: writable, failure: undefined})
  }

  clear() {
    this.save({...reset, url: '', username: '', verified: false, automatic: false, pending: false}, null)
  }
}
