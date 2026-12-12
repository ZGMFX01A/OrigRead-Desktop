import type { DavSettings } from '../../shared/webdav'
import { BackupExportError } from './webdav-transfers'
import { DavError } from './webdav-client'
import { networkCost } from './webdav-network'
import type { WebDavSettingsRepository } from './webdav-settings-repository'

const debounce = 30_000

export class WebDavAutoScheduler {
  private timer?: NodeJS.Timeout
  private stopped = false

  constructor(
    private readonly repo: WebDavSettingsRepository,
    private readonly online: () => boolean,
    private readonly enqueue: (job: () => Promise<void>) => void,
    private readonly upload: () => Promise<void>,
    private readonly cost = networkCost
  ) {}

  stop() {
    this.stopped = true
    this.cancel()
  }

  cancel() {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  configure(options: Pick<DavSettings, 'automatic' | 'unmetered' | 'retention'>) {
    const {automatic,unmetered,retention} = options
    const previous = this.repo.state
    if (typeof automatic !== 'boolean' || typeof unmetered !== 'boolean' || !Number.isInteger(retention) || retention < 1 || retention > 50) {
      throw new Error('自动备份设置无效')
    }
    if (automatic && !previous.verified) throw new Error('请先测试连接并确认目录可写')
    this.repo.save({automatic,unmetered,retention,pending: automatic && previous.pending, waiting: undefined})
    if (!automatic) this.cancel()
    else if (!previous.automatic) this.schedule(0)
    else if (previous.unmetered !== unmetered) this.schedule()
  }

  schedule(delay = debounce, attempt = 0) {
    const s = this.repo.state
    if (this.stopped || !s.automatic || !s.verified) return
    this.cancel()
    if (!s.pending) this.repo.save({pending: true})
    const timer = this.timer = setTimeout(() => this.enqueue(async () => {
      if (timer !== this.timer || !this.repo.state.pending) return
      const network = !this.online() ? 'offline' : this.repo.state.unmetered ? await this.cost() : 'unmetered'
      if (this.stopped || !this.repo.state.verified) return
      if (network !== 'unmetered') {
        if (this.repo.state.waiting !== network) this.repo.save({waiting: network})
        this.schedule(debounce, attempt)
        return
      }
      try {
        await this.upload()
      } catch (error) {
        const retry = error instanceof BackupExportError ||
          (error instanceof DavError && (error.status === 0 || error.status === 429 || error.status >= 500))
        if (retry && attempt < 3) this.schedule(debounce * 2 ** attempt, attempt + 1)
        else if (this.repo.state.verified) this.repo.save({pending: false})
      }
    }), delay)
  }
}
