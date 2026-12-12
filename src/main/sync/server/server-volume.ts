import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statfsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SyncServerStore } from './sync-server-store'

export interface Volume { root: string; instance: string; databasePath: string; blobDirectory: string }
type Mode = 'RESTORING' | 'RECOVERING' | 'SERVING'

/** 标记独立于镜像，外部实例名防止意外挂载另一份可用但不属于本机的库。 */
export function volume(root: string, instance: string): Volume {
  if (!instance) throw new Error('SYNC_SERVER_INSTANCE is required')
  return { root, instance, databasePath: join(root, 'sync-server.db'), blobDirectory: join(root, 'blobs') }
}

/** 以独立控制库的排它锁排除同时启动、迁移和离线备份，进程退出后由系统释放。 */
export function lockVolume(target: Volume): DatabaseSync {
  const disk = statfsSync(target.root)
  if (disk.bavail === 0) throw new Error('Sync volume is full')
  const lock = new DatabaseSync(join(target.root, 'lease.db'))
  try { lock.exec('BEGIN EXCLUSIVE'); return lock }
  catch (error) {
    // 已有实例占用或目录不可写时不能运行维护命令。
    lock.close()
    throw error
  }
}

/** 仅显式初始化或隔离恢复才能向空卷写入标记。 */
export function prepareVolume(target: Volume): void {
  if (readdirSync(target.root).some(entry => entry !== 'lease.db' && entry !== 'lease.db-journal')) throw new Error('Expected an empty Sync volume')
  mkdirSync(target.blobDirectory)
  mark(target, 'RESTORING')
}

/** 同目录改名，避免服务观察到更新了一半的运行状态。 */
export function mark(target: Volume, mode: Mode): void {
  const file = join(target.root, 'instance.json')
  writeFileSync(file + '.tmp', JSON.stringify({ instance: target.instance, mode }), { flush: true })
  renameSync(file + '.tmp', file)
}

/** 丢失元数据或附件卷时禁止自动创建空库冒充原有服务。 */
export function requireVolume(target: Volume, mode: Mode): void {
  const marker = JSON.parse(readFileSync(join(target.root, 'instance.json'), 'utf8'))
  if (marker.mode !== mode || marker.instance !== target.instance) throw new Error('Volume identity or recovery state mismatch')
  if (!existsSync(target.databasePath) || !existsSync(target.blobDirectory)) throw new Error('Incomplete Sync volume')
  const db = new DatabaseSync(target.databasePath, { readOnly: true })
  try {
    const row = db.prepare("SELECT value FROM sync_server_meta WHERE key='installation'").get()
    if (row?.value !== target.instance) throw new Error('Wrong metadata database')
  } finally { db.close() }
}

/** 创建空实例，不生成设备秘密或 OWNER 身份。 */
export function initialize(target: Volume): void {
  prepareVolume(target)
  const store = new SyncServerStore(target)
  try {
    store.database.prepare("INSERT INTO sync_server_meta VALUES('installation',?)").run(target.instance)
  } finally { store.close() }
  mark(target, 'SERVING')
}

/** 恢复后旧 cursor 和 Blob 回执必须同时失效。 */
export function rotateHistory(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const update = db.prepare('UPDATE sync_server_meta SET value=? WHERE key=?')
    update.run(randomUUID(), 'server_epoch')
    update.run('server:' + randomUUID(), 'server_replica_id')
    db.exec('DELETE FROM sync_server_peer_coverage; COMMIT')
  } catch (error) {
    // 轮换必须原子完成，失败仍留在隔离状态。
    db.exec('ROLLBACK')
    throw error
  }
}
