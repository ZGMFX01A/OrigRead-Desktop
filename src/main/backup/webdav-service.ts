import type { DatabaseSync } from 'node:sqlite'
import type { DavAction, DavResult, DavSettings } from '../../shared/webdav'
import type { SecretStore } from '../security/secret-store'
import type { AccountRepository } from '../accounts/account-repository'
import type { ConfigurationBackupService } from './configuration-backup-service'
import { WebDavSettingsRepository } from './webdav-settings-repository'
import { WebDavAutoScheduler } from './webdav-auto-scheduler'
import { ConfigurationChanges } from './webdav-changes'
import { DavError } from './webdav-client'
import type { networkCost } from './webdav-network'
import { WebDavTransfers, invalidatesConnection } from './webdav-transfers'

interface Options {
  changed?: (settings: DavSettings) => void
  cost?: typeof networkCost
  send?: typeof fetch
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'WebDAV 操作失败'
}

// One queue orders user actions, configuration notifications and scheduled uploads.
// A change arriving during a PUT is handled after that upload acknowledges its content.
export class WebDavService {
  private readonly repo: WebDavSettingsRepository
  private readonly transfers: WebDavTransfers
  private readonly scheduler: WebDavAutoScheduler
  private readonly changes: ConfigurationChanges
  private queue = Promise.resolve()

  constructor(
    root: string, db: DatabaseSync, secrets: SecretStore,
    private readonly accounts: AccountRepository,
    backup: (account: number) => ConfigurationBackupService,
    online: () => boolean, options: Options = {}
  ) {
    this.repo = new WebDavSettingsRepository(root, secrets, options.changed)
    this.transfers = new WebDavTransfers(this.repo, accounts, backup, options.send)
    this.scheduler = new WebDavAutoScheduler(this.repo, online, job => this.background(job), async () => {
      try { await this.transfers.upload('auto') }
      catch (error) {
        this.recordError(error, true)
        throw error
      }
    }, options.cost)
    this.changes = new ConfigurationChanges(db, () => {
      if (this.repo.state.automatic) this.background(async () => this.scheduler.schedule())
    })
    if (this.repo.state.pending) this.scheduler.schedule()
  }

  configurationChanged() { this.changes.changed() }

  stop() {
    this.changes.stop()
    this.scheduler.stop()
    this.transfers.stop()
  }

  private serial<T>(work: () => Promise<T>) {
    const result = this.queue.then(work)
    this.queue = result.then(() => {}, () => {})
    return result
  }

  private background(work: () => Promise<void>) {
    void this.serial(work).catch(error => console.warn('WebDAV 自动备份任务失败', errorText(error)))
  }

  private recordError(error: unknown, upload: boolean) {
    const invalidate = this.repo.state.verified && invalidatesConnection(error)
    if (invalidate || upload) this.repo.save({
      ...(invalidate ? {verified:false} : {}),
      ...(upload ? {failure:{time:Date.now(), message:errorText(error)}, waiting:undefined} : {})
    })
  }

  run(action: DavAction): Promise<DavResult> {
    if (action.type === 'status') return Promise.resolve(this.repo.status())
    return this.serial(async () => {
      try {
        const result = await this.execute(action)
        return {...this.repo.status(), ...result}
      } catch (error) {
        this.recordError(error, action.type === 'upload')
        return {...this.repo.status(), error:errorText(error)}
      }
    })
  }

  private async connect(action: Extract<DavAction, {type:'test' | 'create'}>): Promise<Partial<DavResult>> {
    const {account} = action.connection
    if (account !== null && (!Number.isSafeInteger(account) || !this.accounts.get(account))) throw new Error('请检查绑定账户')
    if (typeof action.password !== 'string') throw new Error('应用密码无效')
    this.repo.connect(action.connection, action.password)
    this.scheduler.cancel()
    this.transfers.release()
    try {
      const result = await this.transfers.client().test(action.type === 'create')
      this.repo.verified(result.url, result.writable)
      if (result.writable) this.scheduler.schedule()
      return {message:result.writable ? 'read_write_ok' : 'read_only'}
    } catch (error) {
      if (error instanceof DavError && error.status === 404) return {message:'directory_missing'}
      throw error
    }
  }

  private async execute(action: DavAction): Promise<Partial<DavResult>> {
    switch (action.type) {
      case 'test':
      case 'create': return this.connect(action)
      case 'clear':
        this.repo.clear()
        this.scheduler.cancel()
        this.transfers.release()
        return {}
      case 'dismiss': this.repo.save({failure:undefined}); return {}
      case 'options': this.scheduler.configure(action); return {}
      case 'upload': return {message:await this.transfers.upload('manual')}
      case 'list': return {snapshots:await this.transfers.list()}
      case 'delete':
      case 'inspect': return this.transfers.select(action.name, action.type)
      case 'cancelPreview': this.transfers.release(action.token); return {}
      case 'restore': {
        const result = await this.changes.duringRestore(() => this.transfers.restore(action.token, action.account, action.password))
        if (this.repo.state.pending) this.scheduler.schedule()
        return result
      }
      default: throw new Error('WebDAV 操作无效')
    }
  }
}
