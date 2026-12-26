import type { DatabaseSync } from 'node:sqlite'
import { SYNC_REPLICATION_LANES } from '../../shared/sync-runtime'
import { stableJson, type FixedGenesis, type GenesisSource } from './sync-genesis-model'
import { legacyBaselines } from './sync-legacy-genesis'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncRawSnapshotFreeze } from './sync-raw-snapshot-freeze'
import { snapshotBatchCursor } from './sync-snapshot-batch-progress'
import { snapshotRecordKey } from './sync-snapshot-records'

/** 轻量观察与 raw 同时固定；历史升级也只允许为该切点写入一次。 */
const OBSERVATION_PHASE = 'capture:observed-genesis'

/** 首次冻结从同一事务读取已观察范围；升级旧断点仅依赖原始来源和逐域同根证明。 */
export function freezeObservations(source: Pick<GenesisSource, 'runtime'>, store: SyncPagedSnapshotStore,
  input: FixedGenesis & { previous?: SyncRawSnapshotFreeze }): void {
  const { cut, bundleId: snapshotBundleId, now } = input
  const database = source.runtime.databaseHandle()
  if (observationsFixed(database, input)) return
  const observed = input.previous
    ? historicalObservations(database, input, input.previous)
    : source.runtime.snapshots.observedGenesisBaselinesByLane(cut.syncSpaceId)
  const frozen = input.previous && store.find(snapshotBundleId)?.state === 'FROZEN'
  // 旧的独立记录冻结入口没有 raw 副本，只能消费其已有固定事实。
  if (!observed) {
    if (!frozen) throw new Error('SNAPSHOT_RAW_INCOMPLETE')
    return
  }
  if (frozen) requireFrozenFrontiers(store, input)
  else store.beginCapture({ snapshotBundleId, syncSpaceId: cut.syncSpaceId, now })
  for (const lane of SYNC_REPLICATION_LANES) {
    const ids = observed[lane]
    if (!ids) continue
    if (frozen) completeFrozenLane(store, database, { snapshotBundleId, lane, ids })
    else captureLane(store, { snapshotBundleId, lane, ids })
  }
  database.prepare('INSERT INTO sync_snapshot_batch_progress VALUES(?,?,?)').run(snapshotBundleId, OBSERVATION_PHASE, cut.crossDbCutId)
}

/** 轻量观察和原始切点一一对应，重开库不能复用同包 ID 的其他游标。 */
function observationsFixed(database: DatabaseSync, input: FixedGenesis): boolean {
  const saved = snapshotBatchCursor(database, { job: input.bundleId, phase: OBSERVATION_PHASE })
  if (saved === undefined) return false
  if (saved !== input.cut.crossDbCutId) throw new Error('SNAPSHOT_CONFLICT: Genesis observations belong to another cut')
  return true
}

/** FROZEN 保存前沿而不是签名清单，修复与写页必须核对相同空间和前沿。 */
export function requireFrozenFrontiers(store: SyncPagedSnapshotStore, fixed: FixedGenesis): void {
  const frozen = store.find(fixed.bundleId)
  if (frozen?.state !== 'FROZEN' || frozen.syncSpaceId !== fixed.cut.syncSpaceId ||
      stableJson(JSON.parse(frozen.manifestJson)) !== stableJson(fixed.cut.laneFrontiers)) {
    throw new Error('SNAPSHOT_CONFLICT: original Genesis frontiers changed')
  }
}

/** 与分页捕获器共享观察记录键，字段携带过的基线不重复写入。 */
function observation(genesisBaselineId: string) {
  const value = { genesisBaselineId }
  return { kind: 'GENESIS' as const, key: snapshotRecordKey('GENESIS', value), value }
}

interface LaneObservations { snapshotBundleId: string; lane: string; ids: Iterable<string> }

/** 外层写事务已通过 beginCapture 取得私有索引，不为每条观察重查捕获状态。 */
function captureLane(store: SyncPagedSnapshotStore, input: LaneObservations): void {
  const { snapshotBundleId, lane, ids } = input
  for (const id of ids) {
    const prepared = store.prepareRecord({ snapshotBundleId, lane, record: observation(id) }, true)
    store.writePrepared(prepared)
  }
}

/** 旧冻结索引可能已越过规范化游标。新观察直接按完整编码和摘要写入，不回扫正文。
 * 旧页尚未签署，受影响的域在同一事务失效，写页 Worker 按修复后索引重新生成。
 */
function completeFrozenLane(store: SyncPagedSnapshotStore, database: DatabaseSync, input: LaneObservations): void {
  const { snapshotBundleId, lane, ids } = input
  const present = new Set<string>()
  for (const record of store.compactRecords({ snapshotBundleId, lane, kind: 'GENESIS' })) present.add(record.key)
  let changed = false
  for (const id of ids) {
    const record = observation(id)
    if (present.has(record.key)) continue
    store.writeRecord({ snapshotBundleId, lane, record })
    changed = true
  }
  if (changed) {
    database.prepare('DELETE FROM sync_paged_snapshot_page WHERE snapshot_bundle_id=? AND replication_lane_id=?')
      .run(snapshotBundleId, lane)
  }
}

/** 每次真实本机 Genesis 都覆盖所有域。远端安装只承认当时回执中的域，不能拿现有安装范围补齐。 */
function historicalObservations(database: DatabaseSync, fixed: FixedGenesis, previous: SyncRawSnapshotFreeze) {
  const { crossDbCutId: cut, syncSpaceId: space } = fixed.cut
  const tables = previous.historyTables(cut)
  if (!tables) return null
  const { sessions, receipts } = tables
  const local = database.prepare(`SELECT genesis_baseline_id FROM ${sessions}
    WHERE raw_cut=? AND sync_space_id=? AND stage IN ('SNAPSHOT_BUILT','TAIL_REPLAY','ACTIVE') AND captured_at IS NOT NULL`)
    .all(cut, space).map(row => String(row.genesis_baseline_id))
  const observed: Record<string, Set<string>> = Object.fromEntries(SYNC_REPLICATION_LANES.map(lane => [lane, new Set(local)]))
  // 表名取自本机固定回执版本，回执始终限定 raw_cut 和原空间。
  const installed = database.prepare(`WITH scope AS (
      SELECT DISTINCT b.snapshot_bundle_id AS id,b.sync_space_id AS space,b.root_hash,lane.value AS lane,c.reason
      FROM ${receipts} c JOIN sync_snapshot_bundle b ON b.snapshot_bundle_id=c.target_snapshot_bundle_id
        AND b.sync_space_id=c.sync_space_id AND b.root_hash=json_extract(c.recovery_state_json,'$.rootHash')
      JOIN json_each(c.recovery_state_json,'$.installedLanes') lane
      WHERE c.raw_cut=? AND c.sync_space_id=? AND c.reason IN ('SNAPSHOT_BASELINE_READY','SNAPSHOT_INSTALL_READY')
    )
    SELECT s.lane,shard.genesis_coverage_json AS ids FROM scope s
    JOIN sync_snapshot_shard shard ON shard.snapshot_bundle_id=s.id AND shard.sync_space_id=s.space
      AND shard.replication_lane_id=s.lane AND s.reason='SNAPSHOT_INSTALL_READY'
    UNION ALL
    SELECT s.lane,json_array(json_extract(r.record_json,'$.value.genesisBaselineId')) FROM scope s
    JOIN sync_paged_snapshot p ON p.snapshot_bundle_id=s.id AND p.sync_space_id=s.space AND p.state='VERIFIED'
      AND json_extract(p.manifest_json,'$.rootHash')=s.root_hash AND json_extract(p.manifest_json,'$.snapshotBundleId')=s.id
      AND json_extract(p.manifest_json,'$.syncSpaceId')=s.space
    JOIN sync_paged_snapshot_record r ON r.snapshot_bundle_id=s.id AND r.replication_lane_id=s.lane AND r.kind='GENESIS'`)
    .iterate(cut, space)
  for (const row of installed) {
    const lane = observed[String(row.lane)]
    if (!lane) throw new Error('SNAPSHOT_CORRUPTED: unsupported frozen installation lane')
    for (const baseline of legacyBaselines(String(row.ids))) lane.add(baseline)
  }
  return observed
}
