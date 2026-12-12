import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { snapshotCheckpoint } from './sync-snapshot-execution'
import type { SyncSnapshotResourceBudget } from './sync-snapshot-resource-budget'

/** 清理与普通快照 DTO 共用条数预算，不能单事务删除整轮索引。 */
const CLEANUP_ROWS = 256
/** 以实际 UTF-8/BLOB 字节划分清理批次，大单条独占 SQL。 */
const CLEANUP_BYTES = 2 * 1024 * 1024
/** 全库共享来源的收尾游标独立于各根，空作业名不与任何合法清单 ID 重叠。 */
const SOURCE_SWEEP = 'source-gc:v1'
/** 来源键是 SHA-256 十六进制文本；该终态不可能与合法来源键冲突。 */
const SWEEP_DONE = 'DONE'
/** 删除时复核所有空间的引用；选取键以后新建的链接也必须受保护。 */
const UNREFERENCED = 'NOT EXISTS(SELECT 1 FROM sync_snapshot_source_link l WHERE l.source_key=sync_snapshot_source.source_key)'
/** 表名与载荷列来自正式 schema，永不接受网络或用户提供的 SQL 标识符。 */
const CONTENT_TABLES = [
  ['sync_snapshot_source_link', 'record_key'],
  ['sync_paged_snapshot_record', 'record_json'],
  ['sync_paged_snapshot_page', 'bytes']
] as const

/** 调用方已确认私有 capture 或已覆盖且无引用的对象，逐批删除其派生内容。 */
export function clearSnapshotContent(database: DatabaseSync, bundle: string): void {
  for (const [table, column] of CONTENT_TABLES) removeRows(database, {
    table, column, where: 'snapshot_bundle_id=?', args: [bundle]
  })
}

/** 重建索引保留全部不可变原页，INDEXING 状态先阻止消费，删除事实支持中断后重入。 */
export function clearSnapshotIndex(database: DatabaseSync, bundle: string): void {
  for (const [table, column] of CONTENT_TABLES.slice(0, -1)) removeRows(database, {
    table, column, where: 'snapshot_bundle_id=?', args: [bundle]
  })
}

/** 最后一根退役时同事务登记扫尾工作，崩溃后不能依靠下一轮还有新根才能继续。 */
export function scheduleSourceSweep(database: DatabaseSync): void {
  database.prepare("INSERT OR REPLACE INTO sync_snapshot_batch_progress VALUES('',?,'')").run(SOURCE_SWEEP)
}

/** 旧库首次维护也收走遗留孤儿。按来源主键递增，不从池首重复扫描已保留的签名。 */
export function collectSnapshotSources(database: DatabaseSync, budget: Pick<SyncSnapshotResourceBudget, 'atomic'>): void {
  const saved = database.prepare("SELECT cursor FROM sync_snapshot_batch_progress WHERE job_id='' AND phase=?").get(SOURCE_SWEEP)
  let after = saved ? String(saved.cursor) : ''
  if (after === SWEEP_DONE) return
  const select = database.prepare(`SELECT source_key,length(CAST(envelope_json AS BLOB)) AS bytes
    FROM sync_snapshot_source WHERE source_key>? AND ${UNREFERENCED} ORDER BY source_key LIMIT ${CLEANUP_ROWS}`)
  const remove = database.prepare(`DELETE FROM sync_snapshot_source
    WHERE source_key IN (SELECT value FROM json_each(?)) AND ${UNREFERENCED}`)
  const advance = database.prepare("INSERT OR REPLACE INTO sync_snapshot_batch_progress VALUES('',?,?)")
  while (after !== SWEEP_DONE) {
    snapshotCheckpoint()
    const keys = cleanupBatch(select.iterate(after)).map(row => String(row.source_key))
    const next = keys.length ? keys[keys.length - 1]! : SWEEP_DONE
    budget.atomic(() => {
      if (keys.length) remove.run(JSON.stringify(keys))
      advance.run(SOURCE_SWEEP, next)
    })
    after = next
  }
}

/** GC 已确认无消费者后才回收大 Tail；私有 capture 重试不动原有 Tail 语义。 */
export function clearSnapshotTail(database: DatabaseSync, bundle: string): void {
  removeRows(database, { table: 'sync_paged_snapshot_tail', column: 'operation_json', where: 'snapshot_bundle_id=?', args: [bundle] })
}

/** 复用清理条数与字节约束，超大单条独占一次提交，未选中的键留在下一批。 */
function cleanupBatch(rows: Iterable<Record<string, SQLOutputValue>>): Record<string, SQLOutputValue>[] {
  const selected: Record<string, SQLOutputValue>[] = []
  let bytes = 0
  for (const row of rows) {
    const size = Number(row.bytes)
    if (selected.length && bytes + size > CLEANUP_BYTES) break
    selected.push(row)
    bytes += size
  }
  return selected
}

/** 只按根的主键前缀取尚未删除的行；无需反复按 rowid 排序整个剩余集合。 */
function removeRows(database: DatabaseSync, input: { table: string; column: string; where: string; args: string[] }): void {
  const select = database.prepare(`SELECT rowid,length(CAST(${input.column} AS BLOB)) AS bytes FROM ${input.table}
    WHERE ${input.where} LIMIT ${CLEANUP_ROWS}`)
  const deletes = new Map<number, ReturnType<DatabaseSync['prepare']>>()
  while (true) {
    snapshotCheckpoint()
    const selected = cleanupBatch(select.iterate(...input.args)).map(row => Number(row.rowid))
    if (!selected.length) return
    let statement = deletes.get(selected.length)
    if (!statement) {
      // 只允许删除仍属于原根的行，不能让复用相同 rowid 的其他作业受影响。
      statement = database.prepare(`DELETE FROM ${input.table} WHERE rowid IN (${selected.map(() => '?').join(',')}) AND ${input.where}`)
      deletes.set(selected.length, statement)
    }
    statement.run(...selected, ...input.args)
  }
}
