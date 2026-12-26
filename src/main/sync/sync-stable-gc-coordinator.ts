import type { SyncCoverage } from '../../shared/sync-protocol'
import type { SyncSnapshotBundleRecord } from '../../shared/sync-runtime'
import type { DesktopSyncBlobStateService } from './sync-blob-state'
import { prepareGc, type StableSources } from './sync-stable-gc-evidence'

export interface DesktopStableGcResult {
  snapshotBundleId: string
  checkpointId: string
  compactedOperations: number
  stableCoverage: SyncCoverage
}

interface Prefix {
  space: string
  lane: string
  actor: string
  sequence: number
}

/** 固定已证明的 actor/lane 连续前缀，删除来源之前所有表共用这组 ID。 */
const PREFIX_IDS = 'SELECT operation_id FROM sync_operation_log WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=? AND sequence<=?'
/** 仅日志引用使用固定零代，不得影响业务实体或其他空间对同 hash 的保管。 */
const OPERATION_OWNER = `sync_space_id=? AND replication_lane_id=? AND owner_entity_type='__operation__'
  AND owner_entity_generation=0 AND owner_entity_sync_id IN (${PREFIX_IDS})`
/** 原有低频未引用文件扫描批量。 */
const SWEEP_BATCH = 500

/** 完整证明在写事务外准备，事务内复核同一授权修订、发布和稳定前缀后批量清理。 */
export class DesktopSyncStableGcCoordinator {
  constructor(private readonly sources: StableSources & { blobState: DesktopSyncBlobStateService }) {}

  /** 在线和离线都必须持有可实际恢复的本机基线；分页根租约覆盖完整的准备及提交。 */
  compact(snapshotBundleId: string, now = Date.now()): DesktopStableGcResult {
    const { runtime, genesis } = this.sources
    const bundle = runtime.snapshots.findSnapshotBundle(snapshotBundleId)
    if (!bundle) throw new Error('GC baseline Snapshot was not found: ' + snapshotBundleId)
    if (bundle.snapshotClass !== 'GC_BASELINE') throw new Error('Stable GC requires a GC_BASELINE Snapshot')
    const paged = runtime.databaseHandle().prepare('SELECT 1 FROM sync_paged_snapshot WHERE snapshot_bundle_id=?').get(snapshotBundleId)
    if (!paged) return this.commit(bundle, false, now)
    const lifecycle = genesis.pagedSnapshotStore.lifecycle
    const owner = lifecycle.hold(snapshotBundleId)
    const errors: unknown[] = []
    try {
      return this.commit(bundle, true, now)
    } catch (error) {
      // 清理也失败时保留最先发生的验证或提交错误。
      errors.push(error)
      throw error
    } finally {
      try { lifecycle.release(snapshotBundleId, owner) } catch (error) {
        // 租约失败不能静默遗留，也不能覆盖压缩失败。
        throw new AggregateError([...errors, error], 'Snapshot GC lease release failed: ' + error)
      }
    }
  }

  /** 任何域存在不稳定操作时，之前已做的来源解绑、附件计数和进度更新一起回滚。 */
  private commit(bundle: SyncSnapshotBundleRecord, paged: boolean, now: number): DesktopStableGcResult {
    const proof = prepareGc(this.sources, bundle, paged)
    return this.sources.runtime.writeTransaction(() => {
      const stableCoverage = proof.confirm()
      let compactedOperations = 0
      for (const [lane, actors] of Object.entries(stableCoverage)) {
        for (const [actor, sequence] of Object.entries(actors)) {
          compactedOperations += this.compactPrefix({ space: bundle.syncSpaceId, lane, actor, sequence }, now)
        }
      }
      return { snapshotBundleId: bundle.snapshotBundleId, checkpointId: proof.checkpointId, stableCoverage, compactedOperations }
    })
  }

  /** 拒绝未签名、未投影或仍可能回滚的业务效果；不能按业务时间猜测稳定上界。 */
  private compactPrefix(prefix: Prefix, now: number): number {
    const { space, lane, actor, sequence } = prefix
    const args = [space, lane, actor, sequence]
    const db = this.sources.runtime.databaseHandle()
    const provisional = db.prepare(`SELECT 1 FROM sync_inbox_operation
      WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=? AND sequence<=?
        AND state='APPLIED' AND authorization_state='PROVISIONAL_AUTHORIZED' LIMIT 1`).get(...args)
    if (provisional) throw new Error(`Stable GC cannot cross provisional effect at ${lane}/${actor}<=${sequence}`)
    const unsafe = db.prepare(`SELECT o.operation_id FROM sync_operation_log o
      LEFT JOIN sync_inbox_operation i ON i.operation_id=o.operation_id
      WHERE o.sync_space_id=? AND o.replication_lane_id=? AND o.actor_incarnation_id=? AND o.sequence<=?
        AND (o.build_status!='SIGNED' OR (i.operation_id IS NOT NULL AND
          (i.state!='APPLIED' OR i.authorization_state!='STABLE_AUTHORIZED'))) LIMIT 1`).get(...args)
    if (unsafe) throw new Error('Stable GC cannot remove unsigned or unstable operation ' + unsafe.operation_id)
    this.clearSources(prefix)
    const removed = db.prepare(`DELETE FROM sync_operation_log WHERE sync_space_id=?
      AND replication_lane_id=? AND actor_incarnation_id=? AND sequence<=?`).run(...args)
    db.prepare(`DELETE FROM sync_outbox WHERE sync_space_id=? AND replication_lane_id=?
      AND actor_incarnation_id=? AND sequence<=? AND status='BUILT'`).run(...args)
    this.sources.state.upsertCoverage({ space, lane, actor }, {
      receivedPrefix: sequence, appliedPrefix: sequence, retainedPrefix: sequence,
      snapshotPrefix: sequence, stableGcPrefix: sequence
    }, now)
    return Number(removed.changes)
  }

  /** 按相同前缀一次处理每张表，保留候选、删除代次、别名和仍被其他 owner 引用的内容。 */
  private clearSources({ space, lane, actor, sequence }: Prefix): void {
    const db = this.sources.runtime.databaseHandle()
    const args = [space, lane, actor, sequence]
    for (const table of ['sync_field_version', 'sync_field_candidate', 'sync_entity_tombstone', 'sync_alias_edge']) {
      db.prepare(`UPDATE ${table} SET source_operation_id=NULL WHERE sync_space_id=?
        AND source_operation_id IN (${PREFIX_IDS})`).run(space, ...args)
    }
    const owners = [space, lane, ...args]
    db.prepare(`UPDATE sync_blob_manifest SET reference_count=(SELECT COUNT(*) FROM sync_blob_reference
      WHERE hash=sync_blob_manifest.hash AND NOT (${OPERATION_OWNER}))
      WHERE hash IN (SELECT hash FROM sync_blob_reference WHERE ${OPERATION_OWNER})`).run(...owners, ...owners)
    db.prepare(`DELETE FROM sync_blob_reference WHERE ${OPERATION_OWNER}`).run(...owners)
    for (const table of ['sync_apply_journal', 'sync_inbox_operation', 'sync_genesis_operation_coverage']) {
      db.prepare(`DELETE FROM ${table} WHERE operation_id IN (${PREFIX_IDS})`).run(...args)
    }
  }

  /** 只移除没有实际引用、也不承担最后持久保管责任的文件。 */
  sweepUnreferencedBlobs(syncSpaceId: string, localReplicaId: string, now = Date.now()): number {
    if (!syncSpaceId.trim() || !localReplicaId.trim()) throw new Error('Invalid Blob GC request')
    const { runtime, blobState, blobs } = this.sources
    const rows = runtime.databaseHandle().prepare(`SELECT hash FROM sync_blob_manifest
      WHERE reference_count=0 ORDER BY last_accessed_at ASC,hash ASC LIMIT ?`).all(SWEEP_BATCH)
    let removed = 0
    for (const row of rows) {
      const hash = String(row.hash)
      if (!blobState.canAutoGc(syncSpaceId, hash, localReplicaId)) continue
      blobs.remove(hash)
      blobState.markMissing(hash, now)
      removed++
    }
    return removed
  }
}
