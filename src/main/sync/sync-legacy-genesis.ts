import type { DatabaseSync } from 'node:sqlite'

/** Android 使用数组；Desktop 的首次创世和恢复合并分别存储单个及多个基线。 */
export function legacyBaselines(encoded: string): string[] {
  if (!encoded.trim()) return []
  const value = JSON.parse(encoded)
  const ids = Array.isArray(value) ? value : value.genesisBaselines ?? (
    value.genesisBaselineId == null ? [] : [value.genesisBaselineId])
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('SNAPSHOT_CORRUPTED: invalid genesisCoverageJson')
  }
  return ids
}

/** 远端签名分片需要完整保留，但只有本机真实捕获或同根回执中的域才能作为已观察知识。 */
export function* legacyGenesisObservations(database: DatabaseSync, space: string) {
  const rows = database.prepare(`SELECT s.snapshot_bundle_id,s.replication_lane_id,s.genesis_coverage_json
    FROM sync_snapshot_shard s JOIN sync_snapshot_bundle b
      ON b.sync_space_id=s.sync_space_id AND b.snapshot_bundle_id=s.snapshot_bundle_id
    WHERE b.sync_space_id=? AND (
      EXISTS(SELECT 1 FROM sync_genesis_session g WHERE g.genesis_session_id=b.genesis_session_id
        AND g.sync_space_id=b.sync_space_id AND g.genesis_baseline_id=b.genesis_baseline_id
        AND b.snapshot_bundle_id='snapshot:'||g.genesis_baseline_id)
      OR EXISTS(SELECT 1 FROM sync_recovery_capsule c
        WHERE c.capsule_id IN ('snapshot-install:'||b.sync_space_id,'legacy-install:'||b.sync_space_id||':'||b.snapshot_bundle_id)
          AND c.sync_space_id=b.sync_space_id AND c.target_snapshot_bundle_id=b.snapshot_bundle_id
          AND c.reason='SNAPSHOT_INSTALL_READY' AND json_extract(c.recovery_state_json,'$.rootHash')=b.root_hash
          AND s.replication_lane_id IN (SELECT value FROM json_each(c.recovery_state_json,'$.installedLanes'))))`).iterate(space)
  for (const row of rows) {
    for (const baseline of legacyBaselines(String(row.genesis_coverage_json))) {
      yield { snapshot_bundle_id: row.snapshot_bundle_id, replication_lane_id: row.replication_lane_id, baseline }
    }
  }
}

/** 全局 READY 只指向最近安装的包。覆盖它之前，将旧包已物化的域保留到该根自己的回执。 */
export function archiveLegacyInstallation(database: DatabaseSync, space: string): void {
  const current = database.prepare(`SELECT c.target_snapshot_bundle_id,c.recovery_state_json,c.created_at
    FROM sync_recovery_capsule c WHERE c.capsule_id=? AND c.sync_space_id=? AND c.reason='SNAPSHOT_INSTALL_READY'
      AND EXISTS(SELECT 1 FROM sync_snapshot_shard s
        WHERE s.snapshot_bundle_id=c.target_snapshot_bundle_id AND s.sync_space_id=c.sync_space_id)`)
    .get('snapshot-install:' + space, space)
  if (!current) return
  const id = 'legacy-install:' + space + ':' + current.target_snapshot_bundle_id
  const prior = database.prepare('SELECT recovery_state_json FROM sync_recovery_capsule WHERE capsule_id=?').get(id)
  const ready = JSON.parse(String(current.recovery_state_json))
  const saved = prior && JSON.parse(String(prior.recovery_state_json))
  const lanes = saved?.rootHash === ready.rootHash ? [...saved.installedLanes, ...ready.installedLanes] : ready.installedLanes
  const encoded = JSON.stringify({ rootHash: ready.rootHash, installedLanes: [...new Set(lanes)].sort() })
  database.prepare(`INSERT INTO sync_recovery_capsule(capsule_id,sync_space_id,target_snapshot_bundle_id,
      coverage_json,operation_ids_json,pending_outbox_ids_json,recovery_state_json,reason,created_at)
    VALUES(?,?,?,'{}','[]','[]',?,'SNAPSHOT_INSTALL_READY',?)
    ON CONFLICT(capsule_id) DO UPDATE SET recovery_state_json=excluded.recovery_state_json,created_at=excluded.created_at`)
    .run(id, space, current.target_snapshot_bundle_id!, encoded, current.created_at!)
}
