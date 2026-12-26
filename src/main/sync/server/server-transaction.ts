import type { DatabaseSync } from 'node:sqlite'

/** 只读请求固定 SQLite 视图，不抢占写锁；写入只有在 COMMIT 成功后才返回回执。 */
export function serverTransaction<T>(db: DatabaseSync, mode: 'read' | 'write', work: () => T): T {
  db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    // SQLite 可能已自行回滚；旧版 Node 没有事务状态时仍须显式回滚。
    if (db.isTransaction === false) throw error
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      // 两个故障都影响定位，不能用回滚错误覆盖业务或提交失败。
      throw new AggregateError([error, rollbackError], 'Sync server transaction and rollback failed')
    }
    throw error
  }
}
