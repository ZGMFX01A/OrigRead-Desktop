import { randomUUID } from 'node:crypto'
import type { SyncIdentityMappingRecord as Mapping } from '../../shared/sync-identity'
import { groupParent } from './sync-business-identity'
import { articleCandidateKey, feedCandidateKey } from './sync-canonical-identity'
import type { LegacyEntity } from './sync-legacy-alias-fields'
import { type InstallDependencies, type InstallScope, SnapshotCorruptedError, SnapshotDependencyMissingError,
  SyncLocalRecoverySnapshotRequiredError } from './sync-snapshot-install-model'

type Kind = 'group' | 'feed' | 'article'
type Fields = Record<string, unknown>
interface Row { type: Kind; id: string; generation: number; fields: Fields }

/** 旧协议的可空文本使用空值表示缺失，不改变非空值的原始大小写。 */
function optionalText(value: unknown): string | null { return value ? String(value) : null }

/** 订阅候选键仅允许由已有的来源类型派生。 */
function feedType(fields: Fields, entitySyncId: string) {
  if (typeof fields.sourceType !== 'string') {
    throw new SnapshotCorruptedError('Feed ' + entitySyncId + ' has no sourceType')
  }
  const sourceType = fields.sourceType.trim().toLowerCase()
  if (!['rss', 'website', 'json'].includes(sourceType)) {
    throw new SnapshotCorruptedError(
      'Feed ' + entitySyncId + ' has unsupported sourceType ' + fields.sourceType
    )
  }
  return sourceType as Parameters<typeof feedCandidateKey>[0]
}

/** 本机主键与业务行属于一次安装批次；删除后的复活沿用原键，不接管另一个已绑定身份。 */
export class SnapshotLibrary {
  private readonly articles: Map<string, Mapping>
  private readonly parents = new Map<string, Mapping>()
  private readonly writeArticle: ReturnType<InstallDependencies['database']['prepare']>
  private readonly aliased: Set<string>

  /** 仅为当前批次加载文章的直接身份和别名命中，别名合并仍读取事务中刚刚插入的行。 */
  constructor(private readonly deps: InstallDependencies, private readonly scope: InstallScope, ids: readonly string[]) {
    this.articles = ids.length ? deps.identities.findBySyncIds(scope.syncSpaceId, 'article', ids) : new Map()
    const aliases = ids.length ? deps.database.prepare(`SELECT alias_sync_id FROM sync_entity_alias
      WHERE sync_space_id=? AND entity_type='article' AND alias_sync_id IN (SELECT value FROM json_each(?))`)
      .all(scope.syncSpaceId, JSON.stringify(ids)) : []
    this.aliased = new Set(aliases.map(row => String(row.alias_sync_id)))
    // 新文章初始化空正文；存量行的本地正文由真实 Blob 存储独立管理。
    this.writeArticle = deps.database.prepare(`INSERT INTO articles(id,account_id,feed_id,title,url,author,published_at,description,
        content_html,full_content_html,image_url,is_unread,is_starred,is_read_later,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET feed_id=excluded.feed_id,title=excluded.title,url=excluded.url,
        author=excluded.author,published_at=excluded.published_at,description=excluded.description,
        content_html=excluded.content_html,image_url=excluded.image_url,is_unread=excluded.is_unread,
        is_starred=excluded.is_starred,is_read_later=excluded.is_read_later,updated_at=excluded.updated_at
      WHERE articles.account_id=excluded.account_id`)
  }

  /** 没有实际别名的文章不需要再次读取组件，映射与投影使用相同的批次索引。 */
  members(type: string, id: string, generation: number) {
    if (type === 'article' && !this.aliased.has(id)) return new Set([id])
    return this.deps.aliases.componentMembers({
      syncSpaceId: this.scope.syncSpaceId, entityType: type as Mapping['entityType'], syncId: id, generation
    })
  }

  /** 单独处理分组、订阅及文章，避免把协议元数据当作本机业务行。 */
  apply(type: Kind, entity: LegacyEntity): void {
    const row = { type, id: entity.entitySyncId, generation: entity.generation ?? 0, fields: entity.fields }
    const mapping = this.mapping(row)
    if (type === 'group') this.group(row, mapping)
    else if (type === 'feed') this.feed(row, mapping)
    else this.article(row, mapping)
  }

  /** 原身份优先，只有无直接映射时才能借用同代别名，拒绝本机已更新的代次。 */
  private mapping(row: Row): Mapping | null {
    const { type, id, generation } = row
    const { syncSpaceId: space, now } = this.scope
    const direct = type === 'article' ? this.articles.get(id) : this.deps.identities.findBySyncId(space, type, id)
    if (!direct && type === 'article' && !this.aliased.has(id)) return null
    if (!direct) return this.deps.aliases.resolveMapping({ syncSpaceId: space, entityType: type, syncId: id, generation })
    if (generation < direct.generation) {
      throw new SyncLocalRecoverySnapshotRequiredError(
        `LOCAL_RECOVERY_REQUIRED: Snapshot ${type} ${id} generation ${generation} is behind local generation ${direct.generation}`
      )
    }
    if (generation === direct.generation) return direct
    const restored = { ...direct, generation, updatedAt: now }
    this.deps.identities.updateMappings([restored])
    if (type === 'article') this.articles.set(id, restored)
    return restored
  }

  /** 新身份才分配本机映射，修改 URL 或恢复已删行不重算原候选键。 */
  private insert(row: Row, localId: string, canonicalKey: string | null): void {
    const { now, syncSpaceId } = this.scope
    const mapping = { syncSpaceId, entityType: row.type, localId, syncId: row.id, generation: row.generation,
      canonicalKey, createdAt: now, updatedAt: now }
    this.deps.identities.insertMapping(mapping)
    if (row.type === 'article') this.articles.set(row.id, mapping)
  }

  /** 分组仅同步名称；默认组标志和本机排序不能因重装被重置。 */
  private group(row: Row, mapping: Mapping | null): void {
    const localId = mapping?.localId ?? randomUUID()
    const result = this.deps.database.prepare(`INSERT INTO groups(id,account_id,name) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE groups.account_id=excluded.account_id`)
      .run(localId, this.scope.localAccountId, String(row.fields.name ?? 'Group'))
    if (!result.changes) throw new SnapshotCorruptedError('Group belongs to another account')
    if (!mapping) this.insert(row, localId, null)
  }

  /** 旧单包可使用 groupId，显式父代次必须非负且可精确表示。 */
  private groupReference(feed: string, fields: Record<string, unknown>) {
    const id = String(fields.groupSyncId ?? fields.groupId ?? '')
    if (!id.trim()) throw new SnapshotCorruptedError('Feed ' + feed + ' has no groupSyncId')
    const generation = fields.groupGeneration == null ? null : Number(fields.groupGeneration)
    if (generation != null && (!Number.isSafeInteger(generation) || generation < 0)) {
      throw new SnapshotCorruptedError('Feed ' + feed + ' has invalid groupGeneration')
    }
    return { id, generation }
  }

  /** 订阅必须指向当前账户中同代且存活的组，不能用本地默认组替代缺失依赖。 */
  private snapshotGroup(scope: { localAccountId: number; syncSpaceId: string }, feed: string, fields: Record<string, unknown>): string {
    const { id, generation } = this.groupReference(feed, fields)
    const { mapping, deleted } = groupParent({ database: this.deps.database, identities: this.deps.identities, aliases: this.deps.aliases },
      scope.syncSpaceId, { id, generation })
    if (deleted || !mapping) throw new SnapshotDependencyMissingError(`Missing group dependency ${id} for feed ${feed}`)
    if (mapping.generation !== (generation ?? 0)) {
      throw new SnapshotCorruptedError(`Feed ${feed} references group ${id} generation ${generation}, but mapping is generation ${mapping.generation}`)
    }
    const group = this.deps.database.prepare('SELECT 1 FROM groups WHERE id=? AND account_id=?').get(mapping.localId, scope.localAccountId)
    if (!group) throw new SnapshotDependencyMissingError(`Missing group dependency ${id} for feed ${feed}`)
    return mapping.localId
  }

  /** 同 URL 候选中只接受未被该空间占用的本机订阅。 */
  private unpairedFeed(url: string): string | undefined {
    if (!url) return
    const row = this.deps.database.prepare(`SELECT f.id FROM feeds f WHERE f.account_id=? AND f.url=?
      AND NOT EXISTS(SELECT 1 FROM sync_identity_mapping m WHERE m.sync_space_id=?
        AND m.entity_type='feed' AND m.local_id=f.id) LIMIT 1`)
      .get(this.scope.localAccountId, url, this.scope.syncSpaceId)
    return row ? String(row.id) : undefined
  }

  /** 复用原主键和创建时间，只有新身份会记录候选键。 */
  private feed(row: Row, mapping: Mapping | null): void {
    const { fields, id } = row
    const { localAccountId, now } = this.scope
    const groupLocalId = this.snapshotGroup(this.scope, id, fields)
    const sourceType = feedType(fields, id)
    const url = String(fields.url ?? '')
    const localId = mapping?.localId ?? this.unpairedFeed(url) ?? randomUUID()
    const result = this.deps.database.prepare(`INSERT INTO feeds(id,account_id,group_id,name,url,source_page_url,source_type,icon,
        is_notification,is_full_content,is_browser,dynamic_rendering,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET group_id=excluded.group_id,name=excluded.name,url=excluded.url,
        source_page_url=excluded.source_page_url,source_type=excluded.source_type,icon=excluded.icon,
        is_notification=excluded.is_notification,is_full_content=excluded.is_full_content,is_browser=excluded.is_browser,
        dynamic_rendering=excluded.dynamic_rendering,updated_at=excluded.updated_at
      WHERE feeds.account_id=excluded.account_id`)
      .run(localId, localAccountId, groupLocalId, String(fields.name ?? 'Feed'), url, optionalText(fields.sourcePageUrl),
        sourceType, optionalText(fields.icon), Number(Boolean(fields.isNotification)), Number(Boolean(fields.isFullContent)),
        Number(Boolean(fields.isBrowser)), Number(Boolean(fields.dynamicRendering)), Number(fields.createdAt ?? now), Number(fields.updatedAt ?? now))
    if (!result.changes) throw new SnapshotCorruptedError('Feed belongs to another account')
    if (!mapping) this.insert(row, localId, feedCandidateKey(sourceType, url))
  }

  /** 同批文章共享父订阅证明；不同父代次必须独立解析。 */
  private articleFeed({ fields, id }: Row): Mapping {
    const feed = optionalText(fields.feedSyncId) ?? optionalText(fields.feedId)
    if (!feed) throw new SnapshotDependencyMissingError(`Article ${id} missing feedSyncId`)
    const generation = Number(fields.feedGeneration ?? 0)
    if (!Number.isSafeInteger(generation) || generation < 0) throw new SnapshotCorruptedError(`Article ${id} has invalid feedGeneration`)
    const key = generation + ':' + feed
    const cached = this.parents.get(key)
    if (cached) return cached
    const parent = this.deps.aliases.resolveMapping({
      syncSpaceId: this.scope.syncSpaceId, entityType: 'feed', syncId: feed, generation
    })
    if (!parent) throw new SnapshotDependencyMissingError(`Missing feed dependency ${feed} for article ${id}`)
    const exists = this.deps.database.prepare('SELECT 1 FROM feeds WHERE id=? AND account_id=?')
      .get(parent.localId, this.scope.localAccountId)
    if (!exists) throw new SnapshotDependencyMissingError(`Missing local feed ${parent.localId} for article ${id}`)
    this.parents.set(key, parent)
    return parent
  }

  /** 更新业务列后按已验签摘要物化正文，不覆盖本地阅读历史。 */
  private article(row: Row, mapping: Mapping | null): void {
    const { localAccountId, syncSpaceId, now } = this.scope
    const { fields, id, generation } = row
    const parent = this.articleFeed(row)
    const url = optionalText(fields.url)
    const localId = mapping?.localId ?? randomUUID()
    const result = this.writeArticle.run(localId, localAccountId, parent.localId, String(fields.title ?? ''), url,
      optionalText(fields.author), fields.publishedAt ? Number(fields.publishedAt) : null, String(fields.description ?? ''),
      optionalText(fields.contentHtml), optionalText(fields.imageUrl), Number(Boolean(fields.isUnread)),
      Number(Boolean(fields.isStarred)), Number(Boolean(fields.isReadLater)), Number(fields.createdAt ?? now), Number(fields.updatedAt ?? now))
    if (!result.changes) throw new SnapshotCorruptedError('Article belongs to another account')
    if (!mapping) this.insert(row, localId, articleCandidateKey(parent.canonicalKey, url))
    const hash = optionalText(fields.fullContentHash)
    if (hash) this.deps.businessApplier?.blobs.materializeSnapshot({ space: syncSpaceId, id, generation, account: localAccountId, localId, hash })
  }
}
