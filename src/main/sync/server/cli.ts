import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SyncServerHttp, type SyncServerHttpOptions } from './sync-server-http'
import { initialize, lockVolume, requireVolume, volume, type Volume } from './server-volume'
import { backup, reconcile, restore } from './server-recovery'

/** 维护参数必须明确指定，不能把当前工作目录当作恢复集。 */
function argument(): string {
  const path = process.argv[3]
  if (!path) throw new Error('Expected archive directory or current AUTH database')
  return resolve(path)
}

/** 令牌只在服务启动时加载，生产由受限凭据文件提供，不进入日志或数据库。 */
async function serve(storage: SyncServerHttpOptions, release: () => void): Promise<void> {
  const file = process.env.SYNC_SERVER_ADMIN_TOKEN_FILE
  const adminToken = file ? readFileSync(file, 'utf8').trim() : process.env.SYNC_SERVER_ADMIN_TOKEN
  const server = new SyncServerHttp({
    ...storage, adminToken, host: process.env.SYNC_SERVER_HOST ?? '127.0.0.1',
    port: Number(process.env.SYNC_SERVER_PORT ?? 8787)
  })
  const address = await server.listen()
  console.log(JSON.stringify({ ok: true, service: 'origread-sync-server', protocol: 'origread-sync-v1', ...address }))
  const shutdown = () => { void server.close().finally(release) }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

/** 非服务命令只在卷锁内执行，完成或失败均由调用方释放锁。 */
function maintain(action: string, target: Volume): void {
  switch (action) {
    case 'init': return initialize(target)
    case 'backup': return backup(target, argument())
    case 'restore': return restore(target, argument())
    case 'reconcile': return reconcile(target, argument())
    default: throw new Error('Expected init, serve, backup, restore or reconcile')
  }
}

/** 生产卷不会因挂载遗漏而自动初始化。旧开发入口仍接受显式 DB 和附件路径。 */
async function run(): Promise<void> {
  const action = process.argv[2] ?? 'serve'
  const root = process.env.SYNC_SERVER_ROOT
  if (!root && action === 'serve' && process.env.SYNC_SERVER_DB) {
    return serve({ databasePath: process.env.SYNC_SERVER_DB, blobDirectory: process.env.SYNC_SERVER_BLOBS }, () => {})
  }
  if (!root) throw new Error('SYNC_SERVER_ROOT must name a mounted data directory')
  const target = volume(resolve(root), process.env.SYNC_SERVER_INSTANCE ?? '')
  const lock = lockVolume(target)
  let serving = false
  try {
    if (action !== 'serve') return maintain(action, target)
    requireVolume(target, 'SERVING')
    await serve(target, () => lock.close())
    serving = true
  } finally { if (!serving) lock.close() }
}

await run()
