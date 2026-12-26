import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ArticleRecord, FeedRecord } from '../../shared/library'
import { DesktopDatabase } from './database'
import { LibraryRepository } from './library-repository'
import { AccountRepository } from '../accounts/account-repository'
import { MemorySecretStore } from '../security/secret-store'
import { CURRENT_SCHEMA_VERSION, DEFAULT_GROUP_ID } from './migrations'
import { ORIGREAD_DESKTOP_RELEASE_FEED_URL } from '../../shared/origread-release'
import { libraryMutationFixture } from '../../../tests/helpers/library-mutation-fixture'
import { RssHubSettingsRepository } from '../sources/rsshub/rsshub-settings-repository'

const tempDirectories: string[] = []

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('LibraryRepository', () => {
  it('keeps route identity for source-only rows on a disabled custom instance', () => {
    const database = new DesktopDatabase(':memory:')
    try {
      const repository = new LibraryRepository(database.connection)
      const settings = new RssHubSettingsRepository(database.connection)
      const updated = settings.addInstance('https://custom.example/rss')
      settings.replaceSyncSettings({ ...updated, instances: updated.instances.map((instance) => ({ ...instance, enabled: false })) })
      const feed = createFeed()
      repository.upsertFeed(feed)
      repository.replaceRssHubSourceUrlFromSync(feed.id, 'https://custom.example/rss/zhihu/hot?code=secret')
      expect(repository.getRssHubDescriptor(feed.id)).toMatchObject({
        routePath: '/zhihu/hot?code=secret', preferredInstance: 'https://custom.example/rss'
      })
      expect(repository.findRssHubFeedByRoute('/zhihu/hot?code=secret')?.id).toBe(feed.id)
    } finally { database.close() }
  })

  it.each([
    ['rsshub://zhihu/hot', '/zhihu/hot', null],
    ['https://rsshub.app/zhihu/hot?key=secret', '/zhihu/hot?key=secret', 'https://rsshub.app']
  ])('derives recovery and duplicate identity from received source %s', (source, route, instance) => {
    const database = new DesktopDatabase(':memory:')
    try {
      const repository = new LibraryRepository(database.connection)
      const feed = createFeed()
      repository.upsertFeed(feed)
      repository.replaceRssHubSourceUrlFromSync(feed.id, source)
      const descriptor = repository.getRssHubDescriptor(feed.id)
      expect(descriptor?.routePath).toBe(route)
      expect(descriptor?.preferredInstance).toBe(instance)
      expect(repository.findRssHubFeedByRoute(route!)?.id).toBe(feed.id)
      expect(repository.listRssHubDescriptors()[feed.id]).toEqual(descriptor)
    } finally { database.close() }
  })

  it('captures RSSHub descriptor provenance and retains local route metadata when sync reapplies the same source', () => {
    const database = new DesktopDatabase(':memory:')
    try {
      const root = mkdtempSync(join(tmpdir(), 'origread-descriptor-'))
      tempDirectories.push(root)
      const { library: repository, coordinator, runtime } = libraryMutationFixture(database, root)
      coordinator.prepareSpace(1, 'descriptor')
      coordinator.markActive(1)
      const feed = createFeed()
      const descriptor = {
        originalInput: 'rsshub://github/issue/example/repo',
        routePath: '/github/issue/example/repo', preferredInstance: 'https://hub.example',
        lastResolvedInstance: 'https://hub.example', lastResolvedUrl: 'https://hub.example/github/issue/example/repo'
      }
      repository.upsertRssHubFeedWithArticles(feed, [], descriptor)
      const sources = runtime.outbox.listPendingOutbox('descriptor').filter(row => row.entityType === 'rsshub_subscription_source')
      expect(sources).toHaveLength(1)
      const payload = JSON.parse(sources[0]!.payloadJson)
      expect(payload.fields.source).toEqual({
        feedSyncId: expect.any(String), feedGeneration: 0, sourceUrl: descriptor.originalInput
      })
      repository.replaceRssHubSourceUrlFromSync(feed.id, descriptor.originalInput)
      expect(repository.getRssHubDescriptor(feed.id)).toEqual(descriptor)
      repository.replaceRssHubSourceUrlFromSync(feed.id, 'rsshub://other/route')
      expect(repository.getRssHubDescriptor(feed.id)).toEqual({
        originalInput: 'rsshub://other/route', routePath: '/other/route', preferredInstance: null,
        lastResolvedInstance: null, lastResolvedUrl: null
      })
    } finally { database.close() }
  })

  it('restores the full RSSHub descriptor if mutation capture fails', () => {
    const database = new DesktopDatabase(':memory:')
    try {
      const repository = new LibraryRepository(database.connection)
      const feed = createFeed()
      repository.upsertFeed(feed)
      const descriptor = {
        originalInput: 'rsshub://old/route', routePath: '/old/route', preferredInstance: 'https://old.example',
        lastResolvedInstance: 'https://old.example', lastResolvedUrl: 'https://old.example/old/route'
      }
      repository.setRssHubDescriptor(feed.id, descriptor)
      const root = mkdtempSync(join(tmpdir(), 'origread-descriptor-rollback-'))
      tempDirectories.push(root)
      const { library: failingRepository, coordinator, capture } = libraryMutationFixture(database, root)
      coordinator.prepareSpace(1, 'descriptor')
      coordinator.markActive(1)
      capture.library.bootstrapCurrentLibraryState(1)
      database.connection.exec(`CREATE TRIGGER fail_source BEFORE INSERT ON sync_outbox
        WHEN NEW.entity_type='rsshub_subscription_source' BEGIN SELECT RAISE(ABORT,'Outbox write failed'); END`)
      expect(() => failingRepository.setRssHubDescriptor(feed.id, {
        ...descriptor, originalInput: 'rsshub://new/route', routePath: '/new/route'
      })).toThrow('Outbox write failed')
      expect(repository.getRssHubDescriptor(feed.id)).toEqual(descriptor)
    } finally { database.close() }
  })

  it('preserves synced read-later state across refresh and allows clearing it', () => {
    const database = new DesktopDatabase(':memory:')
    try {
      const repository = new LibraryRepository(database.connection)
      const feed = createFeed()
      const article = createArticle(feed.id)
      repository.upsertFeed(feed)
      repository.upsertArticle({ ...article, isReadLater: true })
      repository.upsertArticle({ ...article, isReadLater: false, title: 'Refreshed' })
      expect(repository.getArticleById(article.id)?.isReadLater).toBe(true)
      expect(repository.listArticlesForAccount(1).find((row) => row.id === article.id)?.isReadLater).toBe(true)
      repository.setArticleReadLater(article.id, false)
      expect(repository.getArticleById(article.id)?.isReadLater).toBe(false)
    } finally { database.close() }
  })

  it('constrains article deletion to the captured account even for an identical feed reference', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const accounts = new AccountRepository(database.connection, new MemorySecretStore())
    try {
      const feed = { ...createFeed(), accountId: 1 }
      repository.upsertFeed(feed)
      repository.upsertArticle({ ...createArticle(feed.id), id: 'owned', accountId: 1 })
      const other = accounts.add({ type: 'local' })
      // Legacy/inconsistent rows may share a feed_id: DELETE must still include account_id.
      repository.upsertArticle({ ...createArticle(feed.id), id: 'foreign', accountId: other.id })
      repository.deleteArticlesByFeed(feed.id, true)
      expect(repository.getArticleByIdForAccount(1, 'owned')).not.toBeNull()
      expect(repository.getArticleByIdForAccount(other.id, 'foreign')).toBeNull()
      repository.upsertArticle({ ...createArticle(feed.id), id: 'foreign', accountId: other.id })
      repository.deleteArticlesByFeed(feed.id, true, 1)
      expect(repository.getArticleByIdForAccount(1, 'owned')).toBeNull()
      expect(repository.getArticleByIdForAccount(other.id, 'foreign')).not.toBeNull()
      repository.upsertWebsiteFeedWithArticles(feed, [], ['foreign'])
      expect(repository.getArticleByIdForAccount(other.id, 'foreign')).not.toBeNull()
      const otherFeed = { ...createFeed('other-feed'), accountId: other.id, groupId: repository.getCurrentDefaultGroup().id }
      repository.upsertFeed(otherFeed)
      repository.upsertArticle({ ...createArticle(otherFeed.id), id: 'other-owned', accountId: other.id })
      repository.upsertWebsiteFeedWithArticles(otherFeed, [], ['other-owned'])
      expect(repository.getArticleByIdForAccount(other.id, 'other-owned')).toBeNull()
    } finally { database.close() }
  })

  it('keeps list payloads small while retaining full bodies for reading and synchronization', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    repository.upsertFeed(feed)
    const article = { ...createArticle(feed.id), contentHtml: 'body'.repeat(25_000), fullContentHtml: 'full'.repeat(25_000) }
    repository.upsertArticle(article)
    try {
      for (const scope of [{ kind: 'all' }, { kind: 'feed', id: feed.id }, { kind: 'group', id: feed.groupId }] as const) {
        const summaries = repository.listArticleSummaries(scope)
        expect(summaries).toHaveLength(1)
        expect(summaries[0]).toMatchObject({ id: article.id, title: article.title, contentHtml: null, fullContentHtml: null })
        expect(JSON.stringify(summaries).length).toBeLessThan(1_000)
      }
      expect(repository.getArticleById(article.id)).toMatchObject({ contentHtml: article.contentHtml, fullContentHtml: article.fullContentHtml })
      const summaryById = repository.getArticleSummaryById(article.id)
      expect(summaryById).toMatchObject({ id: article.id, title: article.title, contentHtml: null, fullContentHtml: null })
      expect(JSON.stringify(summaryById).length).toBeLessThan(1_000)

      const idsOnly = repository.listArticleIdsByFeedForAccount(1, feed.id)
      expect(idsOnly).toEqual([article.id])

      const notificationSummaries = repository.listArticleSummariesByFeedForAccount(1, feed.id)
      expect(notificationSummaries).toHaveLength(1)
      expect(notificationSummaries[0]).toMatchObject({ id: article.id, contentHtml: null, fullContentHtml: null })
      expect(JSON.stringify(notificationSummaries).length).toBeLessThan(1_000)

      const cleanupMetadata = repository.listArticleCleanupMetadata(1, feed.id)
      expect(cleanupMetadata).toEqual([{ id: article.id, url: article.url, isStarred: false }])

      expect(repository.listArticlesByFeedForAccount(1, feed.id)[0]?.contentHtml).toBe(article.contentHtml)
    } finally { database.close() }
  })

  it('filters unread status in SQL before applying limit and keeps summaries lightweight with account isolation', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    try {
      const feed1 = createFeed('feed-1')
      repository.upsertFeed(feed1)

      database.connection.prepare(
        "INSERT INTO accounts (id, name, type, sync_interval_minutes, sync_on_start, created_at) VALUES (2, 'Account 2', 'local', 30, 0, 0)"
      ).run()
      database.connection.prepare(
        "INSERT INTO groups (id, account_id, name, sort_order, is_default) VALUES ('group-2', 2, 'Group 2', 0, 1)"
      ).run()
      const feed2 = { ...createFeed('feed-2'), accountId: 2, groupId: 'group-2' }
      repository.upsertFeed(feed2)

      const olderReadArticle = {
        ...createArticle(feed1.id),
        id: 'older-read-1',
        title: 'Older Read Article',
        isUnread: false,
        publishedAt: 10_000,
        contentHtml: '<p>Very large older body</p>'.repeat(500),
        fullContentHtml: '<p>Full content</p>'.repeat(500)
      }
      repository.upsertArticle(olderReadArticle)

      for (let i = 0; i < 205; i++) {
        repository.upsertArticle({
          ...createArticle(feed1.id),
          id: `unread-${i}`,
          title: `Unread Article ${i}`,
          isUnread: true,
          publishedAt: 20_000 + i,
          contentHtml: '<p>Unread body</p>',
          fullContentHtml: null
        })
      }

      repository.upsertArticle({
        ...createArticle(feed2.id),
        id: 'account2-read-1',
        accountId: 2,
        title: 'Account 2 Read Article',
        isUnread: false,
        publishedAt: 5_000
      })

      const defaultList = repository.listArticleSummaries({ kind: 'all' }, 200)
      expect(defaultList).toHaveLength(200)
      expect(defaultList.some((item) => item.id === olderReadArticle.id)).toBe(false)
      expect(defaultList.every((item) => item.isUnread)).toBe(true)

      const readSummaries = repository.listArticleSummaries({ kind: 'all' }, 200, { isUnread: false })
      expect(readSummaries).toHaveLength(1)
      expect(readSummaries[0]?.id).toBe(olderReadArticle.id)
      expect(readSummaries[0]?.title).toBe('Older Read Article')
      expect(readSummaries[0]?.isUnread).toBe(false)
      expect(readSummaries[0]?.contentHtml).toBeNull()
      expect(readSummaries[0]?.fullContentHtml).toBeNull()

      expect(readSummaries.some((item) => item.id === 'account2-read-1')).toBe(false)

      const fullReadArticles = repository.listArticles(200, { isUnread: false })
      expect(fullReadArticles).toHaveLength(1)
      expect(fullReadArticles[0]?.id).toBe(olderReadArticle.id)
      expect(fullReadArticles[0]?.contentHtml).toBe(olderReadArticle.contentHtml)

      const unreadSummaries = repository.listArticleSummaries({ kind: 'all' }, 200, { isUnread: true })
      expect(unreadSummaries).toHaveLength(200)
      expect(unreadSummaries.every((item) => item.isUnread)).toBe(true)
    } finally { database.close() }
  })

  it('creates schema and default group', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)

    expect(database.schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
    expect(repository.listGroups()).toEqual([
      { id: DEFAULT_GROUP_ID, accountId: 1, name: 'Default', sortOrder: 0, isDefault: true, parentId: null }
    ])
    expect(repository.snapshot()).toEqual({ groups: 1, feeds: 1, articles: 0, unread: 0, starred: 0 })
    expect(repository.findFeedByUrl(ORIGREAD_DESKTOP_RELEASE_FEED_URL)).toMatchObject({ name: 'OrigRead Desktop Releases', sourceType: 'rss' })

    database.close()
  })

  it('only matches safe source URL variants and preserves path/query distinctions', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = {
      ...createFeed(),
      url: 'https://Example.com/feed/?utm_source=campaign&a=1#section'
    }
    repository.upsertFeed(feed)

    expect(repository.findFeedByUrl('https://example.com/feed/?a=1')).toMatchObject({ id: feed.id })
    expect(repository.findFeedByUrl('https://example.com/feed?a=1')).toBeNull()
    expect(repository.findFeedByUrl('https://example.com/feed/?a=2')).toBeNull()
    database.close()
  })

  it('preserves read and starred state when a feed refresh upserts the same article', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    const article = createArticle(feed.id)

    repository.upsertFeed(feed)
    repository.upsertArticle(article)
    repository.setArticleUnread(article.id, false)
    repository.setArticleStarred(article.id, true)
    expect(repository.getArticleById(article.id)?.updatedAt).toBe(article.updatedAt)

    repository.upsertArticle({
      ...article,
      title: 'Updated title from source',
      description: 'Updated description',
      isUnread: true,
      isStarred: false,
      updatedAt: article.updatedAt + 1
    })

    const [updated] = repository.listArticles()
    expect(updated?.title).toBe('Updated title from source')
    expect(updated?.isUnread).toBe(false)
    expect(updated?.isStarred).toBe(true)
    expect(repository.snapshot()).toMatchObject({ feeds: 2, articles: 1, unread: 0, starred: 1 })

    database.close()
  })

  it('persists library state after closing and reopening the database file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'origread-desktop-'))
    tempDirectories.push(directory)
    const databasePath = join(directory, 'origread.db')
    const feed = createFeed()
    const article = createArticle(feed.id)

    const firstDatabase = new DesktopDatabase(databasePath)
    const firstRepository = new LibraryRepository(firstDatabase.connection)
    firstRepository.upsertFeed(feed)
    firstRepository.upsertArticle(article)
    firstRepository.setArticleStarred(article.id, true)
    firstDatabase.close()

    const secondDatabase = new DesktopDatabase(databasePath)
    const secondRepository = new LibraryRepository(secondDatabase.connection)
    expect(secondRepository.snapshot()).toMatchObject({ feeds: 2, articles: 1, unread: 1, starred: 1 })
    expect(secondRepository.listArticles()[0]?.id).toBe(article.id)
    secondDatabase.close()
  })

  it('clears only non-starred source articles, while deleting the source removes everything', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    repository.upsertFeed(feed)
    repository.upsertArticle(createArticle(feed.id))
    repository.upsertArticle({ ...createArticle(feed.id), id: 'article-starred', isStarred: true })

    repository.deleteArticlesByFeed(feed.id, false)
    expect(repository.listArticlesByFeed(feed.id).map((article) => article.id)).toEqual(['article-starred'])

    repository.deleteArticlesByFeed(feed.id, true)
    repository.deleteFeed(feed.id)
    expect(repository.getFeedById(feed.id)).toBeNull()
    expect(repository.listArticlesByFeed(feed.id)).toEqual([])
    database.close()
  })

  it('archives only expired read and unstarred articles and records their links', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    const now = 1_786_000_000_000
    repository.upsertFeed(feed)
    repository.upsertArticle({ ...createArticle(feed.id), id: 'expired', url: 'https://example.com/expired', isUnread: false, isStarred: false, publishedAt: now - 2 * 86_400_000, updatedAt: now })
    repository.upsertArticle({ ...createArticle(feed.id), id: 'starred', url: 'https://example.com/starred', isUnread: false, isStarred: true, publishedAt: now - 2 * 86_400_000, updatedAt: now })
    repository.upsertArticle({ ...createArticle(feed.id), id: 'unread', url: 'https://example.com/unread', isUnread: true, isStarred: false, publishedAt: now - 2 * 86_400_000, updatedAt: now })
    repository.upsertArticle({ ...createArticle(feed.id), id: 'recent', url: 'https://example.com/recent', isUnread: false, isStarred: false, publishedAt: now, updatedAt: now })

    expect(repository.archiveExpiredArticlesForAccount(1, 86_400_000, now)).toBe(1)
    expect(repository.listArticles().map((article) => article.id).sort()).toEqual(['recent', 'starred', 'unread'])
    expect(repository.isArchivedLink(feed.id, 'https://example.com/expired')).toBe(true)
    expect(repository.isArchivedLink(feed.id, 'https://example.com/starred')).toBe(false)
    database.close()
  })

  it('updates article read and starred state in batches larger than 1000 rows', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    repository.upsertFeed(feed)
    const ids: string[] = []
    for (let index = 0; index < 1505; index += 1) {
      const id = `article-${index}`
      ids.push(id)
      repository.upsertArticle({
        ...createArticle(feed.id),
        id,
        url: `https://example.com/${index}`,
        updatedAt: 123
      })
    }

    repository.setArticleUnreadBatchForAccount(1, ids, false)
    repository.setArticleStarredBatchForAccount(1, ids, true)

    const states = repository.listArticleStateForAccount(1)
    expect(states).toHaveLength(1505)
    expect(states.every((article) => !article.isUnread && article.isStarred)).toBe(true)
    expect(repository.getArticleById(ids[0]!)?.updatedAt).toBe(123)
    database.close()
  })

  it('keeps large feed and group scopes independent from the global 200-article window', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    const secondGroupId = 'group-large'
    repository.upsertGroup({
      id: secondGroupId,
      accountId: 1,
      name: 'Large feeds',
      sortOrder: 1,
      isDefault: false
    })
    repository.upsertFeed({ ...feed, groupId: secondGroupId })

    for (let index = 0; index < 470; index += 1) {
      repository.upsertArticle({
        ...createArticle(feed.id),
        id: `rocket-${index}`,
        title: `Rocket ${index}`,
        url: `https://example.com/rocket/${index}`,
        publishedAt: 10_000 + index,
        isUnread: index < 469,
        isStarred: index === 469
      })
    }

    expect(repository.listArticles()).toHaveLength(200)
    expect(repository.listArticlesByFeed(feed.id)).toHaveLength(470)
    expect(repository.listArticlesByGroup(secondGroupId)).toHaveLength(470)
    expect(repository.listArticleSummaries()).toHaveLength(200)
    expect(repository.listArticleSummaries({ kind: 'feed', id: feed.id })).toHaveLength(470)
    expect(repository.listArticleSummaries({ kind: 'group', id: secondGroupId })).toHaveLength(470)
    expect(repository.listFeedArticleStats()).toEqual([
      { feedId: feed.id, total: 470, unread: 469, starred: 1 }
    ])
    database.close()
  })

  it('searches all cached article fields beyond the recent article window', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    repository.upsertFeed(feed)

    for (let index = 0; index < 220; index += 1) {
      repository.upsertArticle({
        ...createArticle(feed.id),
        id: `cached-${index}`,
        title: index === 219 ? 'Title keyword article' : `Cached article ${index}`,
        description: index === 218 ? 'Description keyword summary' : 'Description',
        contentHtml: index === 0 ? '<p>Body keyword is in an older cached article.</p>' : '<p>Body</p>',
        fullContentHtml: index === 1 ? '<article>Full keyword is in the reader cache.</article>' : null,
        publishedAt: 10_000 + index
      })
    }

    expect(repository.listArticles()).toHaveLength(200)

    const bodyResult = repository.searchArticles('keyword').find((result) => result.id === 'cached-0')
    expect(bodyResult).toMatchObject({
      id: 'cached-0',
      feedName: 'Example',
      matchField: 'content'
    })
    expect(bodyResult?.snippet).toContain('Body keyword')
    expect(repository.searchArticles('summary')[0]).toMatchObject({
      id: 'cached-218',
      matchField: 'description'
    })
    expect(repository.searchArticles('Title keyword')[0]).toMatchObject({
      id: 'cached-219',
      matchField: 'title'
    })
    expect(repository.searchArticles('Full keyword')[0]).toMatchObject({
      id: 'cached-1',
      matchField: 'content'
    })

    database.close()
  })

  it('lists lightweight recent article metadata and searches titles only', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    repository.upsertFeed(feed)
    repository.upsertArticle({
      ...createArticle(feed.id),
      id: 'metadata-older',
      title: 'Older article',
      description: 'Hidden title query marker',
      contentHtml: '<p>Body-only query marker</p>',
      publishedAt: 10
    })
    repository.upsertArticle({
      ...createArticle(feed.id),
      id: 'metadata-newer',
      title: 'Target title article',
      contentHtml: '<p>Large body should not be part of metadata result.</p>',
      publishedAt: 20
    })

    expect(repository.listArticleMetadata(10)).toEqual([
      { id: 'metadata-newer', feedName: 'Example', title: 'Target title article', url: 'https://example.com/article', publishedAt: 20 },
      { id: 'metadata-older', feedName: 'Example', title: 'Older article', url: 'https://example.com/article', publishedAt: 10 }
    ])
    expect(repository.listArticleMetadata(10, 'Target title')).toEqual([
      { id: 'metadata-newer', feedName: 'Example', title: 'Target title article', url: 'https://example.com/article', publishedAt: 20 }
    ])
    expect(repository.listArticleMetadata(10, 'Body-only')).toEqual([])
    expect(repository.getArticleMetadataById('metadata-newer')).toEqual(
      { id: 'metadata-newer', feedName: 'Example', title: 'Target title article', url: 'https://example.com/article', publishedAt: 20 }
    )
    database.close()
  })

  it('batch-queries existing article ids across the 800-parameter chunk boundary', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    repository.upsertFeed(feed)
    const articles = Array.from({ length: 1505 }, (_, index) => ({
      ...createArticle(feed.id),
      id: `existing-${index}`,
      url: `https://example.com/existing/${index}`
    }))
    repository.upsertFeedWithArticles(feed, articles)

    const ids = articles.map((article) => article.id)
    const existing = repository.existingArticleIds([...ids, 'missing-1', 'missing-2'])
    expect(existing.size).toBe(1505)
    expect(existing.has('existing-0')).toBe(true)
    expect(existing.has('existing-1504')).toBe(true)
    expect(existing.has('missing-1')).toBe(false)
    database.close()
  })

  it('batch-queries archived links across the 800-parameter chunk boundary', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    repository.upsertFeed(feed)
    const archived = ['https://example.com/archive/10', 'https://example.com/archive/1200']
    const insert = database.connection.prepare(
      'INSERT INTO archived_articles(feed_id,link,archived_at) VALUES(?,?,?)'
    )
    for (const link of archived) insert.run(feed.id, link, Date.now())
    const candidates = Array.from({ length: 1505 }, (_, index) => `https://example.com/archive/${index}`)

    expect([...repository.archivedLinks(feed.id, candidates)].sort()).toEqual([...archived].sort())
    database.close()
  })

  it('persists RSS HTTP validators independently from Feed records', () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const feed = createFeed()
    repository.upsertFeedWithArticles(feed, [createArticle(feed.id)], {
      rssHttpCache: {
        feedId: feed.id,
        feedUrl: feed.url,
        etag: '"etag-v1"',
        lastModified: 'Tue, 18 Aug 2026 12:00:00 GMT',
        updatedAt: 1234
      }
    })

    expect(repository.getRssHttpCache(feed.id)).toEqual({
      feedId: feed.id,
      feedUrl: feed.url,
      etag: '"etag-v1"',
      lastModified: 'Tue, 18 Aug 2026 12:00:00 GMT',
      updatedAt: 1234
    })
    expect(repository.getFeedById(feed.id)).not.toHaveProperty('etag')
    database.close()
  })
})

function createFeed(id = 'feed-1'): FeedRecord {
  const now = Date.now()
  return {
    id,
    groupId: DEFAULT_GROUP_ID,
    name: 'Example',
    url: 'https://example.com/feed.xml',
    sourcePageUrl: 'https://example.com/',
    sourceType: 'rss',
    icon: null,
    isNotification: false,
    isFullContent: false,
    isBrowser: false,
    dynamicRendering: false,
    createdAt: now,
    updatedAt: now
  }
}

function createArticle(feedId: string): ArticleRecord {
  const now = Date.now()
  return {
    id: 'article-1',
    feedId,
    title: 'Example article',
    url: 'https://example.com/article',
    author: null,
    publishedAt: now,
    description: 'Description',
    contentHtml: '<p>Body</p>',
    fullContentHtml: null,
    imageUrl: null,
    isUnread: true,
    isStarred: false,
    createdAt: now,
    updatedAt: now
  }
}


describe('P2 article boundaries', () => {
  it('limits all scopes and never transfers an existing article to another account', () => {
    const database = new DesktopDatabase(':memory:')
    try {
      const library = new LibraryRepository(database.connection)
      const accounts = new AccountRepository(database.connection, new MemorySecretStore())
      const feed = createFeed()
      library.upsertFeed(feed)
      for (let i = 0; i < 5; i++) library.upsertArticle({ ...createArticle(feed.id), id: `bounded-${i}`, title: 'needle', description: 'needle', contentHtml: 'needle' })
      for (const scope of [{ kind: 'all' }, { kind: 'feed', id: feed.id }, { kind: 'group', id: feed.groupId }] as const) {
        expect(library.listArticleSummaries(scope, 2)).toHaveLength(2)
      }
      const prepare = vi.spyOn(database.connection, 'prepare')
      expect(library.searchArticles('needle')).toHaveLength(5)
      expect(prepare.mock.calls.filter(([sql]) => sql.includes('LIKE'))).toHaveLength(1)
      prepare.mockRestore()
      expect(new Set(library.searchArticles('needle').map(row => row.id)).size).toBe(5)
      const original = library.getArticleById('bounded-0')!
      const other = accounts.add({ type: 'local' })
      library.upsertArticle({ ...original, accountId: other.id, title: 'stolen' })
      expect(library.getArticleByIdForAccount(1, original.id)).toEqual(original)
      expect(library.getArticleByIdForAccount(other.id, original.id)).toBeNull()
    } finally { database.close() }
  })
})
