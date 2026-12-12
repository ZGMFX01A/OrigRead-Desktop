import type { LibrarySyncMutationCapture } from '../sync/library-sync-mutation-capture'
import type { DatabaseSync } from 'node:sqlite'
import type { ArticleRecord } from '../../shared/library'

import type { LibraryRepository } from './library-repository'
import { PreparedStatement, toSqlBoolean, ARTICLE_ID_QUERY_CHUNK_SIZE } from './library-rows'

/** 按文章写入职责保留 SQLite 查询；调用方账户由入口显式捕获。 */
export class SqliteLibraryWriter {
  constructor(private readonly database: DatabaseSync, private readonly library: LibraryRepository, private readonly syncMutations?: LibrarySyncMutationCapture) {}

  setArticleFullContent(articleId: string, html: string | null): void {
    this.setArticleFullContentForAccount(this.library.getCurrentAccountId(), articleId, html)
  }

  /** 单条 SQLite 更新原子发布全文，行数交回调用方识别已删除的文章。 */
  setArticleFullContentForAccount(accountId: number, articleId: string, html: string | null): number {
    // 正文与引用一同发布；本机清理只标识驱逐，不向其他设备发送删除。
    if (html?.trim() && this.syncMutations) {
      let changes = 0
      this.syncMutations.captureArticleFullContent(accountId, articleId, html, () => {
        changes = this.persistFullContent(accountId, articleId, html)
      })
      return changes
    }
    const changes = this.persistFullContent(accountId, articleId, html)
    if (changes && html === null) this.syncMutations?.markArticleFullContentEvicted(accountId, articleId)
    return changes
  }

  persistFullContent(accountId: number, articleId: string, html: string | null): number {
    const result = this.database
      .prepare('UPDATE articles SET full_content_html = ?, updated_at = ? WHERE account_id = ? AND id = ?')
      .run(html, Date.now(), accountId, articleId)
    return Number(result.changes)
  }

  deleteArticlesByFeed(feedId: string, includeStarred = false, accountId = this.library.getCurrentAccountId()): void {
    this.database
      .prepare(`DELETE FROM articles WHERE feed_id = ? AND account_id = ?${includeStarred ? '' : ' AND is_starred = 0'}`)
      .run(feedId, accountId)
  }

  upsertArticle(article: ArticleRecord): void {
    this.upsertArticlesPrepared([article])
  }

  prepareArticleUpsert(): PreparedStatement {
    return this.database.prepare(`
      INSERT INTO articles (
        id, account_id, feed_id, title, url, author, published_at, description,
        content_html, full_content_html, image_url, is_unread, is_starred, is_read_later,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        feed_id = excluded.feed_id,
        title = excluded.title,
        url = excluded.url,
        author = excluded.author,
        published_at = excluded.published_at,
        description = excluded.description,
        content_html = excluded.content_html,
        full_content_html = COALESCE(excluded.full_content_html, articles.full_content_html),
        image_url = excluded.image_url,
        updated_at = excluded.updated_at
      WHERE articles.account_id = excluded.account_id
    `)
  }

  runArticleUpsert(statement: PreparedStatement, article: ArticleRecord): void {
    statement.run(
      article.id,
      article.accountId ?? this.library.getCurrentAccountId(),
      article.feedId,
      article.title,
      article.url,
      article.author,
      article.publishedAt,
      article.description,
      article.contentHtml,
      article.fullContentHtml,
      article.imageUrl,
      toSqlBoolean(article.isUnread),
      toSqlBoolean(article.isStarred),
      toSqlBoolean(article.isReadLater ?? false),
      article.createdAt,
      article.updatedAt
    )
  }

  upsertArticlesPrepared(articles: ArticleRecord[]): void {
    if (articles.length === 0) return
    const statement = this.prepareArticleUpsert()
    const mutate = () => {
      for (const article of articles) this.runArticleUpsert(statement, article)
    }
    if (!this.syncMutations?.captureLibraryMutation) return mutate()
    const accountId = articles[0]!.accountId ?? this.library.getCurrentAccountId()
    this.syncMutations.captureLibraryMutation(accountId, mutate, {
      articleIds: articles.map(article => article.id),
      feedIds: [...new Set(articles.map(article => article.feedId))]
    })
  }

  setArticleUnread(articleId: string, unread: boolean): void {
    this.setArticleUnreadForAccount(this.library.getCurrentAccountId(), articleId, unread)
  }

  setArticleUnreadForAccount(accountId:number, articleId:string, unread:boolean):void {
    const mutate = (): void => {
      this.database
        .prepare('UPDATE articles SET is_unread = ? WHERE account_id = ? AND id = ?')
        .run(toSqlBoolean(unread), accountId, articleId)
    }
    if (this.syncMutations) {
      this.syncMutations.captureArticleField(accountId, [articleId], 'isUnread', unread, mutate)
    } else {
      mutate()
    }
  }

  setArticleUnreadBatchForAccount(accountId:number, articleIds:string[], unread:boolean):void {
    const mutate = (): void => this.updateArticleBooleanBatch(accountId, articleIds, { column: 'is_unread', value: unread })
    if (this.syncMutations) {
      this.syncMutations.captureArticleField(accountId, articleIds, 'isUnread', unread, mutate)
    } else {
      mutate()
    }
  }

  setArticleStarred(articleId: string, starred: boolean): void {
    this.setArticleStarredForAccount(this.library.getCurrentAccountId(), articleId, starred)
  }

  setArticleStarredForAccount(accountId:number, articleId:string, starred:boolean):void {
    const mutate = (): void => {
      this.database
        .prepare('UPDATE articles SET is_starred = ? WHERE account_id = ? AND id = ?')
        .run(toSqlBoolean(starred), accountId, articleId)
    }
    if (this.syncMutations) {
      this.syncMutations.captureArticleField(accountId, [articleId], 'isStarred', starred, mutate)
    } else {
      mutate()
    }
  }

  setArticleStarredBatchForAccount(accountId:number, articleIds:string[], starred:boolean):void {
    const mutate = (): void => this.updateArticleBooleanBatch(accountId, articleIds, { column: 'is_starred', value: starred })
    if (this.syncMutations) {
      this.syncMutations.captureArticleField(accountId, articleIds, 'isStarred', starred, mutate)
    } else {
      mutate()
    }
  }

  setArticleReadLater(articleId: string, readLater: boolean): void {
    const accountId = this.library.getCurrentAccountId()
    const mutate = (): void => {
      this.database.prepare('UPDATE articles SET is_read_later=?,updated_at=? WHERE account_id=? AND id=?')
        .run(toSqlBoolean(readLater), Date.now(), accountId, articleId)
    }
    if (this.syncMutations) this.syncMutations.captureArticleField(accountId, [articleId], 'isReadLater', readLater, mutate)
    else mutate()
  }

  updateArticleBooleanBatch(
    accountId:number,
    articleIds:string[],
    options: { column:'is_unread'|'is_starred'; value:boolean }
  ):void {
    const { column, value } = options
    const ids=[...new Set(articleIds)]
    if(ids.length===0)return
    this.library.transaction(() => {
      for(let offset=0;offset<ids.length;offset+=ARTICLE_ID_QUERY_CHUNK_SIZE){
        const chunk=ids.slice(offset,offset+ARTICLE_ID_QUERY_CHUNK_SIZE)
        const placeholders=chunk.map(()=>'?').join(',')
        this.database.prepare(
          `UPDATE articles SET ${column}=? WHERE account_id=? AND id IN (${placeholders})`
        ).run(toSqlBoolean(value),accountId,...chunk)
      }
    })
  }
}
