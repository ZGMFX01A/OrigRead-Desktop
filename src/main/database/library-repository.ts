import type { LibrarySyncMutationCapture } from '../sync/library-sync-mutation-capture'
import type { DatabaseSync } from 'node:sqlite'
import type { ArticleRecord, FeedRecord, FeedArticleStats, GroupRecord, LibrarySnapshot, ArticleSearchResult, RecentArticleRecord } from '../../shared/library'
import type { JsonRule } from '../../shared/json-source'
import type { RssHubSubscriptionDescriptor } from '../../shared/rsshub'
export type { RssHttpCacheRecord, ArticleMetadataRecord } from './library-rows'
import { SqliteLibraryCatalog } from './library-catalog'
import { SqliteLibraryReader, type ArticleListScope, type ArticleListFilterOptions } from './library-reader'
import { SqliteLibraryWriter } from './library-writer'
import { SqliteLibrarySearch } from './library-search'
import { SqliteLibraryMetadata } from './library-metadata'
import { SqliteLibraryArchive } from './library-archive'
import { SqliteLibraryReadingHistory } from './library-reading-history'
import type { RssHttpCacheRecord, ArticleMetadataRecord } from './library-rows'
import { LibrarySubscriptionMetadata, type RssArticleIdentity } from './library-subscription-metadata'
import { libraryTransaction } from './library-transaction'

export interface FeedWriteOptions {
  rssHttpCache?: RssHttpCacheRecord
  rssHubDescriptor?: RssHubSubscriptionDescriptor
  jsonRule?: JsonRule
  rssIdentities?: RssArticleIdentity[]
}

/** 对外保留统一 Library 接口，事务组合与具体查询分别维护。 */
export class LibraryRepository {
  private readonly catalog: SqliteLibraryCatalog
  private readonly reader: SqliteLibraryReader
  private readonly writer: SqliteLibraryWriter
  private readonly search: SqliteLibrarySearch
  private readonly metadata: SqliteLibraryMetadata
  private readonly archive: SqliteLibraryArchive
  private readonly history: SqliteLibraryReadingHistory
  private readonly subscriptions: LibrarySubscriptionMetadata

  constructor(
    private readonly database: DatabaseSync,
    private readonly syncMutations?: LibrarySyncMutationCapture,
    accountId?: number
  ) {
    this.catalog = new SqliteLibraryCatalog(database, this, accountId)
    this.reader = new SqliteLibraryReader(database, this)
    this.writer = new SqliteLibraryWriter(database, this, syncMutations)
    this.search = new SqliteLibrarySearch(database, this)
    this.metadata = new SqliteLibraryMetadata(database, this, syncMutations)
    this.archive = new SqliteLibraryArchive(database, this)
    this.history = new SqliteLibraryReadingHistory(database, this)
    this.subscriptions = new LibrarySubscriptionMetadata(database)
  }

  getCurrentAccountId(): number { return this.catalog.getCurrentAccountId() }
  getAccountType(accountId: number): string | null { return this.catalog.getAccountType(accountId) }
  /** Translation screening reads only titles/previews, never content_html/full_content_html. */
  getTranslationSources(accountId: number, articleIds: string[]): import('../../shared/translation').ListTranslationSource[] {
    const ids = [...new Set(articleIds)].slice(0, 50)
    if (!ids.length) return []
    return this.database.prepare(`SELECT a.id AS articleId, a.account_id AS accountId,
      a.feed_id AS feedId, a.title, a.description FROM articles a
      JOIN feeds f ON f.id = a.feed_id AND f.account_id = a.account_id
      WHERE a.account_id = ? AND a.id IN (${ids.map(() => '?').join(',')})`)
      .all(accountId, ...ids) as unknown as import('../../shared/translation').ListTranslationSource[]
  }
  hasTranslationOwner(owner: import('../../shared/translation').TranslationOwner): boolean {
    return this.database.prepare(`SELECT 1 FROM articles a JOIN feeds f ON f.id = a.feed_id AND f.account_id = a.account_id
      WHERE a.id = ? AND a.account_id = ? AND a.feed_id = ?`).get(owner.articleId, owner.accountId, owner.feedId) !== undefined
  }
  snapshot(accountId = this.getCurrentAccountId()): LibrarySnapshot { return this.reader.snapshot(accountId) }
  setArticleFullContent(articleId: string, html: string | null): void { return this.writer.setArticleFullContent(articleId, html) }
  setArticleFullContentFromSync(articleId: string, html: string): void {
    this.writer.persistFullContent(this.getCurrentAccountId(), articleId, html)
  }
  setArticleReadLater(articleId: string, readLater: boolean): void {
    this.writer.setArticleReadLater(articleId, readLater)
  }
  getArticleById(articleId: string): ArticleRecord | null { return this.reader.getArticleById(articleId) }
  getArticleSummaryById(articleId: string): ArticleRecord | null { return this.reader.getArticleSummaryById(articleId) }
  getArticleSummaryByIdForAccount(accountId: number, articleId: string): ArticleRecord | null { return this.reader.getArticleSummaryByIdForAccount(accountId, articleId) }
  getArticleByIdForAccount(accountId: number, articleId: string): ArticleRecord | null { return this.reader.getArticleByIdForAccount(accountId, articleId) }
  getArticleAccountId(articleId: string): number | null { return this.reader.getArticleAccountId(articleId) }
  setArticleFullContentForAccount(accountId: number, articleId: string, html: string | null): number { return this.writer.setArticleFullContentForAccount(accountId, articleId, html) }
  listArticleCleanupMetadata(accountId: number, feedId: string): Array<{ id: string; url: string | null; isStarred: boolean }> { return this.reader.listArticleCleanupMetadata(accountId, feedId) }
  listArticlesByFeed(feedId: string): ArticleRecord[] { return this.reader.listArticlesByFeed(feedId) }
  listArticlesByFeedForAccount(accountId: number, feedId: string): ArticleRecord[] { return this.reader.listArticlesByFeedForAccount(accountId, feedId) }
  listArticleIdsByFeedForAccount(accountId: number, feedId: string): string[] { return this.reader.listArticleIdsByFeedForAccount(accountId, feedId) }
  listArticleSummariesByFeedForAccount(accountId: number, feedId: string): ArticleRecord[] { return this.reader.listArticleSummariesByFeedForAccount(accountId, feedId) }
  listArticlesByGroup(groupId: string, accountId?: number): ArticleRecord[] { return this.reader.listArticlesByGroup(groupId, accountId) }
  listFeedArticleStats(): FeedArticleStats[] { return this.reader.listFeedArticleStats() }
  /** 抓取结果和旧缓存驱逐共用订阅事务，保留收藏及旧文章的关联见证。 */
  upsertWebsiteFeedWithArticles(feed: FeedRecord, articles: ArticleRecord[], obsoleteArticleIds: string[]): void {
    const accountId = feed.accountId ?? this.getCurrentAccountId()
    this.transaction(() => {
      this.upsertFeed(feed)
      this.writer.upsertArticlesPrepared(articles)
      this.archive.removeObsolete(accountId, obsoleteArticleIds)
    })
  }

  upsertRssHubFeedWithArticles(
    feed: FeedRecord,
    articles: ArticleRecord[],
    descriptor: RssHubSubscriptionDescriptor
  ): void {
    this.upsertFeedWithArticles(feed, articles, { rssHubDescriptor: descriptor })
  }

  hasArticle(articleId: string): boolean { return this.reader.hasArticle(articleId) }
  existingArticleIds(articleIds: string[], accountId = this.getCurrentAccountId()): Set<string> { return this.reader.existingArticleIds(articleIds, accountId) }
  getRssHttpCache(feedId: string): RssHttpCacheRecord | null { return this.metadata.getRssHttpCache(feedId) }
  upsertFeedWithArticles(
    feed: FeedRecord,
    articles: ArticleRecord[],
    options: FeedWriteOptions = {}
  ): void {
    this.transaction(() => {
      this.upsertFeed(feed)
      this.writer.upsertArticlesPrepared(articles)
      if (options.jsonRule) this.subscriptions.saveJsonRule(feed.id, options.jsonRule)
      if (options.rssIdentities) this.subscriptions.saveRssIdentities(feed.id, options.rssIdentities)
      if (options.rssHttpCache) this.metadata.upsertRssHttpCache(options.rssHttpCache)
      if (options.rssHubDescriptor) this.setRssHubDescriptor(feed.id, options.rssHubDescriptor)
    })
  }

  /** 批次仅执行同步落库，任一成员失败时整体回滚。 */
  transaction<T>(work: () => T): T { return libraryTransaction(this.database, work) }
  getJsonFeedRule(feedId: string): JsonRule | null { return this.subscriptions.getJsonRule(feedId) }
  getRssArticleIdentities(feedId: string): Map<string, string> { return this.subscriptions.getRssIdentities(feedId) }

  getFeedById(feedId: string): FeedRecord | null { return this.catalog.getFeedById(feedId) }
  getFeedByIdForAccount(accountId: number, feedId: string): FeedRecord | null { return this.catalog.getFeedByIdForAccount(accountId, feedId) }
  findFeedByUrl(url: string): FeedRecord | null { return this.catalog.findFeedByUrl(url) }
  findFeedByUrlForAccount(accountId: number, url: string): FeedRecord | null { return this.catalog.findFeedByUrlForAccount(accountId, url) }
  listGroups(): GroupRecord[] { return this.catalog.listGroups() }
  listGroupsForAccount(accountId: number): GroupRecord[] { return this.catalog.listGroupsForAccount(accountId) }
  getDefaultGroupForAccount(accountId: number): GroupRecord | null { return this.catalog.getDefaultGroupForAccount(accountId) }
  getCurrentDefaultGroup(): GroupRecord { return this.catalog.getCurrentDefaultGroup() }
  /** 新增或重命名分组只需比较本组。 */
  upsertGroup(group: GroupRecord): void {
    const mutate = () => this.catalog.upsertGroup(group)
    if (!this.syncMutations) return mutate()
    this.syncMutations.library.capture(group.accountId ?? this.getCurrentAccountId(), mutate, { groupIds: [group.id] })
  }
  deleteArticlesByFeed(feedId: string, includeStarred = false, accountId = this.getCurrentAccountId()): void { return this.archive.deleteArticlesByFeed(feedId, includeStarred, accountId) }
  /** RSSHub 来源由外键级联清除；外层捕获来源，内层按文章、订阅顺序记录删除。 */
  deleteFeed(feedId: string): void {
    const accountId = this.getCurrentAccountId()
    const remove = () => this.catalog.deleteFeed(feedId)
    if (!this.syncMutations) return remove()
    const { library, config } = this.syncMutations
    config.capture(accountId, {
      type: 'rsshub_subscription_source', feedId, read: () => this.getRssHubSourceUrl(feedId)
    }, () => library.capture(accountId, remove, { feedIds: [feedId], cascade: true }))
  }

  listFeeds(): FeedRecord[] { return this.catalog.listFeeds() }
  listFeedsForAccount(accountId: number): FeedRecord[] { return this.catalog.listFeedsForAccount(accountId) }
  /** 移动订阅时捕获变动前后的父级。 */
  upsertFeed(feed: FeedRecord): void {
    const mutate = () => this.catalog.upsertFeed(feed)
    if (!this.syncMutations) return mutate()
    this.syncMutations.library.capture(feed.accountId ?? this.getCurrentAccountId(), mutate, { feedIds: [feed.id], groupIds: [feed.groupId] })
  }
  upsertArticle(article: ArticleRecord): void { return this.writer.upsertArticle(article) }
  listArticles(limit = 200, options?: ArticleListFilterOptions): ArticleRecord[] { return this.reader.listArticles(limit, options) }
  listArticleSummaries(scope?: ArticleListScope, limit?: number, options?: ArticleListFilterOptions): ArticleRecord[] { return this.reader.listArticleSummaries(scope, limit, options) }
  listArticleMetadata(limit = 30, titleQuery = ''): ArticleMetadataRecord[] { return this.search.listArticleMetadata(limit, titleQuery) }
  getArticleMetadataById(articleId: string): ArticleMetadataRecord | null { return this.search.getArticleMetadataById(articleId) }
  listArticlesForAccount(accountId: number, limit = 200, options?: ArticleListFilterOptions): ArticleRecord[] { return this.reader.listArticlesForAccount(accountId, limit, options) }
  searchArticles(query: string, limit = 100): ArticleSearchResult[] { return this.search.searchArticles(query, limit) }
  setArticleUnread(articleId: string, unread: boolean): void { return this.writer.setArticleUnread(articleId, unread) }
  setArticleUnreadForAccount(accountId:number, articleId:string, unread:boolean):void { return this.writer.setArticleUnreadForAccount(accountId, articleId, unread) }
  setArticleUnreadBatchForAccount(accountId:number, articleIds:string[], unread:boolean):void { return this.writer.setArticleUnreadBatchForAccount(accountId, articleIds, unread) }
  setArticleStarred(articleId: string, starred: boolean): void { return this.writer.setArticleStarred(articleId, starred) }
  setArticleStarredForAccount(accountId:number, articleId:string, starred:boolean):void { return this.writer.setArticleStarredForAccount(accountId, articleId, starred) }
  setArticleStarredBatchForAccount(accountId:number, articleIds:string[], starred:boolean):void { return this.writer.setArticleStarredBatchForAccount(accountId, articleIds, starred) }
  setRssHubSourceUrl(feedId: string, sourceUrl: string): void { return this.metadata.setRssHubSourceUrl(feedId, sourceUrl) }
  setRssHubDescriptor(feedId: string, descriptor: RssHubSubscriptionDescriptor): void { return this.metadata.setRssHubDescriptor(feedId, descriptor) }
  // 对端回放只更新投影，避免生成回声操作。
  replaceRssHubSourceUrlFromSync(feedId: string, url: string | null): void {
    this.metadata.replaceRssHubSourceUrlFromSync(feedId, url)
  }
  getRssHubSourceUrl(feedId: string): string | null { return this.metadata.getRssHubSourceUrl(feedId) }
  getRssHubDescriptor(feedId: string): RssHubSubscriptionDescriptor | null { return this.metadata.getRssHubDescriptor(feedId) }
  findRssHubFeedByRoute(routePath: string): FeedRecord | null { return this.metadata.findRssHubFeedByRoute(routePath) }
  listRssHubDescriptors(): Record<string, RssHubSubscriptionDescriptor> { return this.metadata.listRssHubDescriptors() }
  listRssHubSourceUrls(): Record<string, string> { return this.metadata.listRssHubSourceUrls() }
  deleteAccountData(accountId: number): void { return this.catalog.deleteAccountData(accountId) }
  deleteNonStarredArticlesForAccount(accountId: number): void { return this.archive.deleteNonStarredArticlesForAccount(accountId) }
  listArticleStateForAccount(accountId: number): Array<{ id:string;isUnread:boolean;isStarred:boolean;isReadLater:boolean }> { return this.reader.listArticleStateForAccount(accountId) }
  isArchivedLink(feedId:string,link:string|null|undefined):boolean { return this.archive.isArchivedLink(feedId, link) }
  archivedLinks(feedId: string, links: Array<string | null | undefined>): Set<string> { return this.archive.archivedLinks(feedId, links) }
  archivedArticleIds(feedId: string, ids: string[]): Set<string> { return this.archive.archivedArticleIds(feedId, ids) }
  archiveExpiredArticlesForAccount(accountId:number,keepArchivedMillis:number,now=Date.now()):number { return this.archive.archiveExpiredArticlesForAccount(accountId, keepArchivedMillis, now) }
  deleteFeedForAccountIfNoStarred(accountId:number,feedId:string):boolean { return this.catalog.deleteFeedForAccountIfNoStarred(accountId, feedId) }
  deleteGroupForAccountIfNoStarred(accountId:number,groupId:string):boolean { return this.catalog.deleteGroupForAccountIfNoStarred(accountId, groupId) }
  recordArticleOpened(articleId: string, accountId?: number, openedAt?: number): void { return this.history.recordArticleOpened(articleId, accountId, openedAt) }
  listRecentArticles(limit?: number, accountId?: number): RecentArticleRecord[] { return this.history.listRecentArticles(limit, accountId) }
  clearReadingHistory(accountId?: number): void { return this.history.clearReadingHistory(accountId) }
}
