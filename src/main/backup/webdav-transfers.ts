import { randomUUID } from 'node:crypto'
import type { AccountRepository } from '../accounts/account-repository'
import type { ConfigurationBackupService } from './configuration-backup-service'
import { DavClient, DavError, directory } from './webdav-client'
import type { WebDavSettingsRepository } from './webdav-settings-repository'
import { fingerprint, snapshotName, snapshot } from './webdav-snapshot'

// Only an export that failed before issuing any remote write can be retried
// without risking a second published snapshot.
export class BackupExportError extends Error {}

export function invalidatesConnection(error: unknown) {
  return error instanceof DavError && [401,403,404].includes(error.status)
}

export class WebDavTransfers {
  private preview?: { token: string; content: string }
  private stopped = false

  constructor(
    private readonly repo: WebDavSettingsRepository,
    private readonly accounts: AccountRepository,
    private readonly backup: (account: number) => ConfigurationBackupService,
    private readonly send = fetch
  ) {}

  stop() {
    this.stopped = true
    this.release()
  }

  client() {
    const password = this.repo.password()
    if (!password) throw new Error('请先填写 WebDAV 应用密码')
    const {url,username} = this.repo.state
    return new DavClient(directory(url), username, password, this.send)
  }

  private defaultAccount() {
    return this.accounts.list().find(a => a.type === 'local')?.id ?? this.accounts.currentId()
  }

  private exportContent() {
    const id = this.repo.state.account ?? this.defaultAccount()
    if (!this.accounts.get(id)) {
      this.repo.save({verified:false})
      throw new Error('绑定账户已删除，请重新选择备份账户')
    }
    return this.backup(id).exportBackup()
  }

  async upload(kind: 'manual' | 'auto') {
    const s = this.repo.state
    if (!s.verified) throw new Error('请先测试连接并确认目录可写')
    const content = await this.exportContent().catch(error => {
      throw new BackupExportError(error instanceof Error ? error.message : '配置导出失败', {cause:error})
    })
    const hash = fingerprint(content)
    if (kind === 'auto' && hash === s.baseline) {
      this.repo.save({pending:false})
      return
    }
    const client = this.client()
    const time = Date.now()
    const name = snapshotName(time, kind, s.id)
    const message = await client.upload(name, content)
    this.repo.save({baseline:hash, success:{time,kind}, pending:false, failure:undefined})
    await this.cleanup(client, kind, name)
    return message
  }

  private async cleanup(client: DavClient, kind: 'manual' | 'auto', name: string) {
    const {id,retention} = this.repo.state
    try {
      const {snapshots,orphans} = await client.list(id)
      if (kind === 'auto') {
        const local = snapshots.filter(s => s.kind === 'auto' && s.local)
        orphans.push(...local.slice(retention).filter(s => s.name !== name).map(s => s.name))
      }
      for (const file of orphans) {
        if (this.stopped) return
        try { await client.delete(file) }
        catch (error) { if (invalidatesConnection(error)) throw error }
      }
    } catch (error) {
      // The snapshot was published. A cleanup failure must not retry the upload.
      if (invalidatesConnection(error)) this.repo.save({verified:false})
    }
  }

  async list() {
    return (await this.client().list(this.repo.state.id)).snapshots.slice(0,200)
  }

  release(token?: string) {
    if (token === undefined || token === this.preview?.token) this.preview = undefined
  }

  async select(name: string, action: 'inspect' | 'delete') {
    if (typeof name !== 'string' || !snapshot(name,this.repo.state.id,0,null)) throw new Error('快照文件名无效')
    this.release()
    if (action === 'delete') {
      await this.client().delete(name)
      return {}
    }
    const content = await this.client().download(name)
    const info = this.backup(this.defaultAccount()).inspect(content)
    const token = randomUUID()
    this.preview = {token, content}
    return {preview:{token,...info}}
  }

  async restore(token: string, account: number, password: string) {
    if (!this.preview || this.preview.token !== token || !Number.isSafeInteger(account) || !this.accounts.get(account) || typeof password !== 'string') {
      throw new Error('请重新选择快照和目标账户')
    }
    const restored = await this.backup(account).restoreBackup(this.preview.content, password)
    this.release()
    if (!this.repo.state.pending) {
      try {
        const baseline = fingerprint(await this.exportContent())
        this.repo.save({baseline})
      } catch (error) {
        return {restored, warning: '恢复已完成，但无法更新备份基线：' + (error instanceof Error ? error.message : String(error))}
      }
    }
    return {restored}
  }
}
