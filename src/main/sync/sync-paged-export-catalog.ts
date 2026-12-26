import { PAGED_SNAPSHOT_FORMAT } from '../../shared/sync-paged-snapshot'

/** 合并根首次入目录时没有独立创世会话。原切点和安装证明均按目录和签名清单的固定身份关联。
 * 保留左连接，回收还需要观察那些已经安装、但不是本机作者的头。
 */
export const PAGED_HEAD_ORIGIN = `LEFT JOIN sync_snapshot_bundle origin
    ON origin.snapshot_bundle_id=json_extract(p.manifest_json,'$.sourceSnapshotBundleId')
      AND origin.sync_space_id=b.sync_space_id AND origin.genesis_baseline_id=b.genesis_baseline_id
  LEFT JOIN sync_genesis_session g ON g.genesis_session_id=origin.genesis_session_id AND g.sync_space_id=b.sync_space_id
    AND g.genesis_baseline_id=origin.genesis_baseline_id
  LEFT JOIN sync_device_identity d ON d.singleton_id=1 AND d.device_id=json_extract(p.manifest_json,'$.authorDeviceId')
  LEFT JOIN sync_recovery_capsule c ON c.capsule_id='paged-install:'||b.sync_space_id||':'||b.snapshot_bundle_id
    AND c.sync_space_id=b.sync_space_id AND c.target_snapshot_bundle_id=b.snapshot_bundle_id
    AND c.reason='SNAPSHOT_INSTALL_READY' AND json_extract(c.recovery_state_json,'$.rootHash')=b.root_hash`

/** 旧版可以选择部分域安装：真实同根回执仍属业务观察，不能被未安装的候选替代。 */
export const INSTALLED_PAGED_HEAD = `((b.genesis_session_id=g.genesis_session_id AND b.snapshot_bundle_id NOT LIKE 'snapshot:merge:%')
  OR c.capsule_id IS NOT NULL)`

/** 对外转发合并根还需同根 READY 覆盖完整签名范围，不能仅凭预览或部分域安装记录发页。 */
const COMPLETE_MERGE = `(c.capsule_id IS NOT NULL
    AND json_array_length(c.recovery_state_json,'$.installedLanes')=json_array_length(p.manifest_json,'$.lanes')
    AND NOT EXISTS(SELECT json_extract(value,'$.replicationLaneId') FROM json_each(p.manifest_json,'$.lanes')
      EXCEPT SELECT value FROM json_each(c.recovery_state_json,'$.installedLanes')))`

/** 调用方已匹配同空间、同 ID、同根 VERIFIED 分页及目录；此处只判作者、切点和本机发布资格。 */
export const EXPORTABLE_PAGED_HEAD = `(g.stage='ACTIVE' AND d.device_id IS NOT NULL
  AND json_extract(p.manifest_json,'$.formatVersion')=${PAGED_SNAPSHOT_FORMAT}
  AND json_extract(p.manifest_json,'$.snapshotClass')=b.snapshot_class
  AND json_extract(p.manifest_json,'$.genesisBaselineId')=g.genesis_baseline_id
  AND json_extract(p.manifest_json,'$.crossDbCutId')=g.cross_db_cut_id
  AND CASE WHEN b.snapshot_bundle_id LIKE 'snapshot:merge:%' THEN ${COMPLETE_MERGE}
    ELSE b.genesis_session_id=g.genesis_session_id END)`

/** 一轮维护共用 now，按原切点入目录顺序区分同刻的多次捕获，仅在同一来源内优先已安装合并。 */
export const PAGED_HEAD_ORDER = `b.created_at DESC,origin.rowid DESC,(b.snapshot_bundle_id LIKE 'snapshot:merge:%') DESC`

/** 收窄只派生页面，按 ID 发送与租约回收仍依赖收窄前合并根的完整安装回执。 */
export function pagedMergeRoot(bundle: string): string | undefined {
  if (bundle.startsWith('snapshot:merge:')) return bundle.split(':scope:', 1)[0]
}
