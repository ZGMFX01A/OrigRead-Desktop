const noIconFinder: RssIconFinder = { findBestIcon: async () => null }

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { FeedRecord } from '../../../shared/library'
import { DesktopDatabase } from '../../database/database'
import { LibraryRepository } from '../../database/library-repository'
import { DEFAULT_GROUP_ID } from '../../database/migrations'
import { RssDiscoveryService, type RssFetchPayload, type RssFetcher } from './rss-discovery-service'
import type { RssIconFinder } from './best-icon-finder'
import { RssSubscriptionService } from './rss-subscription-service'
import type { RssHubResolver } from '../rsshub/rsshub-resolver'
import { ArticleFilterRepository } from '../../filter/article-filter-repository'

describe('RssSubscriptionService', () => {
  it('recovers a source received through sync before its first refresh', async () => {
    const database = new DesktopDatabase(':memory:')
    try {
      const repository = new LibraryRepository(database.connection)
      const oldUrl = 'https://old.example.com/zhihu/hot'
      const newUrl = 'https://new.example.com/zhihu/hot'
      const feed = createFeed('received-feed', oldUrl, 'rsshub://zhihu/hot', Date.now())
      repository.upsertFeed(feed)
      repository.replaceRssHubSourceUrlFromSync(feed.id, 'rsshub://zhihu/hot')
      const discovery = { parseDirectConditional: async () => { throw new Error('offline') } } as unknown as RssDiscoveryService
      const recovered = await new RssDiscoveryService(async (url) => rssPayload(url, RSS_ONE), noIconFinder).parseDirect(newUrl)
      const probe = vi.fn(async () => [{ available: true, feed: recovered, match: { feedUrl: newUrl }, routePath: '/zhihu/hot', instanceBaseUrl: 'https://new.example.com' }])
      const resolver = { probeRouteForRecovery: probe, probe: vi.fn(async () => []) } as unknown as RssHubResolver
      await new RssSubscriptionService(repository, discovery, { resolver }).refresh(feed.id)
      expect(probe).toHaveBeenCalledWith('/zhihu/hot', null)
      expect(resolver.probe).not.toHaveBeenCalled()
      expect(repository.getFeedById(feed.id)?.url).toBe(newUrl)
      expect(repository.getRssHubDescriptor(feed.id)?.lastResolvedUrl).toBe(newUrl)
    } finally { database.close() }
  })

  it('refreshes a valid empty RSSHub feed without switching instances and preserves logical provenance', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const physical = 'https://hub.example.com/zhihu/hot'
    const logical = 'rsshub://zhihu/hot'
    const feed = createFeed('logical-feed', physical, logical, Date.now())
    repository.upsertRssHubFeedWithArticles(feed, [], {
      originalInput: logical, routePath: '/zhihu/hot', preferredInstance: null,
      lastResolvedInstance: 'https://hub.example.com', lastResolvedUrl: physical
    })
    const probe = vi.fn(async () => [])
    const discovery = new RssDiscoveryService(async (url) => rssPayload(url, '<rss version="2.0"><channel><title>Quiet</title><link>https://example.com</link><description>Feed</description></channel></rss>'), noIconFinder)
    try {
      const service = new RssSubscriptionService(repository, discovery, { resolver: { probeRouteForRecovery: probe } as unknown as RssHubResolver })
      expect(await service.refresh(feed.id)).toMatchObject({ fetchedArticles: 0, insertedArticles: 0 })
      expect(probe).not.toHaveBeenCalled()
      expect(repository.getFeedById(feed.id)).toMatchObject({ url: physical, sourcePageUrl: logical })
    } finally {
      database.close()
    }
  })

  it('rolls back feed, articles and cache when saving the recovered descriptor fails', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const oldUrl = 'https://old.example.com/zhihu/hot'
    const newUrl = 'https://new.example.com/zhihu/hot'
    const feed = createFeed('atomic-feed', oldUrl, 'rsshub://zhihu/hot', Date.now())
    const descriptor = { originalInput: 'rsshub://zhihu/hot', routePath: '/zhihu/hot', preferredInstance: null, lastResolvedInstance: 'https://old.example.com', lastResolvedUrl: oldUrl }
    repository.upsertRssHubFeedWithArticles(feed, [], descriptor)
    const discovery = { parseDirectConditional: async () => { throw new Error('offline') } } as unknown as RssDiscoveryService
    const recovered = await new RssDiscoveryService(async (url) => rssPayload(url, RSS_ONE), noIconFinder).parseDirect(newUrl)
    const resolver = { probeRouteForRecovery: async () => [{ available: true, feed: recovered, match: { feedUrl: newUrl }, routePath: '/zhihu/hot', instanceBaseUrl: 'https://new.example.com' }] } as unknown as RssHubResolver
    vi.spyOn(repository, 'setRssHubDescriptor').mockImplementation(() => { throw new Error('descriptor write failed') })
    try {
      await expect(new RssSubscriptionService(repository, discovery, { resolver: resolver }).refresh(feed.id)).rejects.toThrow('descriptor write failed')
      expect(repository.getFeedById(feed.id)?.url).toBe(oldUrl)
      expect(repository.listArticlesByFeed(feed.id)).toEqual([])
      expect(repository.getRssHttpCache(feed.id)).toBeNull()
      expect(repository.getRssHubDescriptor(feed.id)).toEqual(descriptor)
    } finally {
      database.close()
    }
  })

  it('adds a discovered feed and persists its first article', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const service = createService(repository, RSS_ONE)

    const result = await service.add('https://example.com/feed.xml')

    expect(result.insertedArticles).toBe(1)
    expect(repository.listFeeds()[0]).toMatchObject({
      id: result.feedId,
      url: 'https://example.com/feed.xml',
      sourceType: 'rss'
    })
    expect(repository.listArticles()[0]).toMatchObject({
      title: 'Article one',
      url: 'https://example.com/1',
      isUnread: true,
      isStarred: false
    })
    database.close()
  })

  it('refreshes by feed link and preserves local read/starred state while inserting new links', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    let xml = RSS_ONE
    const fetcher: RssFetcher = async (url) => rssPayload(url, xml)
    const service = new RssSubscriptionService(repository, new RssDiscoveryService(fetcher, noIconFinder))
    const added = await service.add('https://example.com/feed.xml')
    const first = repository.listArticles()[0]!
    repository.setArticleUnread(first.id, false)
    repository.setArticleStarred(first.id, true)

    xml = RSS_TWO
    const refreshed = await service.refresh(added.feedId)
    const articles = repository.listArticles()
    const original = articles.find((article) => article.url === 'https://example.com/1')!

    expect(refreshed).toMatchObject({ fetchedArticles: 2, insertedArticles: 1 })
    expect(articles).toHaveLength(2)
    expect(original.isUnread).toBe(false)
    expect(original.isStarred).toBe(true)
    database.close()
  })

  it('repairs an empty legacy Website source when its URL is actually a direct RSS feed', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const now = 1_786_000_000_000
    const legacy = {
      ...createFeed('legacy-website-rss', 'https://example.com/feed.xml', 'https://example.com/feed.xml', now),
      name: 'Legacy website source',
      sourceType: 'website' as const,
      dynamicRendering: true
    }
    repository.upsertFeed(legacy)
    const service = createService(repository, RSS_ONE)

    const recovered = await service.tryRecoverMisclassifiedEmptyWebsite(legacy.id, now + 1)

    expect(recovered).toMatchObject({ feedId: legacy.id, fetchedArticles: 1, insertedArticles: 1 })
    expect(repository.getFeedById(legacy.id)).toMatchObject({
      id: legacy.id,
      name: 'Example',
      sourceType: 'rss',
      url: 'https://example.com/feed.xml',
      dynamicRendering: false
    })
    expect(repository.listArticlesByFeed(legacy.id)).toHaveLength(1)
    database.close()
  })

  it('does not reclassify a Website source that already contains articles', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const now = 1_786_000_000_000
    const legacy = {
      ...createFeed('website-with-content', 'https://example.com/feed.xml', 'https://example.com/feed.xml', now),
      sourceType: 'website' as const
    }
    repository.upsertFeed(legacy)
    repository.upsertArticle({
      id: 'legacy-article',
      feedId: legacy.id,
      title: 'Existing website article',
      url: 'https://example.com/old',
      author: null,
      publishedAt: now,
      description: '',
      contentHtml: null,
      fullContentHtml: null,
      imageUrl: null,
      isUnread: true,
      isStarred: false,
      createdAt: now,
      updatedAt: now
    })
    const service = createService(repository, RSS_ONE)

    expect(await service.tryRecoverMisclassifiedEmptyWebsite(legacy.id, now + 1)).toBeNull()
    expect(repository.getFeedById(legacy.id)?.sourceType).toBe('website')
    expect(repository.listArticlesByFeed(legacy.id)).toHaveLength(1)
    database.close()
  })

  it('does not reinsert a Local RSS article whose link was archived by keepArchived', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const fetcher: RssFetcher = async (url) => rssPayload(url, RSS_ONE)
    const service = new RssSubscriptionService(repository, new RssDiscoveryService(fetcher, noIconFinder))
    const added = await service.add('https://example.com/feed.xml')
    const article = repository.listArticles()[0]!
    repository.setArticleUnread(article.id, false)
    database.connection.prepare('UPDATE articles SET published_at=? WHERE id=?').run(1, article.id)
    expect(repository.archiveExpiredArticlesForAccount(1, 86_400_000, Date.now())).toBe(1)
    expect(repository.listArticles()).toHaveLength(0)

    const refreshed = await service.refresh(added.feedId)
    expect(refreshed.fetchedArticles).toBe(0)
    expect(refreshed.insertedArticles).toBe(0)
    expect(repository.listArticles()).toHaveLength(0)
    database.close()
  })

  it('uses saved RSS validators and returns 0-0 on 304 without touching feed or article timestamps', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const lastModified = 'Tue, 18 Aug 2026 12:00:00 GMT'
    const seenValidators: Array<{ etag?: string | null; lastModified?: string | null }> = []
    const fetcher: RssFetcher = async (url, validators) => {
      seenValidators.push(validators ?? {})
      if (validators?.etag === '"etag-v1"') {
        return {
          finalUrl: url,
          contentType: null,
          bytes: new Uint8Array(),
          notModified: true,
          etag: '"etag-v1"',
          lastModified
        }
      }
      return {
        ...rssPayload(url, RSS_ONE),
        etag: '"etag-v1"',
        lastModified
      }
    }
    const service = new RssSubscriptionService(repository, new RssDiscoveryService(fetcher, noIconFinder))
    const added = await service.add('https://example.com/feed.xml')
    const initialCache = repository.getRssHttpCache(added.feedId)!
    expect(initialCache).toMatchObject({
      etag: '"etag-v1"',
      lastModified
    })
    const before304Feed = repository.getFeedById(added.feedId)!
    const before304Article = repository.listArticlesByFeed(added.feedId)[0]!

    expect(await service.refresh(added.feedId, 2000)).toEqual({
      feedId: added.feedId,
      fetchedArticles: 0,
      insertedArticles: 0
    })
    expect(seenValidators.at(-1)).toEqual({ etag: '"etag-v1"', lastModified })
    expect(repository.getFeedById(added.feedId)?.updatedAt).toBe(before304Feed.updatedAt)
    expect(repository.listArticlesByFeed(added.feedId)[0]?.updatedAt).toBe(before304Article.updatedAt)
    expect(repository.getRssHttpCache(added.feedId)?.updatedAt).toBe(initialCache.updatedAt)
    database.close()
  })

  it('recovers a failed RSSHub instance by logical route and updates resolved descriptor state', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const oldUrl = 'https://old-rsshub.example.com/cls/hot'
    const sourceUrl = 'https://www.cls.cn/'
    const newUrl = 'https://new-rsshub.example.com/cls/hot'
    const now = Date.now()
    const feed = createFeed('feed-rsshub', oldUrl, sourceUrl, now)
    repository.upsertRssHubFeedWithArticles(feed, [], {
      originalInput: 'https://rsshub.app/cls/hot',
      routePath: '/cls/hot',
      preferredInstance: 'https://rsshub.app',
      lastResolvedInstance: 'https://old-rsshub.example.com',
      lastResolvedUrl: oldUrl
    })

    const discovery = {
      discover: async () => { throw new Error('not used') },
      parseDirectConditional: async () => { throw new Error('old instance offline') }
    } as unknown as RssDiscoveryService
    const probeRoute = vi.fn(async () => [{
        state: 'available',
        available: true,
        message: null,
        routePath: '/cls/hot',
        instanceBaseUrl: 'https://new-rsshub.example.com',
        match: {
          route: { id: 'cls-hot', name: '热门文章排行榜', host: 'cls.cn', pathPrefix: '/', target: '/cls/hot' },
          feedUrl: newUrl,
          parameters: {},
          missingParameters: [],
          resolved: true
        },
        feed: {
          feedUrl: newUrl,
          sourcePageUrl: sourceUrl,
          discoveredFromPage: false,
          title: '财联社',
          siteUrl: sourceUrl,
          iconUrl: null,
          items: [{
            sourceId: 'article-1',
            title: 'Recovered article',
            link: 'https://www.cls.cn/detail/1',
            author: null,
            publishedAt: now,
            descriptionHtml: 'Recovered',
            contentHtml: null,
            imageUrl: null
          }]
        }
      }])
    const resolver = { probeRoute, probeRouteForRecovery: probeRoute, probe: vi.fn(), isEnabled: () => true } as unknown as RssHubResolver

    try {
      const service = new RssSubscriptionService(repository, discovery, { resolver: resolver })
      const result = await service.refresh(feed.id)
      expect(result.insertedArticles).toBe(1)
      expect(repository.getFeedById(feed.id)?.url).toBe(newUrl)
      expect(probeRoute).toHaveBeenCalledWith('/cls/hot', 'https://old-rsshub.example.com')
      expect(repository.getRssHubDescriptor(feed.id)).toEqual({
        originalInput: 'https://rsshub.app/cls/hot',
        routePath: '/cls/hot',
        preferredInstance: 'https://rsshub.app',
        lastResolvedInstance: 'https://new-rsshub.example.com',
        lastResolvedUrl: newUrl
      })
    } finally {
      database.close()
    }
  })

  it('applies global article filters before new RSS articles are persisted', async () => {
    const database = new DesktopDatabase(':memory:')
    const repository = new LibraryRepository(database.connection)
    const dir = mkdtempSync(join(tmpdir(), 'origread-rss-filter-'))
    try {
      const filters = new ArticleFilterRepository(join(dir, 'filters.json'))
      filters.add('Article two', 'KEYWORD')
      const fetcher: RssFetcher = async (url) => rssPayload(url, RSS_TWO)
      const service = new RssSubscriptionService(repository, new RssDiscoveryService(fetcher, noIconFinder), { articleFilters: filters })

      const added = await service.add('https://example.com/feed.xml')
      expect(added.insertedArticles).toBe(1)
      expect(repository.listArticles().map((article) => article.title)).toEqual(['Article one updated'])
      expect(filters.snapshot().stats.totalFiltered).toBe(1)
    } finally {
      database.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function createFeed(id: string, url: string, sourcePageUrl: string, now: number): FeedRecord {
  return {
    id,
    groupId: DEFAULT_GROUP_ID,
    name: 'RSSHub source',
    url,
    sourcePageUrl,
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

function createService(repository: LibraryRepository, xml: string): RssSubscriptionService {
  const fetcher: RssFetcher = async (url) => rssPayload(url, xml)
  return new RssSubscriptionService(repository, new RssDiscoveryService(fetcher, noIconFinder))
}

function rssPayload(url: string, xml: string): RssFetchPayload {
  return {
    finalUrl: url,
    contentType: 'application/rss+xml; charset=UTF-8',
    bytes: new TextEncoder().encode(xml)
  }
}

const RSS_ONE = `<?xml version="1.0"?><rss version="2.0"><channel>
<title>Example</title><link>https://example.com/</link>
<item><guid>one</guid><title>Article one</title><link>https://example.com/1</link><description>First</description></item>
</channel></rss>`

const RSS_TWO = `<?xml version="1.0"?><rss version="2.0"><channel>
<title>Example updated</title><link>https://example.com/</link>
<item><guid>two</guid><title>Article two</title><link>https://example.com/2</link><description>Second</description></item>
<item><guid>one</guid><title>Article one updated</title><link>https://example.com/1</link><description>First updated</description></item>
</channel></rss>`
