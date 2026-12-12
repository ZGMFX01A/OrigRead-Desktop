import type { DatabaseSync } from 'node:sqlite'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { PreparedSnapshotRecord } from './sync-snapshot-record-persistence'
import type { SyncSnapshotSourcePool } from './sync-snapshot-source-pool'
import { snapshotCheckpoint } from './sync-snapshot-execution'
import { commitSnapshotBatch, snapshotBatchCursor } from './sync-snapshot-batch-progress'
import type { SyncSnapshotDerivedIndex } from './sync-snapshot-derived-index'

interface LiveEntity { readonly entityType: string; readonly entitySyncId: string; readonly generation: number }
export interface SnapshotCandidateCopyInput {
  readonly source: string
  readonly target: string
  readonly lane: string
  readonly live: readonly LiveEntity[]
}
type Cursor = [string, string, number, string]
interface Key { rowid: number; entity_type: string; entity_sync_id: string; generation: number; record_key: string;
  bytes: number; conflict_id: number | null }
interface Prepared { key: Key; conflict?: PreparedSnapshotRecord }
/** 轻量身份批次上限，单条合法大记录可以独占批次。 */
const BATCH_ROWS = 256
/** 复制和冲突 DTO 每批提交的字节预算。 */
const BATCH_BYTES = 2 * 1024 * 1024

/** 按 SQLite 的业务列顺序续读，不使用可变 rowid 或字符串化后的实体键排序。 */
function cursor(key: Key): Cursor {
  return [key.entity_type, key.entity_sync_id, key.generation, key.record_key]
}

/** 每个来源独立扫描同一页的存活代次，轻量索引与来源证据随候选批次一起提交。 */
export class SyncSnapshotCandidateCopier {
  private readonly queries: Readonly<Record<'keys' | 'conflictBytes' | 'read' | 'remove' | 'copy' | 'link', ReturnType<DatabaseSync['prepare']>>>
  constructor(private readonly input: { database: DatabaseSync; store: SyncPagedSnapshotStore; sources: SyncSnapshotSourcePool; derived: SyncSnapshotDerivedIndex }) {
    const database = input.database
    this.queries = {
      // 只传当前身份页，按复合键截断候选；相同承诺已包含完整来源，不重复覆盖派生事实。
      keys: database.prepare(`SELECT r.rowid,r.entity_type,r.entity_sync_id,r.generation,r.record_key,
        length(CAST(r.record_json AS BLOB)) AS bytes,t.rowid AS conflict_id
        FROM sync_paged_snapshot_record r INDEXED BY index_sync_paged_record_order
        LEFT JOIN sync_paged_snapshot_record t ON t.snapshot_bundle_id=? AND t.replication_lane_id=r.replication_lane_id
          AND t.kind=r.kind AND t.record_key=r.record_key
        WHERE r.snapshot_bundle_id=? AND r.replication_lane_id=? AND r.kind='FIELD_VERSION'
          AND (r.entity_type,r.entity_sync_id,r.generation,r.record_key)>(?,?,?,?)
          AND (r.entity_type,r.entity_sync_id,r.generation) IN
            (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?))
          AND (t.rowid IS NULL OR t.content_hash<>r.content_hash)
        ORDER BY r.entity_type,r.entity_sync_id,r.generation,r.record_key LIMIT ${BATCH_ROWS}`),
      conflictBytes: database.prepare(`SELECT SUM(length(CAST(r.record_json AS BLOB)) + COALESCE(length(CAST(s.envelope_json AS BLOB)),0)) AS bytes
        FROM sync_paged_snapshot_record r LEFT JOIN sync_snapshot_source_link l ON l.snapshot_bundle_id=r.snapshot_bundle_id
          AND l.replication_lane_id=r.replication_lane_id AND l.record_key=r.record_key
        LEFT JOIN sync_snapshot_source s ON s.source_key=l.source_key WHERE r.rowid IN (?,?)`),
      read: database.prepare('SELECT record_json FROM sync_paged_snapshot_record WHERE rowid=?'),
      remove: database.prepare(`DELETE FROM sync_paged_snapshot_record WHERE snapshot_bundle_id=? AND replication_lane_id=?
        AND kind='FIELD_VERSION' AND record_key=?`),
      copy: database.prepare(`INSERT INTO sync_paged_snapshot_record SELECT ?,replication_lane_id,kind,record_key,content_hash,
        entity_type,entity_sync_id,generation,field_id,blob_hash,record_json FROM sync_paged_snapshot_record WHERE rowid=?`),
      link: database.prepare(`INSERT OR IGNORE INTO sync_snapshot_source_link SELECT ?,replication_lane_id,record_key,source_key
        FROM sync_snapshot_source_link WHERE snapshot_bundle_id=? AND replication_lane_id=? AND record_key=?`)
    }
  }

  /** 目标作业与来源、lane 固定游标；旧逐实体断点仅由原实体提交边界接续。 */
  copy(input: SnapshotCandidateCopyInput): void {
    const phase = `candidates:${JSON.stringify([input.source, input.lane])}`
    const saved = snapshotBatchCursor(this.input.database, { job: input.target, phase })
    const live = JSON.stringify(input.live.map(entity => [entity.entityType, entity.entitySyncId, entity.generation]))
    const first = input.live[0]!
    let after: Cursor = saved ? JSON.parse(saved) : [first.entityType, first.entitySyncId, first.generation, '']
    for (;;) {
      snapshotCheckpoint()
      const keys = this.queries.keys.all(input.target, input.source, input.lane, ...after, live) as unknown as Key[]
      if (!keys.length) return
      this.copyPage(input, phase, keys)
      if (keys.length < BATCH_ROWS) return
      after = cursor(keys.at(-1)!)
    }
  }

  /** 冲突时先把双方紧凑记录与来源全文计入预算，再在写事务外解码和合并。 */
  private copyPage(input: SnapshotCandidateCopyInput, phase: string, keys: readonly Key[]): void {
    const { database, store } = this.input
    let pending: Prepared[] = [], bytes = 0
    // 同一来源的键唯一，批内不会读到尚未提交的同键候选。
    const commit = () => commitSnapshotBatch(database, { job: input.target, phase,
      cursor: JSON.stringify(cursor(pending.at(-1)!.key)), rows: pending.length, bytes, budget: store.lifecycle.budget },
      () => { for (const entry of pending) this.writeCandidate(input, entry) })
    for (const key of keys) {
      snapshotCheckpoint()
      const size = key.conflict_id === null ? key.bytes
        : Number(this.queries.conflictBytes.get(key.rowid, key.conflict_id)!.bytes)
      if (pending.length && bytes + size > BATCH_BYTES) {
        commit()
        pending = []
        bytes = 0
      }
      pending.push(this.prepareCandidate(input, key))
      bytes += size
    }
    commit()
  }

  /** 仅同键不同承诺需要恢复签名来源，不能按来源顺序覆盖不同值。 */
  private prepareCandidate(input: SnapshotCandidateCopyInput, key: Key): Prepared {
    if (key.conflict_id === null) return { key }
    const raw = this.queries.read.get(key.rowid)!
    const record = this.input.sources.unpack(key.rowid, String(raw.record_json))
    return { key, conflict: this.input.store.prepareMergedField({ snapshotBundleId: input.target, lane: input.lane, record }) }
  }

  /** 一个事务拥有记录、来源链接和稳定游标，重启不会看到断开的引用。 */
  private writeCandidate(input: SnapshotCandidateCopyInput, entry: Prepared): void {
    snapshotCheckpoint()
    if (entry.conflict) {
      this.queries.remove.run(input.target, input.lane, entry.key.record_key)
      this.input.store.writePrepared(entry.conflict)
      return
    }
    this.queries.copy.run(input.target, entry.key.rowid)
    this.queries.link.run(input.target, input.source, input.lane, entry.key.record_key)
    this.input.derived.copy({ source: input.source, target: input.target, lane: input.lane, key: entry.key.record_key })
  }
}
