import type { DatabaseSync } from 'node:sqlite'
import type { SyncSnapshotRecord, SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import { commitSnapshotBatch, snapshotBatchCursor } from './sync-snapshot-batch-progress'
import { snapshotCheckpoint } from './sync-snapshot-execution'
import { snapshotTraceWork } from './sync-snapshot-trace'
import type { SyncSnapshotResourceBudget } from './sync-snapshot-resource-budget'

interface Phase { manifest: SyncPagedSnapshotManifest; name: string; budget: SyncSnapshotResourceBudget }

/** 断点命名真实记录。按同一固定视图的原始顺序恢复，也适用于以数值代次排序的字段。 */
function* afterCursor<T extends SyncSnapshotRecord>(records: Iterable<T>, cursor?: string): Generator<T> {
  let active = cursor == null
  for (const record of records) {
    if (active) yield record
    else if (record.key === cursor) active = true
  }
  if (!active) throw new Error('SNAPSHOT_CORRUPTED: installation cursor is absent from the verified record set')
}

/** 每个有界批次一次准备关联查询；数据与断点必须在同一业务库短事务中提交。 */
export function applySnapshotRecords<T extends SyncSnapshotRecord>(database: DatabaseSync, phase: Phase,
  input: { records: Iterable<T>; write(batch: readonly T[]): void }): number {
  const progress = { job: phase.manifest.snapshotBundleId, phase: `${phase.manifest.rootHash}:${phase.name}`, budget: phase.budget }
  const cursor = snapshotBatchCursor(database, progress)
  let count = 0
  for (const batch of batches(afterCursor(input.records, cursor))) {
    snapshotCheckpoint()
    commitSnapshotBatch(database, { ...progress, cursor: batch.at(-1)!.key }, () => input.write(batch))
    snapshotTraceWork({ rows: batch.length })
    count += batch.length
  }
  return count
}

/** 无记录阶段也有同库断点，重试不会重复清理已经恢复的引用。 */
export function snapshotInstallOnce(database: DatabaseSync, phase: Phase, action: () => void): void {
  const progress = { job: phase.manifest.snapshotBundleId, phase: `${phase.manifest.rootHash}:${phase.name}`, budget: phase.budget }
  if (snapshotBatchCursor(database, progress) === 'DONE') return
  commitSnapshotBatch(database, { ...progress, cursor: 'DONE' }, action)
}

/** 单个合法大字段独占批次，其余 DTO 在触及字节或条数边界前结束。 */
function* batches<T extends SyncSnapshotRecord>(records: Iterable<T>): Generator<readonly T[]> {
  let batch: T[] = []
  let bytes = 0
  for (const record of records) {
    snapshotCheckpoint()
    const size = Buffer.byteLength(JSON.stringify(record))
    if (batch.length && (batch.length === BATCH_ROWS || bytes + size > BATCH_BYTES)) {
      yield batch
      batch = []; bytes = 0
    }
    batch.push(record); bytes += size
  }
  if (batch.length) yield batch
}

/** 每个写事务的实体/候选数量上限。 */
const BATCH_ROWS = 256
/** 每批已解码 DTO 的字节预算，大于该预算的单字段单独处理。 */
const BATCH_BYTES = 2 * 1024 * 1024
