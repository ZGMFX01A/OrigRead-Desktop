import type { DatabaseSync } from 'node:sqlite'
import { coverageDominates, type SyncCoverage } from '../../shared/sync-protocol'
import { SNAPSHOT_INDEX_VERSION } from './sync-snapshot-validation-cache'
import { EXPORTABLE_PAGED_HEAD, INSTALLED_PAGED_HEAD, PAGED_HEAD_ORDER, PAGED_HEAD_ORIGIN, pagedMergeRoot } from './sync-paged-export-catalog'

interface Head {
  bundle: string
  group: string
  updated: number
  coverage: SyncCoverage
  observations: Set<string>
  installed: boolean
  exportable: boolean
  publicationRank: number
  revision: number
}
export interface Retirement { bundle: string; revision: number }
export interface Collection { space: string; cutoff: number; protected: ReadonlySet<string> }

/** 一次读取本空间的有效索引回执、覆盖前缀和目录角色，不在两两比较时重新加载页面清单。 */
function verifiedHeads(database: DatabaseSync, space: string): Map<string, Head> {
  const rows = database.prepare(`SELECT p.snapshot_bundle_id AS bundle,p.updated_at,r.revision,
      json_extract(p.manifest_json,'$.coverage') AS coverage,
      json_extract(p.manifest_json,'$.snapshotClass') AS class,json_extract(p.manifest_json,'$.policyHash') AS policy,
      ${EXPORTABLE_PAGED_HEAD} AS exportable, ${INSTALLED_PAGED_HEAD} AS installed,
      row_number() OVER (ORDER BY ${PAGED_HEAD_ORDER},b.rowid DESC) AS publication_rank
    FROM sync_paged_snapshot p
    JOIN sync_snapshot_revision r ON r.bundle_id=p.snapshot_bundle_id
    JOIN sync_snapshot_index_receipt i ON i.bundle=r.bundle_id AND i.revision=r.revision
    LEFT JOIN sync_snapshot_bundle b ON b.snapshot_bundle_id=p.snapshot_bundle_id AND b.sync_space_id=p.sync_space_id
      AND b.root_hash=i.root
    ${PAGED_HEAD_ORIGIN}
    WHERE p.sync_space_id=? AND p.state='VERIFIED' AND i.index_version=? AND i.root=json_extract(p.manifest_json,'$.rootHash')
      AND p.snapshot_bundle_id=json_extract(p.manifest_json,'$.snapshotBundleId')
      AND p.sync_space_id=json_extract(p.manifest_json,'$.syncSpaceId')
    ORDER BY p.updated_at DESC,publication_rank`).all(space, SNAPSHOT_INDEX_VERSION)
  const heads = new Map<string, Head>()
  for (const row of rows) {
    const coverage = JSON.parse(String(row.coverage)) as SyncCoverage
    // 经过签名清单验证，coverage 的键与完整 lane 集合一一对应；零前缀域也参与分组。
    const group = JSON.stringify([row.class, row.policy, Object.keys(coverage).sort()])
    const bundle = String(row.bundle)
    heads.set(bundle, { bundle, group, updated: Number(row.updated_at), coverage, observations: new Set(),
      installed: !!row.installed, exportable: !!row.exportable, publicationRank: Number(row.publication_rank),
      revision: Number(row.revision) })
  }
  return heads
}

/** 同一 Genesis 在不同域的观察独立。只取轻量标识，未安装根不能成为业务观察的唯一证据。 */
function addObservations(database: DatabaseSync, space: string, heads: Map<string, Head>): void {
  const rows = database.prepare(`SELECT r.snapshot_bundle_id,r.replication_lane_id,
      json_extract(r.record_json,'$.value.genesisBaselineId') AS baseline
    FROM sync_paged_snapshot p JOIN sync_paged_snapshot_record r USING(snapshot_bundle_id)
    WHERE p.sync_space_id=? AND p.state='VERIFIED' AND r.kind='GENESIS'`).iterate(space)
  for (const row of rows) {
    heads.get(String(row.snapshot_bundle_id))?.observations.add(JSON.stringify([row.replication_lane_id, row.baseline]))
  }
}

/** 只有同样可导出、同样已安装的后继才能替代原角色。不可比较的头各自保留。 */
function covers(next: Head, previous: Head): boolean {
  // 已发布的头按 LAN 公告顺序比较。外来根或后来重接收的旧页不能取代本机最新可转发头。
  if (previous.exportable) {
    if (!next.exportable || next.publicationRank >= previous.publicationRank) return false
  } else if (next.updated <= previous.updated) return false
  if (previous.installed && !next.installed) return false
  if (!coverageDominates(next.coverage, previous.coverage)) return false
  for (const id of previous.observations) if (!next.observations.has(id)) return false
  return true
}

/** 按发布时间倒序维护每组未被支配的前沿；被支配根不会再作为其他退役决定的唯一依据。 */
export function dominatedSnapshots(database: DatabaseSync, input: Collection): Retirement[] {
  const heads = verifiedHeads(database, input.space)
  addObservations(database, input.space, heads)
  // GET 仅续期正在消费的签名视图。保护它依赖的合并回执也只需遍历现有租约和作业，不新增永久依赖。
  const retained = new Set(input.protected)
  for (const bundle of input.protected) {
    const root = pagedMergeRoot(bundle)
    if (root) retained.add(root)
  }
  const frontier = new Map<string, Head[]>()
  const retirements: Retirement[] = []
  for (const head of heads.values()) {
    const group = frontier.get(head.group) ?? []
    if (!group.some(next => covers(next, head))) {
      group.push(head)
      frontier.set(head.group, group)
      continue
    }
    if (head.updated <= input.cutoff && !retained.has(head.bundle)) retirements.push(head)
  }
  return retirements
}

/** 保护真实输入、当前基线、未完成安装与传输；历史 READY 仍须通过完整支配判断才能退役。 */
export function snapshotDependencies(database: DatabaseSync, space: string, cutoff: number): Set<string> {
  const rows = database.prepare(`SELECT bundle_id FROM sync_snapshot_lease
    UNION SELECT bundle_id FROM sync_snapshot_job_input
    UNION SELECT target_snapshot_bundle_id FROM sync_recovery_capsule WHERE sync_space_id=? AND
      (created_at>? OR reason<>'SNAPSHOT_INSTALL_READY' OR capsule_id<>'paged-install:'||sync_space_id||':'||target_snapshot_bundle_id)
    UNION SELECT snapshot_bundle_id FROM sync_snapshot_stream_stage WHERE sync_space_id=? AND state='COMMITTING'
    UNION SELECT 'snapshot:'||g.genesis_baseline_id FROM sync_local_space_binding b
      JOIN sync_genesis_session g USING(genesis_session_id) WHERE b.sync_space_id=?`).all(space, cutoff, space, space)
  return new Set(rows.map(row => String(row.bundle_id)))
}
