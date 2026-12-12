import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { readInput, type MergeSession } from './sync-paged-merge-inputs'
import { readPagedInstallJournal } from './sync-paged-install-journal'

interface Source { runtime: SyncRuntimeRepository; store: SyncPagedSnapshotStore }
interface Commitment { account: number; peer: string; root: string; target: string; targetRoot: string }
export interface MergeDelivery {
  preview: SyncPagedSnapshotManifest
  target: SyncPagedSnapshotManifest
  installed: boolean
  published: boolean
}

/** 同一签名预览发往不同设备时，回执和待传正文各自独立。 */
function deliveryId(bundle: string, peer: string): string {
  return 'paged-delivery:' + JSON.stringify([bundle, peer])
}

/** 合并执行者释放前持久化投递义务；恢复重复发布预览时不能倒退真实对端回执。 */
export function recordMergeDelivery(source: Source, session: MergeSession, input: {
  preview: SyncPagedSnapshotManifest; target: SyncPagedSnapshotManifest; now: number
}): void {
  const { runtime, store } = source
  const { preview, target } = input
  const id = deliveryId(preview.snapshotBundleId, session.peer)
  const commitment: Commitment = { account: session.account, peer: session.peer, root: preview.rootHash,
    target: target.snapshotBundleId, targetRoot: target.rootHash }
  runtime.writeTransaction(() => {
    const saved = runtime.databaseHandle().prepare(`INSERT INTO sync_recovery_capsule(capsule_id,sync_space_id,
      target_snapshot_bundle_id,coverage_json,operation_ids_json,pending_outbox_ids_json,recovery_state_json,reason,created_at)
      VALUES(?,?,?,'{}','[]','[]',?,'MERGE_PREVIEW',?) ON CONFLICT(capsule_id) DO UPDATE SET
      recovery_state_json=excluded.recovery_state_json WHERE recovery_state_json=excluded.recovery_state_json
      AND sync_space_id=excluded.sync_space_id AND target_snapshot_bundle_id=excluded.target_snapshot_bundle_id`)
      .run(id, session.space, preview.snapshotBundleId, JSON.stringify(commitment), input.now)
    if (!saved.changes) throw new Error('SNAPSHOT_JOB_CONFLICT: delivery input changed')
    // 安装结束会解除合并作业的依赖，但原目标正文与上传预览必须持续保护到双向传输结束。
    store.lifecycle.protectInputs(id, new Set([preview.snapshotBundleId, target.snapshotBundleId]))
  })
}

/** 已生成的原始清单只需仍获准投递。新增域不补入旧签名，原域暂停时则连正文也不能发送。 */
function requireDeliveryScope(preview: SyncPagedSnapshotManifest, target: SyncPagedSnapshotManifest, allowed: ReadonlySet<string>): void {
  const original = new Set(preview.lanes.map(lane => lane.replicationLaneId))
  if (original.size !== preview.lanes.length || original.size !== target.lanes.length ||
    target.lanes.some(lane => !original.has(lane.replicationLaneId))) {
    throw new Error('SNAPSHOT_JOB_CONFLICT: original preview and download scopes differ')
  }
  if ([...original].some(lane => !allowed.has(lane))) throw new Error('LANE_POLICY_BLOCKED: original delivery lane is disabled')
}

/** 只读取当前 peer 的义务。安装事实取自同库 READY journal，不从会话进度或活跃窗口推断。 */
export function pendingDeliveries(source: Source, session: MergeSession): MergeDelivery[] {
  const database = source.runtime.databaseHandle()
  const rows = database.prepare(`SELECT * FROM sync_recovery_capsule WHERE sync_space_id=?
    AND capsule_id LIKE 'paged-delivery:%' AND json_extract(recovery_state_json,'$.peer')=?
    ORDER BY created_at,capsule_id`).all(session.space, session.peer)
  return rows.map(row => {
    const commitment = JSON.parse(String(row.recovery_state_json)) as Commitment
    const preview = readInput(source.store, String(row.target_snapshot_bundle_id), session.space)
    const target = readInput(source.store, commitment.target, session.space)
    requireDeliveryScope(preview, target, session.lanes)
    if (commitment.account !== session.account || preview.rootHash !== commitment.root || target.rootHash !== commitment.targetRoot ||
      row.capsule_id !== deliveryId(preview.snapshotBundleId, session.peer)) throw new Error('SNAPSHOT_JOB_CONFLICT: merge delivery changed')
    const journal = readPagedInstallJournal(database, preview)
    const installed = journal?.installed === true
    const published = row.reason === 'MERGE_PUBLISHED'
    if (published && !installed) throw new Error('SNAPSHOT_JOB_CONFLICT: published merge lacks installation receipt')
    return { preview, target, installed, published }
  })
}

/** commit 成功后再记已发布；进程中断时即使双方 Genesis 已相同也要重建正文队列。 */
export function markMergePublished(runtime: SyncRuntimeRepository, peer: string, preview: SyncPagedSnapshotManifest): void {
  const result = runtime.databaseHandle().prepare(`UPDATE sync_recovery_capsule SET reason='MERGE_PUBLISHED'
    WHERE capsule_id=? AND sync_space_id=? AND json_extract(recovery_state_json,'$.root')=?`)
    .run(deliveryId(preview.snapshotBundleId, peer), preview.syncSpaceId, preview.rootHash)
  if (!result.changes) throw new Error('SNAPSHOT_JOB_CONFLICT: merge delivery missing at publication')
}

/** 仅已发布且本轮正文上传、下载均结束的原始投递允许解除保护。 */
export function finishMergeDelivery({ runtime, store, downloads }: Source & {
  downloads: ReadonlyMap<string, SyncPagedSnapshotManifest>
}, peer: string, bundle: string): void {
  const id = deliveryId(bundle, peer)
  runtime.writeTransaction(() => {
    const released = runtime.databaseHandle().prepare(`DELETE FROM sync_recovery_capsule WHERE capsule_id=?
      AND reason='MERGE_PUBLISHED' RETURNING recovery_state_json`).get(id)
    if (!released) throw new Error('SNAPSHOT_JOB_CONFLICT: no published merge delivery')
    const commitment = JSON.parse(String(released.recovery_state_json)) as Commitment
    if (downloads.get(commitment.target)?.rootHash !== commitment.targetRoot) {
      throw new Error('SNAPSHOT_JOB_CONFLICT: original download was not consumed')
    }
    runtime.databaseHandle().prepare('DELETE FROM sync_snapshot_job_input WHERE job_id=?').run(id)
    // 目标下载在同一事务内由会话统一结清，预览可能仍有其他 peer 的交付依赖。
    store.lifecycle.completed(bundle)
  })
}
