import type { DatabaseSync } from 'node:sqlite'
import { safeFetch, type SafeFetchOptions } from '../network/safe-fetch'
import { DESKTOP_BROWSER_USER_AGENT } from '../network/user-agent-policy'
import { decodeHttpText } from '../network/http-text-decoder'
import { MAX_HTML_RESPONSE_BYTES, readResponseBytes } from '../network/safe-response-reader'
import type { FullContentFetchResult, FullContentFailureReason } from '../../shared/reader'
import type { ArticleRecord, FeedRecord } from '../../shared/library'
import { LibraryRepository } from '../database/library-repository'
import { DesktopSyncLocalBlobStore } from '../sync/sync-local-blob-store'
import { DesktopSyncBlobStateService } from '../sync/sync-blob-state'
import { DesktopSyncLocalEvictionService } from '../sync/sync-alias-protocol'
import type { ChangeIdentity } from '../sync/sync-local-mutation'
import { SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND } from '../sync/sync-blob-payload'
import { ContentExtractionService } from './content-extraction-service'
import { DynamicArticleContentService } from './dynamic-article-content-service'
import {
  classifyFullContentHtml,
  classifyFullContentHttpStatus,
  FullContentError
} from './full-content-failure'
import { renderArticleContent } from './reader-content-service'

// 沿用全文请求的网络等待时间和静态页面解析规模。
const REQUEST_TIMEOUT_MS = 15_000
const MAX_STATIC_HTML_CHARS = 2_000_000

interface ContentRequest {
  article: ArticleRecord
  feed: FeedRecord
}

export interface ArticlePagePayload {
  status: number
  finalUrl: string
  html: string
}

export type ArticlePageFetcher = (url: string, signal?: AbortSignal) => Promise<ArticlePagePayload>

/** 对齐 Android ReaderCacheHelper + RssHelper.parseFullContent；Desktop 使用 articles.full_content_html 作为持久缓存。 */
export class ArticleFullContentService {
  constructor(
    private readonly repository: LibraryRepository,
    private readonly extractionService: ContentExtractionService,
    private readonly dynamicService: DynamicArticleContentService,
    private readonly fetcher: ArticlePageFetcher = defaultArticlePageFetcher,
    private readonly database?: DatabaseSync,
    private readonly localBlobStore?: DesktopSyncLocalBlobStore,
  ) {}

  /** 网络开始前固定文章和账户，缓存读取故障与网络故障分别报告。 */
  async readOrFetch(articleId: string, allowDynamicFallback = true, signal?: AbortSignal): Promise<FullContentFetchResult> {
    let article: ArticleRecord | null
    try {
      article = this.repository.getArticleById(articleId)
    } catch (error) {
      // SQLite 读取失败不能伪装成缓存缺失并继续请求远端。
      if (!isSqliteFailure(error)) throw error
      console.error('全文缓存读取失败', error)
      return this.failure('CACHE_STORAGE')
    }
    if (!article) throw new Error(`文章不存在：${articleId}`)
    const feed = this.repository.getFeedByIdForAccount(article.accountId!, article.feedId)
    if (!feed) return this.failure('ARTICLE_UNAVAILABLE')
    const request = { article, feed }
    if (article.fullContentHtml?.trim()) return this.success(request)
    const synced = this.restoreSyncedFullContent(request)
    if (synced) return synced
    if (!article.url || !isHttpUrl(article.url)) return this.failure('INVALID_URL')
    return this.fetchContent(request, allowDynamicFallback, signal)
  }

  /** 静态和动态提取共用入口快照，异步返回后只写该文章所属账户。 */
  private async fetchContent(request: ContentRequest, allowDynamicFallback: boolean, signal?: AbortSignal): Promise<FullContentFetchResult> {
    const { article } = request
    let payload: ArticlePagePayload
    try {
      if (signal?.aborted) return this.failure('NETWORK')
      payload = await this.fetcher(article.url!, signal)
    } catch (error) {
      // 已知全文错误保留分类，其余抓取异常进入网络失败出口。
      if (error instanceof FullContentError) return this.failure(error.reason)
      return this.failure('NETWORK')
    }

    if (signal?.aborted) return this.failure('NETWORK')

    let failureReason: FullContentFailureReason
    if (payload.status >= 200 && payload.status < 300) {
      const extracted = this.extractionService.extract(payload.html, payload.finalUrl, article.title)
      if (extracted) {
        if (signal?.aborted) return this.failure('NETWORK')
        return this.cacheAndReturn(request, extracted.html)
      }
      failureReason = classifyFullContentHtml(payload.html)
    } else {
      failureReason = classifyFullContentHttpStatus(payload.status)
    }

    if (signal?.aborted) return this.failure('NETWORK')

    if (allowDynamicFallback) {
      const dynamic = await this.dynamicService.extract({
        url: article.url!,
        expectedTitle: article.title,
        staticHtml: payload.html,
        staticFailureReason: failureReason,
        allowRestrictedFallback: failureReason === 'ACCESS_RESTRICTED',
        signal
      })
      if (signal?.aborted) return this.failure('NETWORK')
      if (dynamic) return this.cacheAndReturn(request, dynamic.html)
    }
    return this.failure(failureReason)
  }

  /** 仅缓存写入失败允许继续阅读，并显式携带保存错误；删除后的文章仍明确失败。 */
  private cacheAndReturn(request: ContentRequest, html: string): FullContentFetchResult {
    try {
      const changed = this.repository.setArticleFullContentForAccount(request.article.accountId!, request.article.id, html)
      if (changed !== 1) return this.failure('ARTICLE_UNAVAILABLE')
    } catch (error) {
      // 提取已经成功，SQLite 故障单独报告，不丢弃可读正文或掩盖其它编程异常。
      if (!isSqliteFailure(error)) throw error
      console.warn('全文未能保存离线缓存', error)
      return { ...this.success(request, html), cacheWriteError: error.message }
    }
    return this.success(request, html)
  }

  /** 仅从未被本机驱逐的同代引用恢复已验签正文。 */
  private restoreSyncedFullContent(request: ContentRequest): FullContentFetchResult | null {
    if (!this.database || !this.localBlobStore) return null
    const articleId = request.article.id
    const identity = restorableArticle(this.database, request.article)
    if (!identity) return null

    const reference = this.database.prepare(`
      SELECT hash FROM sync_blob_reference
      WHERE sync_space_id=? AND replication_lane_id='ARTICLE_STATE'
        AND owner_entity_type='article' AND owner_entity_sync_id=? AND owner_entity_generation=?
        AND reference_kind=?
      ORDER BY created_at DESC LIMIT 1
    `).get(
      identity.syncSpaceId,
      identity.syncId,
      identity.generation,
      SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND
    ) as { hash: string } | undefined
    if (!reference) return null
    const manifest = this.database.prepare(
      'SELECT total_bytes,availability_state FROM sync_blob_manifest WHERE hash=? LIMIT 1'
    ).get(reference.hash) as { total_bytes: number; availability_state: string } | undefined
    if (!manifest) return null

    const blobState = new DesktopSyncBlobStateService(this.database)
    const bytes = this.localBlobStore.readVerified(reference.hash)
    if (bytes && bytes.byteLength === Number(manifest.total_bytes)) {
      blobState.markReadyVerified(reference.hash, bytes.byteLength)
      const html = Buffer.from(bytes).toString('utf8')
      if (html.trim()) {
        this.repository.setArticleFullContentFromSync(articleId, html)
        return this.success(request, html)
      }
    }
    if (manifest.availability_state === 'READY') blobState.markMissing(reference.hash)
    return this.failure('SYNC_PENDING')
  }

  /** 直接消费已捕获正文，避免写入后切账户导致第二次读取失败。 */
  private success(request: ContentRequest, html = request.article.fullContentHtml): FullContentFetchResult {
    return {
      ok: true,
      content: renderArticleContent({ ...request.article, fullContentHtml: html }, request.feed),
      failureReason: null
    }
  }

  private failure(reason: FullContentFailureReason): FullContentFetchResult {
    return { ok: false, content: null, failureReason: reason }
  }
}

/** 驱逐检查和正文查询复用同一账户绑定及映射代次。 */
function restorableArticle(database: DatabaseSync, article: ArticleRecord): ChangeIdentity | null {
  const binding = database.prepare(
    'SELECT sync_space_id FROM sync_local_space_binding WHERE local_account_id=? LIMIT 1'
  ).get(article.accountId!) as { sync_space_id: string } | undefined
  if (!binding) return null
  const mapping = database.prepare(`
    SELECT sync_id,generation FROM sync_identity_mapping
    WHERE sync_space_id=? AND entity_type='article' AND local_id=? LIMIT 1
  `).get(binding.sync_space_id, article.id) as { sync_id: string; generation: number } | undefined
  if (!mapping) return null
  const identity: ChangeIdentity = {
    syncSpaceId: binding.sync_space_id, entityType: 'article', syncId: mapping.sync_id, generation: Number(mapping.generation)
  }
  const localEviction = new DesktopSyncLocalEvictionService(database)
  return localEviction.isEvicted(identity, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND) ? null : identity
}

export async function defaultArticlePageFetcher(url: string, signal?: AbortSignal, safeFetchOptions: SafeFetchOptions = {}): Promise<ArticlePagePayload> {
  if (!isHttpUrl(url)) throw new FullContentError('INVALID_URL', '全文地址必须是 HTTP(S) URL')
  const response = await safeFetch(url, {
    redirect: 'follow',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      'user-agent': DESKTOP_BROWSER_USER_AGENT,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
    }
  }, safeFetchOptions)
  const bytes = await readResponseBytes(response, MAX_HTML_RESPONSE_BYTES, signal)
  const html = decodeHttpText(bytes, response.headers.get('content-type'), 'html').slice(0, MAX_STATIC_HTML_CHARS)
  return { status: response.status, finalUrl: response.url || url, html }
}

function isHttpUrl(value: string): boolean {
  try { return ['http:', 'https:'].includes(new URL(value).protocol) }
  catch { return false }
}

/** Node SQLite 使用独立错误代码；网络和提取异常不进入离线存储失败分支。 */
function isSqliteFailure(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('ERR_SQLITE')
}
