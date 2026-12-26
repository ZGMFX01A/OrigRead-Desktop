import { archiveLegacyInstallation } from './sync-legacy-genesis'
import type { SyncLocalSpaceBindingRecord, SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncSnapshotBundleWire } from '../../shared/sync-protocol'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { DatabaseSync } from 'node:sqlite'

export interface SnapshotInstallReady {
  syncSpaceId: string
  snapshotBundleId: string
  authorDeviceId?: string | null
  rootHash: string
  installedLanes: string[]
}

/** 本机完成位必须与 STAGING 事务一起提交。 */
function recordSnapshotInstallReady(database: DatabaseSync, space: string, ready: SnapshotInstallReady & { now: number }): void {
  database.prepare(`INSERT INTO sync_recovery_capsule(capsule_id,sync_space_id,target_snapshot_bundle_id,
    coverage_json,operation_ids_json,pending_outbox_ids_json,recovery_state_json,reason,created_at)
    VALUES(?,?,?,'{}','[]','[]',?,'SNAPSHOT_INSTALL_READY',?)
    ON CONFLICT(capsule_id) DO UPDATE SET target_snapshot_bundle_id=excluded.target_snapshot_bundle_id,
      recovery_state_json=excluded.recovery_state_json,created_at=excluded.created_at`)
    .run(`snapshot-install:${space}`, space, ready.snapshotBundleId,
      JSON.stringify({ rootHash: ready.rootHash, authorDeviceId: ready.authorDeviceId, installedLanes: [...ready.installedLanes].sort() }), ready.now)
  // 原 baseline 完成位保留覆盖度，但不再被会话当成未完成安装恢复。
  database.prepare("UPDATE sync_recovery_capsule SET reason='SNAPSHOT_INSTALL_READY' WHERE capsule_id=?")
    .run(`paged-install:${space}:${ready.snapshotBundleId}`)
}

/** 重启后只从已发布的完成位读取安装范围。 */
export function readSnapshotInstallReady(database: DatabaseSync, space: string): SnapshotInstallReady | null {
  const row = database.prepare(`SELECT target_snapshot_bundle_id,recovery_state_json FROM sync_recovery_capsule
    WHERE capsule_id=? AND sync_space_id=? AND reason='SNAPSHOT_INSTALL_READY'`)
    .get(`snapshot-install:${space}`, space) as { target_snapshot_bundle_id: string; recovery_state_json: string } | undefined
  if (!row) return null
  const state = JSON.parse(row.recovery_state_json) as SnapshotInstallReady
  if (typeof state.rootHash !== 'string' || !Array.isArray(state.installedLanes) ||
    !state.installedLanes.every(lane => typeof lane === 'string')) throw new Error('Invalid Snapshot install journal')
  return { syncSpaceId: space, snapshotBundleId: row.target_snapshot_bundle_id, authorDeviceId: state.authorDeviceId,
    rootHash: state.rootHash, installedLanes: state.installedLanes }
}

/** 未完成的分页安装独占空间，旧的 READY 行不证明新的基线已经完成。 */
export function pendingPagedInstall(database: DatabaseSync, space: string): string | undefined {
  const row = database.prepare(`SELECT target_snapshot_bundle_id FROM sync_recovery_capsule
    WHERE sync_space_id=? AND capsule_id LIKE 'paged-install:%'
    AND reason IN ('SNAPSHOT_INSTALL_STARTED','SNAPSHOT_BASELINE_READY') LIMIT 1`).get(space)
  return row ? String(row.target_snapshot_bundle_id) : undefined
}

/** 同根重试不得把已激活账户降级；扩展安装范围时则必须再物化新域。 */
export function installedSnapshot(database: DatabaseSync, binding: SyncLocalSpaceBindingRecord, input: SnapshotInstallReady): SnapshotInstallReady | null {
  if (!['STAGING', 'ACTIVE'].includes(binding.lifecycleState)) return null
  const ready = readSnapshotInstallReady(database, binding.syncSpaceId)
  if (ready?.snapshotBundleId !== input.snapshotBundleId || ready.rootHash !== input.rootHash) return null
  return input.installedLanes.every(lane => ready.installedLanes.includes(lane)) ? ready : null
}

/** 只为同一 STAGING 的缺失作者补证。重新取签名期间可能更换根或扩域，不能覆写后续回执。 */
export function rememberLegacyAuthor(database: DatabaseSync, verified: SyncSnapshotBundleWire, lanes: readonly string[]): void {
  const { syncSpaceId, snapshotBundleId, rootHash, authorDeviceId } = verified
  if (!authorDeviceId) throw new Error('REBASE_UNSAFE: original Snapshot signature is missing')
  database.prepare(`UPDATE sync_recovery_capsule AS receipt
    SET recovery_state_json=json_set(recovery_state_json,'$.authorDeviceId',?)
    WHERE capsule_id=? AND sync_space_id=? AND target_snapshot_bundle_id=? AND reason='SNAPSHOT_INSTALL_READY'
      AND json_extract(recovery_state_json,'$.rootHash')=?
      AND json_extract(recovery_state_json,'$.authorDeviceId') IS NULL
      AND NOT EXISTS (SELECT value FROM json_each(receipt.recovery_state_json,'$.installedLanes')
        EXCEPT SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM sync_local_space_binding b WHERE b.sync_space_id=receipt.sync_space_id
        AND b.lifecycle_state='STAGING')`)
    .run(authorDeviceId, `snapshot-install:${syncSpaceId}`, syncSpaceId, snapshotBundleId, rootHash, JSON.stringify(lanes))
}

/** 本机自装不能覆盖捕获会话；只有原空间、原根、原基线及同一 cut 能继续用原会话导出。 */
function originalSession(runtime: SyncRuntimeRepository, bundle: SyncSnapshotBundleWire | SyncPagedSnapshotManifest): string {
  const existing = runtime.snapshots.findSnapshotBundle(bundle.snapshotBundleId)
  if (!existing || existing.rootHash !== bundle.rootHash || existing.syncSpaceId !== bundle.syncSpaceId ||
    existing.genesisBaselineId !== bundle.genesisBaselineId) return bundle.snapshotBundleId
  const session = runtime.snapshots.findGenesisSession(existing.genesisSessionId)
  if (session?.syncSpaceId === bundle.syncSpaceId && session.genesisBaselineId === bundle.genesisBaselineId &&
    session.crossDbCutId === bundle.crossDbCutId) return session.genesisSessionId
  return bundle.snapshotBundleId
}

/** 分页和旧包都保留完整签名目录；只有旧包在缺失创世引用时沿用包 ID。 */
export function persistSnapshotCatalog(runtime: SyncRuntimeRepository, bundle: SyncSnapshotBundleWire | SyncPagedSnapshotManifest,
  now: number): void {
  runtime.snapshots.upsertSnapshotBundle({
    snapshotBundleId: bundle.snapshotBundleId,
    syncSpaceId: bundle.syncSpaceId,
    genesisSessionId: originalSession(runtime, bundle),
    genesisBaselineId: bundle.genesisBaselineId ?? bundle.snapshotBundleId,
    snapshotClass: bundle.snapshotClass,
    authStabilityCheckpointId: bundle.authStabilityCheckpoint ?? null,
    rootHash: bundle.rootHash,
    policyHash: bundle.policyHash,
    capturedAt: bundle.capturedAt,
    createdAt: now
  })
}

/** 同库写入安装回执并转为 STAGING，激活由尾部协调器另行决定。 */
export function stageInstalledSnapshot(runtime: SyncRuntimeRepository, binding: SyncLocalSpaceBindingRecord,
  ready: SnapshotInstallReady & { now: number }): void {
  archiveLegacyInstallation(runtime.databaseHandle(), binding.syncSpaceId)
  recordSnapshotInstallReady(runtime.databaseHandle(), binding.syncSpaceId, ready)
  runtime.upsertBinding({ ...binding, lifecycleState: 'STAGING', updatedAt: ready.now })
}
