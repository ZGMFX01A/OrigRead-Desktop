import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncCoverageVector } from '../../shared/sync-protocol'
import { canonicalJson } from './sync-operation-canonicalizer'
import { SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND } from './sync-blob-payload'
import { SyncRebaseUnsafeError, type InstallRepositories, type LegacyInstall } from './sync-snapshot-install-model'

/** 旧端恢复胶囊固定为第一版结构，不能省略未映射的本地行。 */
const RECOVERY_VERSION = 1
interface Identity { entityType: string; syncId: string; generation: number; canonicalKey: string | null }
interface Capture {
  readonly deps: InstallRepositories
  readonly accountId: number
  readonly syncSpaceId: string
  lookup(type: string, localId: string): Identity | undefined
}

/** 恢复胶囊中的操作清单包括未决日志；只提取身份和 Dot，不再为清单装载 payload。 */
function recoveryIds(database: DatabaseSync, input: LegacyInstall): string[] {
  const ids: string[] = []
  const rows = database.prepare(`SELECT operation_id,replication_lane_id,actor_incarnation_id,sequence
    FROM sync_operation_log WHERE sync_space_id=?`).iterate(input.syncSpaceId)
  for (const row of rows) {
    const lane = String(row.replication_lane_id)
    if (!input.selected.has(lane)) continue
    const prefix = input.bundle.coverage[lane]?.[String(row.actor_incarnation_id)] ?? 0
    if (Number(row.sequence) > prefix) ids.push(String(row.operation_id))
  }
  return ids.sort()
}

/** 在覆盖本机业务状态前保存原始恢复材料，缺少依赖时仍可从本机诊断和恢复。 */
export function persistRecoveryCapsule(deps: InstallRepositories, input: LegacyInstall,
  recovery: { previous: SyncCoverageVector; reason: string; pendingOutboxIds?: string[] }): void {
  const { previous, reason, pendingOutboxIds = [] } = recovery
  const operationIds = recoveryIds(deps.database, input)
  const recoveryStateJson = captureState(deps, input, previous)
  deps.database.prepare(`
    INSERT INTO sync_recovery_capsule(
      capsule_id,sync_space_id,target_snapshot_bundle_id,coverage_json,
      operation_ids_json,pending_outbox_ids_json,recovery_state_json,reason,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?)
  `).run(
    `recovery:${randomUUID()}`,
    input.syncSpaceId,
    input.snapshotBundleId,
    canonicalJson(JSON.stringify(previous)),
    canonicalJson(JSON.stringify(operationIds)),
    canonicalJson(JSON.stringify([...pendingOutboxIds].sort())),
    recoveryStateJson,
    reason,
    input.now
  )
}

/** 本机映射只扫描一次，序列化仍按旧端的类型与同步 ID 排序。 */
function captureState(deps: InstallRepositories, input: LegacyInstall, coverage: SyncCoverageVector): string {
  const { database } = deps
  const { syncSpaceId, localAccountId: accountId } = input
  const identities = new Map<string, Map<string, Identity>>()
  const mappings: Identity[] = []
  const rows = database.prepare(`SELECT entity_type,local_id,sync_id,canonical_key,generation
    FROM sync_identity_mapping WHERE sync_space_id=? ORDER BY entity_type,sync_id`).iterate(syncSpaceId)
  for (const row of rows) {
    const entityType = String(row.entity_type)
    const item = { entityType, syncId: String(row.sync_id), generation: Number(row.generation),
      canonicalKey: row.canonical_key == null ? null : String(row.canonical_key) }
    const bucket = identities.get(entityType) ?? new Map<string, Identity>()
    bucket.set(String(row.local_id), item)
    identities.set(entityType, bucket)
    mappings.push(item)
  }
  const context: Capture = { deps, accountId, syncSpaceId, lookup: (type, id) => identities.get(type)?.get(id) }
  const feeds = captureFeeds(context)
  const entities = captureConfig(context, new Set(feeds.map(feed => feed.localId)))
  return canonicalJson(JSON.stringify({
    schemaVersion: RECOVERY_VERSION, mappings, coverage,
    libraryState: { schemaVersion: RECOVERY_VERSION, groups: captureGroups(context), feeds },
    articleState: { schemaVersion: RECOVERY_VERSION, articles: captureArticles(context) },
    configRulesJson: deps.articleFilters?.exportRules() ?? '{"schemaVersion":1,"rules":[]}',
    configStateJson: canonicalJson(JSON.stringify({ schemaVersion: RECOVERY_VERSION, entities })),
    ...registers(database, syncSpaceId)
  }))
}

/** 保留本机默认组与排序；它们不能从远端业务字段推断。 */
function captureGroups({ deps, accountId, lookup }: Capture) {
  return (deps.database.prepare('SELECT id,name,sort_order,is_default FROM groups WHERE account_id=? ORDER BY id')
    .all(accountId) as unknown as Array<Record<string, unknown>>)
    .map((row) => ({
      localId: String(row.id),
      syncId: lookup('group', String(row.id))?.syncId ?? null,
      name: String(row.name),
      sortOrder: Number(row.sort_order),
      isDefault: Number(row.is_default) === 1
    }))
}

/** 父组的身份与代次来自同一行。 */
function captureFeeds({ deps, accountId, lookup }: Capture) {
  return (deps.database.prepare(
    'SELECT id,group_id,name,url,source_page_url,source_type,icon,is_notification,is_full_content,is_browser,dynamic_rendering,created_at,updated_at FROM feeds WHERE account_id=? ORDER BY id'
  ).all(accountId) as unknown as Array<Record<string, unknown>>)
    .map((row) => ({
      localId: String(row.id),
      syncId: lookup('feed', String(row.id))?.syncId ?? null,
      groupSyncId: lookup('group', String(row.group_id))?.syncId ?? null,
      groupGeneration: lookup('group', String(row.group_id))?.generation ?? null,
      groupLocalId: String(row.group_id),
      name: String(row.name),
      url: String(row.url),
      sourcePageUrl: row.source_page_url == null ? null : String(row.source_page_url),
      sourceType: String(row.source_type),
      icon: row.icon == null ? null : String(row.icon),
      isNotification: Number(row.is_notification) === 1,
      isFullContent: Number(row.is_full_content) === 1,
      isBrowser: Number(row.is_browser) === 1,
      dynamicRendering: Number(row.dynamic_rendering) === 1,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }))
}

/** 正文引用按原有的代次与创建时间优先级批读，不再逐篇查找。 */
function articleHashes(database: DatabaseSync, syncSpaceId: string) {
  const hashes = new Map<string, string>()
  const references = database.prepare(`SELECT owner_entity_sync_id,hash FROM sync_blob_reference
    WHERE sync_space_id=? AND replication_lane_id='ARTICLE_STATE' AND owner_entity_type='article' AND reference_kind=?
    ORDER BY owner_entity_sync_id,owner_entity_generation DESC,created_at DESC`)
    .iterate(syncSpaceId, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND)
  for (const row of references) {
    const id = String(row.owner_entity_sync_id)
    if (!hashes.has(id)) hashes.set(id, String(row.hash))
  }
  return hashes
}

/** 读取正文和本机阅读状态，保持旧版胶囊的空值约定。 */
function captureArticles({ deps, accountId, syncSpaceId, lookup }: Capture) {
  const hashes = articleHashes(deps.database, syncSpaceId)
  return (deps.database.prepare(
    'SELECT id,feed_id,title,url,author,published_at,description,content_html,image_url,is_unread,is_starred,is_read_later,created_at,updated_at FROM articles WHERE account_id=? ORDER BY id'
  ).all(accountId) as unknown as Array<Record<string, unknown>>)
    .map((row) => {
      const localId = String(row.id)
      const syncId = lookup('article', localId)?.syncId ?? null
      const fullContentHash = syncId == null ? null : hashes.get(syncId) ?? null
      return {
        localId,
        syncId,
        ...feedReference(lookup('feed', String(row.feed_id))),
        feedLocalId: String(row.feed_id),
        title: String(row.title),
        url: row.url == null ? null : String(row.url),
        author: row.author == null ? null : String(row.author),
        publishedAt: row.published_at == null ? null : Number(row.published_at),
        description: String(row.description),
        contentHtml: row.content_html == null ? null : String(row.content_html),
        fullContentHash,
        imageUrl: row.image_url == null ? null : String(row.image_url),
        isUnread: Number(row.is_unread) === 1,
        isStarred: Number(row.is_starred) === 1,
        isReadLater: Number(row.is_read_later) === 1,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at)
      }
    })
}

/** 保持原 SQL 列名与排序，已有恢复工具直接读取这些记录。 */
function registers(database: DatabaseSync, syncSpaceId: string) {
  const fieldVersions = database.prepare(
    'SELECT entity_type,entity_sync_id,field_id,entity_generation,version_token,source_operation_id,value_json FROM sync_field_version WHERE sync_space_id=? ORDER BY entity_type,entity_sync_id,field_id'
  ).all(syncSpaceId)
  const rollbackBaselines = database.prepare(
    'SELECT entity_type,entity_sync_id,entity_generation,field_id,value_json FROM sync_field_rollback_baseline WHERE sync_space_id=? ORDER BY entity_type,entity_sync_id,entity_generation,field_id'
  ).all(syncSpaceId)
  const tombstones = database.prepare(
    'SELECT entity_type,entity_sync_id,generation,version_token,deleted_at,source_operation_id FROM sync_entity_tombstone WHERE sync_space_id=? ORDER BY entity_type,entity_sync_id'
  ).all(syncSpaceId)
  const aliasEdges = database.prepare(
    'SELECT entity_type,left_sync_id,left_generation,right_sync_id,right_generation,source_operation_id FROM sync_alias_edge WHERE sync_space_id=? ORDER BY entity_type,left_generation,left_sync_id,right_sync_id'
  ).all(syncSpaceId)
  return { fieldVersions, rollbackBaselines, tombstones, aliasEdges }
}

/** 配置身份在创世时已经分配；未建映射不能编造一个用于恢复的 ID。 */
function configIdentity(context: Capture, key: [string, string], label: string) {
  const [entityType, localId] = key
  const mapping = context.lookup(entityType, localId)
  if (!mapping) throw new SyncRebaseUnsafeError('REBASE_UNSAFE: ' + label + ' has no Sync identity')
  return { entityType, entitySyncId: mapping.syncId, generation: mapping.generation }
}

/** 过滤规则引用订阅的身份及代次必须来自同一份本机映射。 */
function* captureFilters(context: Capture) {
  for (const rule of context.deps.articleFilters?.getAll() ?? []) {
    const feed = rule.feedId == null ? null : context.lookup('feed', rule.feedId)
    if (rule.feedId != null && !feed) {
      throw new SyncRebaseUnsafeError('REBASE_UNSAFE: filter rule ' + rule.id + ' references unmapped feed ' + rule.feedId)
    }
    yield { ...configIdentity(context, ['filter_rule', rule.id], 'filter rule ' + rule.id),
      fields: { keyword: rule.keyword, feedSyncId: feed?.syncId ?? null, feedGeneration: feed?.generation ?? null,
        feedName: rule.feedName, type: rule.type, enabled: rule.enabled } }
  }
}

/** 记录全局规则和订阅侧配置，复用已捕获的本机身份目录。 */
function captureConfig(context: Capture, feeds: Set<string>) {
  const { deps } = context
  const entities = []
  for (const item of captureFilters(context)) entities.push(item)
  for (const rule of deps.websiteRules?.listSyncRules() ?? []) {
    entities.push({ ...configIdentity(context, ['website_rule', rule.id], 'website rule ' + rule.id), fields: { rule } })
  }
  for (const rule of deps.jsonRules?.listSyncRules() ?? []) {
    entities.push({ ...configIdentity(context, ['json_rule', rule.id], 'JSON rule ' + rule.id), fields: { rule } })
  }
  if (deps.rssHubSettings) {
    entities.push({ ...configIdentity(context, ['rsshub_settings', 'rsshub-settings'], 'RSSHub settings'),
      fields: { settings: deps.rssHubSettings.current() } })
  }
  for (const entity of feedConfig(context, feeds)) entities.push(entity)
  return entities.sort((a, b) => a.entityType.localeCompare(b.entityType) || a.entitySyncId.localeCompare(b.entitySyncId))
}

/** 订阅配置按父身份持久化，不能把本地 Feed 主键当作同步主键。 */
function* feedConfig(context: Capture, feeds: Set<string>) {
  const { deps, accountId, lookup } = context
  for (const [id, item] of deps.websiteParsePreferences?.listUserSyncStates(feeds) ?? []) {
    const feed = lookup('feed', id)
    if (!feed) throw new SyncRebaseUnsafeError('REBASE_UNSAFE: website parse preference references unmapped feed ' + id)
    const mapping = configIdentity(context, ['website_parse_preference', feed.syncId], 'website parse preference for ' + feed.syncId)
    yield { ...mapping, fields: { preference: { feedSyncId: feed.syncId, feedGeneration: feed.generation,
      dynamicRenderingEnabled: item.dynamicRenderingEnabled, preferredRuleId: item.preferredRuleId, preferredRuleName: item.preferredRuleName } } }
  }
  const sources = deps.database.prepare(`SELECT r.feed_id,r.source_url FROM rsshub_source_urls r
    JOIN feeds f ON f.id=r.feed_id WHERE f.account_id=? ORDER BY r.feed_id`).iterate(accountId)
  for (const row of sources) {
    const feed = lookup('feed', String(row.feed_id))
    if (!feed) throw new SyncRebaseUnsafeError('REBASE_UNSAFE: RSSHub subscription source references unmapped feed ' + row.feed_id)
    const mapping = configIdentity(context, ['rsshub_subscription_source', feed.syncId], 'RSSHub subscription source for ' + feed.syncId)
    yield { ...mapping, fields: { source: { feedSyncId: feed.syncId, feedGeneration: feed.generation, sourceUrl: row.source_url } } }
  }
}

/** 无同步身份的本机订阅仍需在恢复胶囊中保留。 */
function feedReference(feed: Identity | undefined) {
  return { feedSyncId: feed?.syncId ?? null, feedGeneration: feed?.generation ?? null }
}
