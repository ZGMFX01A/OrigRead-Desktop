import type { DatabaseSync } from 'node:sqlite'
import type { SyncSnapshotRecord } from '../../shared/sync-paged-snapshot'
import type { ChangeIdentity, MutationPorts } from './sync-local-mutation'
import { projectParentGeneration } from './sync-paged-entity-dependencies'
import { resolvePagedField } from './sync-paged-field-resolver'
import { sameRelationOrigin } from './sync-signed-fields'
import { SyncVersionToken } from './sync-version-token'

export interface ArticleParent {
  feedId: string
  generation: number
}

export interface MissingArticle {
  subject: ChangeIdentity
  members: readonly string[]
}

interface ParentValue {
  valueJson: string
  versionToken: string
}

/** 缺代次只能解释为首代；字符串数字按现有阅读库协议投影，不向别的来源借用代次。 */
export function articleParent(id: ParentValue, generation?: ParentValue): ArticleParent {
  const feedId = JSON.parse(id.valueJson)
  const raw = generation ? JSON.parse(generation.valueJson) : null
  const value = projectParentGeneration('article', 'feedGeneration', raw) ?? 0
  if (typeof feedId !== 'string' || !feedId || !Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error('Invalid synchronized article parent')
  }
  return { feedId, generation: Number(value) }
}

/** 首次开空间只在导出端产生 Genesis 字段；只对缺业务行且无活库父证据的本代身份查原快照。 */
export function* capturedArticleParents(ports: MutationPorts, space: string, missing: MissingArticle[]) {
  if (!missing.length) return
  const { paged, legacy } = ports.runtime.snapshots.observedArticleBundles(space)
  const requested = new Map<string, MissingArticle>()
  const identities: [string, number][] = []
  for (const item of missing) {
    for (const id of item.members) {
      identities.push([id, item.subject.generation])
      requested.set(item.subject.generation + ':' + id, item)
    }
  }
  const keys = JSON.stringify(identities)
  const candidates = new Map<MissingArticle, SyncSnapshotRecord[]>()
  for (const row of snapshotParents(ports.database, keys, { paged, legacy })) {
    const value = JSON.parse(String(row.field)) as Record<string, unknown>
    // 原操作的有效性由活库授权和撤销记录决定，历史快照不能重新承认已撤销的操作。
    if (SyncVersionToken.source(String(value.versionToken)) !== 'GENESIS') continue
    const item = requested.get(String(value.entityGeneration) + ':' + value.entitySyncId)
    if (!item) throw new Error('SNAPSHOT_CORRUPTED: article field identity differs from index')
    const fields = candidates.get(item) ?? []
    fields.push({ kind: 'FIELD_VERSION', key: String(value.versionToken), value })
    candidates.set(item, fields)
  }
  for (const [item, fields] of candidates) {
    const parent = snapshotWinner(fields)
    if (parent) yield { subject: item.subject, parent }
  }
}

/** 分页按实体复合索引定位两列；旧单包每片只解析一遍，不把文章正文或其它域带入 JS。 */
function* snapshotParents(database: DatabaseSync, keys: string, bundles: { paged: string[]; legacy: string[] }) {
  if (bundles.paged.length) {
    yield* database.prepare(`SELECT json_extract(r.record_json,'$.value') AS field
      FROM json_each(?) bundle CROSS JOIN json_each(?) wanted CROSS JOIN sync_paged_snapshot_record r
      WHERE r.snapshot_bundle_id=bundle.value AND r.replication_lane_id='ARTICLE_STATE'
        AND r.entity_type='article' AND r.entity_sync_id=json_extract(wanted.value,'$[0]')
        AND r.generation=json_extract(wanted.value,'$[1]') AND r.kind='FIELD_VERSION'
        AND r.field_id IN ('feedSyncId','feedGeneration')`).iterate(JSON.stringify(bundles.paged), keys)
  }
  if (bundles.legacy.length) {
    yield* database.prepare(`SELECT f.value AS field FROM sync_snapshot_shard s
      CROSS JOIN json_each(s.field_version_state_json) f
      WHERE s.snapshot_bundle_id IN (SELECT value FROM json_each(?)) AND s.replication_lane_id='ARTICLE_STATE'
        AND json_extract(f.value,'$.entityType')='article'
        AND json_extract(f.value,'$.fieldId') IN ('feedSyncId','feedGeneration')
        AND (json_extract(f.value,'$.entitySyncId'),json_extract(f.value,'$.entityGeneration'))
          IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))`)
      .iterate(JSON.stringify(bundles.legacy), keys)
  }
}

/** 同一组件的多份已观察切点按正式字段裁决，不用快照创建时间或读取顺序选择父级。 */
function snapshotWinner(fields: SyncSnapshotRecord[]): ArticleParent | undefined {
  const ids = fields.filter(row => row.value.fieldId === 'feedSyncId')
  if (!ids.length) return
  const winner = resolvePagedField({ fieldId: 'feedSyncId', records: () => ids }).value
  const generation = fields.find(row => row.value.fieldId === 'feedGeneration'
    && row.value.entitySyncId === winner.entitySyncId
    && sameRelationOrigin(String(row.value.versionToken), String(winner.versionToken)))
  return articleParent(winner as unknown as ParentValue, generation?.value as unknown as ParentValue | undefined)
}
