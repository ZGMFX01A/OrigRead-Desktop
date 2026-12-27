import type { DatabaseSync } from 'node:sqlite'
import type { SyncPayloadBlobRef } from '../../shared/sync-protocol'
import type { GenesisEntity, GenesisSource, FixedGenesis } from './sync-genesis-model'
import { articleFullContentBlobRef, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND } from './sync-blob-payload'
import type { DesktopSyncBlobStateService } from './sync-blob-state'

type Row = Record<string, unknown>
export interface GenesisRows extends GenesisSource, FixedGenesis {
  readonly database: DatabaseSync
  readonly blobState: DesktopSyncBlobStateService
  readonly deferred: boolean
}

/** 正文和聊天附件共用已验证文件的登记流程；引用归属必须是当前实体代次。 */
export function registerGenesisBlob(input: GenesisRows, owner: Omit<GenesisEntity, 'fields'>, ref: SyncPayloadBlobRef): void {
  const { blobState, cut } = input
  const lane = owner.entityType === 'article' ? 'ARTICLE_STATE' : 'AI_HISTORY'
  blobState.registerManifest(ref.manifest, 'READY', cut.capturedAt)
  blobState.markReadyVerified(ref.manifest.hash, ref.manifest.totalBytes, cut.capturedAt)
  blobState.replaceOwnerReference(cut.syncSpaceId, {
    replicationLaneId: lane, ownerEntityType: owner.entityType, ownerEntitySyncId: owner.entitySyncId,
    ownerEntityGeneration: owner.generation, referenceKind: ref.referenceKind, hash: ref.manifest.hash
  }, cut.capturedAt)
}

/** LEFT JOIN 保留缺映射的真实业务行，不能因内连接静默丢失。 */
function identity(type: string, row: Row) {
  if (!row.sync_id) throw new Error(`Missing Genesis mapping for ${type}/${row.id}`)
  return { entityType: type, entitySyncId: String(row.sync_id), generation: Number(row.generation) }
}

/** 父映射与订阅同游标读取；缺失父关系按既有 nullable 协议输出。 */
export function* libraryRows({ database, cut, account }: GenesisRows): Generator<GenesisEntity> {
  const groups = database.prepare(`SELECT g.id,g.name,m.sync_id,m.generation FROM groups g
    LEFT JOIN sync_identity_mapping m ON m.sync_space_id=? AND m.entity_type='group' AND m.local_id=g.id
    WHERE g.account_id=? ORDER BY g.id`).iterate(cut.syncSpaceId, account)
  for (const row of groups) yield { ...identity('group', row), fields: { name: String(row.name) } }
  const feeds = database.prepare(`SELECT f.id,f.name,f.url,f.source_type,f.icon,f.is_notification,f.is_full_content,f.is_browser,
      m.sync_id,m.generation,p.sync_id AS parent_id,p.generation AS parent_generation FROM feeds f
    LEFT JOIN sync_identity_mapping m ON m.sync_space_id=? AND m.entity_type='feed' AND m.local_id=f.id
    LEFT JOIN sync_identity_mapping p ON p.sync_space_id=m.sync_space_id AND p.entity_type='group' AND p.local_id=f.group_id
    WHERE f.account_id=? ORDER BY f.id`).iterate(cut.syncSpaceId, account)
  for (const row of feeds) yield { ...identity('feed', row), fields: {
    groupSyncId: row.parent_id, groupGeneration: row.parent_generation, name: String(row.name), url: String(row.url),
    sourceType: String(row.source_type), icon: row.icon == null ? null : String(row.icon),
    isNotification: Number(row.is_notification) === 1, isFullContent: Number(row.is_full_content) === 1,
    isBrowser: Number(row.is_browser) === 1
  } }
}

/** 同步兼容入口为旧内联正文生成引用；冻结 Worker 只消费准备期已登记的正文。 */
function articleHash(input: GenesisRows, row: Row, owner: Omit<GenesisEntity, 'fields'>) {
  const content = row.full_content_html as string | null
  if (!content?.trim()) return row.body_hash
  if (!input.localBlobStore) throw new Error('Genesis article content requires the local Blob store')
  const ref = articleFullContentBlobRef(content)
  input.localBlobStore.putUtf8Text(ref, content)
  registerGenesisBlob(input, owner, ref)
  return ref.manifest.hash
}

/** 单条游标联取文章、父身份和最新正文引用，避免逐篇查询及冻结后重复加载全文。 */
export function* articleRows(input: GenesisRows): Generator<GenesisEntity> {
  const content = input.deferred ? 'NULL' : 'a.full_content_html'
  const articles = input.database.prepare(`SELECT a.id,a.title,a.url,a.author,a.published_at,a.description,a.content_html,
      ${content} AS full_content_html,a.image_url,a.is_unread,a.is_starred,a.is_read_later,
      m.sync_id,m.generation,f.sync_id AS parent_id,f.generation AS parent_generation,
      (SELECT hash FROM sync_blob_reference r WHERE r.sync_space_id=m.sync_space_id AND r.replication_lane_id='ARTICLE_STATE'
        AND r.owner_entity_type='article' AND r.owner_entity_sync_id=m.sync_id AND r.owner_entity_generation=m.generation
        AND r.reference_kind=? ORDER BY r.created_at DESC LIMIT 1) AS body_hash
    FROM articles a LEFT JOIN sync_identity_mapping m ON m.sync_space_id=? AND m.entity_type='article' AND m.local_id=a.id
    LEFT JOIN sync_identity_mapping f ON f.sync_space_id=m.sync_space_id AND f.entity_type='feed' AND f.local_id=a.feed_id
    WHERE a.account_id=? ORDER BY a.id`).iterate(SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND, input.cut.syncSpaceId, input.account)
  for (const row of articles) {
    const owner = identity('article', row)
    yield { ...owner, fields: {
      feedSyncId: row.parent_id, feedGeneration: row.parent_generation,
      title: String(row.title), url: row.url, author: row.author, publishedAt: row.published_at,
      description: String(row.description), contentHtml: row.content_html, fullContentHash: articleHash(input, row, owner),
      imageUrl: row.image_url, isUnread: Number(row.is_unread) === 1, isStarred: Number(row.is_starred) === 1,
      isReadLater: Number(row.is_read_later) === 1
    } }
  }
}
