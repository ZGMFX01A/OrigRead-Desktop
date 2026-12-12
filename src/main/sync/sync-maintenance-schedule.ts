import type { DatabaseSync } from 'node:sqlite'

/** 与暂存保留策略一致的低频维护窗口，普通同步批次不承担全量压缩。 */
const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000

/** 读取上次真正完成的日期，不在执行前占用当日机会。 */
export function maintenanceDue(database: DatabaseSync, space: string, now: number): boolean {
  const row = database.prepare('SELECT value FROM local_config_document WHERE key=?').get('sync-maintenance:' + space)
  if (!row) return true
  const last = Number(row.value)
  if (!Number.isSafeInteger(last)) throw new Error('Invalid Sync maintenance timestamp for ' + space)
  return now - last >= MAINTENANCE_INTERVAL_MS
}

/** 只有对应维护动作全部成功才推进原有持久时钟。 */
export function recordMaintenance(database: DatabaseSync, space: string, now: number): void {
  database.prepare('INSERT INTO local_config_document VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('sync-maintenance:' + space, String(now))
}
