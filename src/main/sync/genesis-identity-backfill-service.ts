import type { DatabaseSync } from 'node:sqlite'
import type { ArticleFilterRepository } from '../filter/article-filter-repository'
import type { JsonRuleRepository } from '../sources/json/json-rule-repository'
import type { RssHubSettingsRepository } from '../sources/rsshub/rsshub-settings-repository'
import type { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import type { WebsiteRuleRepository } from '../sources/website/website-rule-repository'
import type { SourceType } from '../../shared/library'
import type { SyncEntityType, SyncIdentityMappingRecord } from '../../shared/sync-identity'
import {
  adoptUuidOrNull,
  articleCandidateKey,
  configRuleSyncId,
  feedCandidateKey,
  newSyncId,
  relationLocalId,
  relationSyncId
} from './sync-canonical-identity'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncIdentityRepository } from './sync-identity-repository'

interface IdentitySeed {
  localId: string
  canonicalKey?: () => string | null
  preferredSyncId?: string | null
}

export interface SyncCanonicalKeyConflict {
  entityType: SyncEntityType
  localId: string
  storedCanonicalKey: string
  candidateCanonicalKey: string
}

export interface SyncIdentityTypeBackfillResult {
  entityType: SyncEntityType
  scanned: number
  created: number
  canonicalKeysFilled: number
  conflicts: SyncCanonicalKeyConflict[]
}

export interface GenesisIdentityBackfillReport {
  syncSpaceId: string
  results: SyncIdentityTypeBackfillResult[]
  scanned: number
  created: number
  canonicalKeysFilled: number
  conflicts: SyncCanonicalKeyConflict[]
}

export interface GenesisConfigs {
  readonly articleFilters: ArticleFilterRepository
  readonly websiteRules?: WebsiteRuleRepository
  readonly jsonRules?: JsonRuleRepository
  readonly rssHubSettings?: RssHubSettingsRepository
  readonly websiteParsePreferences?: WebsiteParsePreferenceRepository
}

interface Context {
  readonly syncSpaceId: string
  readonly accountId: number
  readonly now: number
  readonly database: DatabaseSync
  readonly identities: SyncIdentityRepository
}

type Index = ReadonlyMap<string, SyncIdentityMappingRecord>
type Append = (type: SyncEntityType, seeds: Iterable<IdentitySeed>) => Index

/** 关系生成前按表回填节点；表名来自固定拓扑，不使用业务输入拼接标识符。 */
const CHAT_NODES = [
  ['conversation', 'llm_conversations'], ['message', 'llm_messages'], ['tool_call', 'llm_tool_calls'],
  ['context_ref', 'llm_context_refs'], ['evidence_block', 'llm_evidence_blocks'],
  ['citation_ref', 'llm_citation_refs'], ['citation_annotation', 'llm_citation_annotations']
] as const

/** 仅回填稳定身份，不生成操作。读取、补键与关系写入同属一笔事务，嵌套时由调用方提交。 */
export class GenesisIdentityBackfillService {
  constructor(private readonly runtime: SyncRuntimeRepository, private readonly configs: GenesisConfigs) {}

  /** 先确定本地账户，再按父身份、配置、聊天引用的依赖顺序回填。 */
  backfill(syncSpaceId: string, accountId: number, now = Date.now()): GenesisIdentityBackfillReport {
    if (!syncSpaceId.trim()) throw new Error('syncSpaceId must not be blank')
    const database = this.runtime.databaseHandle()
    return this.runtime.writeTransaction(() => {
      const account = database.prepare('SELECT type FROM accounts WHERE id=?').get(accountId)
      if (!account) throw new Error(`Account ${accountId} does not exist`)
      if (account.type !== 'local') {
        throw new Error(`R10 Genesis Library backfill only supports Local Account; account=${accountId} type=${account.type}`)
      }
      const identities = new SyncIdentityRepository(database)
      identities.insertSpaceIgnore({ syncSpaceId, createdAt: now, updatedAt: now })
      const input = { database, identities, accountId, syncSpaceId, now }
      const results: SyncIdentityTypeBackfillResult[] = []
      // 每种类型只建一次索引，后续关系直接消费已提交到当前事务的映射。
      const append: Append = (type, seeds) => {
        const { result, index } = writeMappings(input, type, seeds)
        results.push(result)
        return index
      }
      const { articles, feeds, feedIds } = library(input, append)
      configurations(this.configs, { ...input, feeds, feedIds }, append)
      chatRelations(database, articles, append)
      return {
        syncSpaceId, results,
        scanned: results.reduce((sum, result) => sum + result.scanned, 0),
        created: results.reduce((sum, result) => sum + result.created, 0),
        canonicalKeysFilled: results.reduce((sum, result) => sum + result.canonicalKeysFilled, 0),
        conflicts: results.flatMap(result => result.conflicts)
      }
    })
  }
}

/** URL 是可编辑业务属性。只有缺键时才计算候选，已有身份绝不按新 URL 重绑。 */
function library(input: Context, append: Append) {
  const { database, accountId } = input
  const groups = database.prepare('SELECT id FROM groups WHERE account_id=? ORDER BY id').all(accountId)
  append('group', groups.map(row => ({ localId: String(row.id) })))
  const rows = database.prepare('SELECT id,source_type,url FROM feeds WHERE account_id=? ORDER BY id').all(accountId)
  const feeds = append('feed', rows.map(row => ({
    localId: String(row.id), canonicalKey: () => feedCandidateKey(row.source_type as SourceType, String(row.url))
  })))
  const articles = append('article', articleSeeds(input, feeds))
  return { feeds, articles, feedIds: new Set(rows.map(row => String(row.id))) }
}

/** 先消费在库文章，再补聊天保留的悬空引用；同一 ID 只建一个映射。 */
function* articleSeeds({ database, accountId }: Context, feeds: Index): Generator<IdentitySeed> {
  const rows = database.prepare('SELECT id,feed_id,url FROM articles WHERE account_id=? ORDER BY id').iterate(accountId)
  for (const row of rows) {
    yield { localId: String(row.id), canonicalKey: () =>
      articleCandidateKey(feeds.get(String(row.feed_id))?.canonicalKey, row.url as string | null) }
  }
  const refs = database.prepare(`SELECT article_id FROM llm_conversations WHERE article_id IS NOT NULL
    UNION ALL SELECT article_id FROM llm_context_refs WHERE article_id IS NOT NULL
    UNION ALL SELECT article_id FROM llm_conversation_articles`).iterate()
  for (const row of refs) if (row.article_id) yield { localId: String(row.article_id) }
}

/** 配置身份绑定父订阅的同步 ID，不绑定本地行号或可变网址。 */
function configurations(configs: GenesisConfigs, input: Context & { feeds: Index; feedIds: Set<string> }, append: Append): void {
  const { database, accountId, feeds, feedIds } = input
  append('filter_rule', configs.articleFilters.getAll().map(rule => uuidSeed(rule.id)))
  if (configs.websiteRules) append('website_rule', configs.websiteRules.listSyncRules().map(rule => configSeed('website_rule', rule.id)))
  if (configs.jsonRules) append('json_rule', configs.jsonRules.listSyncRules().map(rule => configSeed('json_rule', rule.id)))
  if (configs.rssHubSettings) append('rsshub_settings', [configSeed('rsshub_settings', 'rsshub-settings')])
  const preferences = configs.websiteParsePreferences?.listUserSyncStates(feedIds)
  if (preferences?.size) append('website_parse_preference', [...preferences.keys()].map(id =>
    configSeed('website_parse_preference', mapped(feeds, id, 'feed'))))
  const sources = database.prepare(`SELECT r.feed_id FROM rsshub_source_urls r
    JOIN feeds f ON f.id=r.feed_id WHERE f.account_id=? ORDER BY r.feed_id`).all(accountId)
  if (sources.length) append('rsshub_subscription_source', sources.map(row =>
    configSeed('rsshub_subscription_source', mapped(feeds, String(row.feed_id), 'feed'))))
}

/** 老版本已经分配的 UUID 直接沿用，其他本机主键另分配独立同步 ID。 */
function uuidSeed(localId: string): IdentitySeed {
  return { localId, preferredSyncId: adoptUuidOrNull(localId) }
}

/** 配置采用原协议的确定性身份。 */
function configSeed(type: Parameters<typeof configRuleSyncId>[0], localId: string): IdentitySeed {
  return { localId, preferredSyncId: configRuleSyncId(type, localId) }
}

/** 关系两侧必须是本事务已落库的身份，禁止在关系行自行猜测映射。 */
function mapped(index: Index, localId: string, type: string): string {
  const value = index.get(localId)
  if (!value) throw new Error(`Missing ${type} Sync ID for localId=${localId}`)
  return value.syncId
}

/** 聊天关系按稳定端点生成，未参与关系的消息、工具及上下文索引尽早释放。 */
function chatRelations(database: DatabaseSync, articles: Index, append: Append): void {
  const nodes = new Map<SyncEntityType, Index>()
  for (const [type, table] of CHAT_NODES) {
    const rows = database.prepare(`SELECT id FROM ${table} ORDER BY id`).all()
    const index = append(type, rows.map(row => uuidSeed(String(row.id))))
    if (['conversation', 'citation_annotation', 'citation_ref'].includes(type)) nodes.set(type, index)
  }
  const conversations = database.prepare(`SELECT conversation_id,article_id FROM llm_conversation_articles
    ORDER BY conversation_id,article_id`).all()
  append('conversation_article', conversations.map(row => ({
    localId: relationLocalId('conversation_article', String(row.conversation_id), String(row.article_id)),
    preferredSyncId: relationSyncId('conversation_article',
      mapped(nodes.get('conversation')!, String(row.conversation_id), 'conversation'),
      mapped(articles, String(row.article_id), 'article'))
  })))
  const citations = database.prepare(`SELECT annotation_id,citation_ref_id FROM llm_citation_annotation_refs
    ORDER BY annotation_id,citation_ref_id`).all()
  append('citation_annotation_ref', citations.map(row => ({
    localId: relationLocalId('citation_annotation_ref', String(row.annotation_id), String(row.citation_ref_id)),
    preferredSyncId: relationSyncId('citation_annotation_ref',
      mapped(nodes.get('citation_annotation')!, String(row.annotation_id), 'citation_annotation'),
      mapped(nodes.get('citation_ref')!, String(row.citation_ref_id), 'citation_ref'))
  })))
}

/** 同类型只读一次持久映射。仅有新增时核对 INSERT OR IGNORE 的真实结果，碰撞导致整笔回滚。 */
function writeMappings(input: Context, entityType: SyncEntityType, seeds: Iterable<IdentitySeed>) {
  const { identities, syncSpaceId, now } = input
  const index = new Map(identities.listByType(syncSpaceId, entityType).map(row => [row.localId, row]))
  const inserts: SyncIdentityMappingRecord[] = []
  const updates: SyncIdentityMappingRecord[] = []
  const seen = new Set<string>()
  for (const seed of seeds) {
    const { localId } = seed
    if (!localId.trim()) throw new Error(`${entityType} localId must not be blank`)
    if (seen.has(localId)) continue
    seen.add(localId)
    const stored = index.get(localId)
    if (stored?.canonicalKey != null) continue
    const canonicalKey = seed.canonicalKey?.() ?? null
    if (!stored) {
      inserts.push(newMapping(input, entityType, { ...seed, canonicalKeyValue: canonicalKey }))
    } else if (canonicalKey != null) updates.push({ ...stored, canonicalKey, updatedAt: now })
  }
  identities.insertMappingsIgnore(inserts)
  identities.updateMappings(updates)
  const result = { entityType, scanned: seen.size, created: inserts.length, canonicalKeysFilled: updates.length, conflicts: [] }
  if (inserts.length) return { result, index: persistedIndex(input, entityType, inserts) }
  for (const row of updates) index.set(row.localId, row)
  return { index, result }
}

/** 发生身份碰撞时 INSERT OR IGNORE 不会生成预期映射，须在事务返回前确认归属。 */
function persistedIndex(input: Context, type: SyncEntityType, inserted: SyncIdentityMappingRecord[]): Index {
  const rows = input.identities.listByType(input.syncSpaceId, type)
  const index = new Map(rows.map(row => [row.localId, row]))
  for (const row of inserted) mapped(index, row.localId, type)
  return index
}

/** 只有新增身份分配同步 ID 和初始代次，不覆盖现存映射。 */
function newMapping({ syncSpaceId, now }: Context, entityType: SyncEntityType,
  seed: IdentitySeed & { canonicalKeyValue: string | null }): SyncIdentityMappingRecord {
  return { syncSpaceId, entityType, localId: seed.localId, syncId: seed.preferredSyncId ?? newSyncId(),
    canonicalKey: seed.canonicalKeyValue, generation: 0, createdAt: now, updatedAt: now }
}
