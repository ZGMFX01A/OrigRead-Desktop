import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { rememberEvictedParents, type EvictedArticle } from '../sync/sync-evicted-article-parent'

import type { LibraryRepository } from './library-repository'
import { ARTICLE_ID_QUERY_CHUNK_SIZE } from './library-rows'

/** 按归档清理职责保留 SQLite 查询；调用方账户由入口显式捕获。 */
export class SqliteLibraryArchive {
  constructor(private readonly database: DatabaseSync, private readonly library: LibraryRepository) {}

  /** 仅本地清理，不为非收藏文章生成全局删除。 */
  deleteNonStarredArticlesForAccount(accountId: number): void {
    this.evict(accountId, { condition: 'is_starred=0', args: [] })
  }

  /** 清空来源缓存保留原有收藏开关，并在同一事务内保存驱逐见证。 */
  deleteArticlesByFeed(feedId: string, includeStarred: boolean, accountId: number): void {
    const condition = includeStarred ? 'feed_id=?' : 'feed_id=? AND is_starred=0'
    this.evict(accountId, { condition, args: [feedId] })
  }

  /** 抓取淘汰的文章只处理本次实际删除的行，避免按旧 ID 一条条扫描。 */
  removeObsolete(accountId: number, ids: readonly string[]): void {
    if (!ids.length) return
    this.evict(accountId, { condition: 'id IN (SELECT value FROM json_each(?)) AND is_starred=0', args: [JSON.stringify(ids)] })
  }

  /** DELETE RETURNING 只取本机已删除的身份；归档另外需要链接，普通清理不读正文和链接。 */
  private evict(accountId: number, scope: { condition: string; args: SQLInputValue[] }, archiveAt?: number): number {
    return this.library.transaction(() => {
      const binding = this.database.prepare('SELECT sync_space_id FROM sync_local_space_binding WHERE local_account_id=?')
        .get(accountId)
      const sql = `DELETE FROM articles WHERE account_id=? AND ${scope.condition}`
      if (!binding && archiveAt == null) return Number(this.database.prepare(sql).run(accountId, ...scope.args).changes)
      const url = archiveAt == null ? 'NULL AS url' : 'url'
      const rows = this.database.prepare(`${sql} RETURNING id,feed_id,${url}`)
        .all(accountId, ...scope.args) as unknown as EvictedArticle[]
      if (binding) rememberEvictedParents(this.database, String(binding.sync_space_id), rows)
      if (archiveAt != null && rows.length) this.retainArchive(rows, archiveAt)
      return rows.length
    })
  }

  isArchivedLink(feedId:string,link:string|null|undefined):boolean {
    if(!link)return false
    return this.database.prepare('SELECT 1 AS found FROM archived_articles WHERE feed_id=? AND link=?')
      .get(feedId,link)!==undefined
  }

  archivedLinks(feedId: string, links: Array<string | null | undefined>): Set<string> {
    const candidates = [...new Set(links.filter((link): link is string => Boolean(link)))]
    if (candidates.length === 0) return new Set()
    const archived = new Set<string>()
    for (let offset = 0; offset < candidates.length; offset += ARTICLE_ID_QUERY_CHUNK_SIZE) {
      const chunk = candidates.slice(offset, offset + ARTICLE_ID_QUERY_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = this.database.prepare(
        `SELECT link FROM archived_articles WHERE feed_id = ? AND link IN (${placeholders})`
      ).all(feedId, ...chunk) as unknown as Array<{ link: string }>
      for (const row of rows) archived.add(row.link)
    }
    return archived
  }

  /** 过期已读文章移入本机归档；仍未读或已收藏的行不参与清理。 */
  archiveExpiredArticlesForAccount(accountId: number, keepArchivedMillis: number, now = Date.now()): number {
    if (keepArchivedMillis <= 0) return 0
    return this.evict(accountId, {
      condition: 'COALESCE(published_at,created_at)<? AND is_unread=0 AND is_starred=0',
      args: [now - keepArchivedMillis]
    }, now)
  }

  /** 同时记住稳定主键和可选链接，防止已归档内容随后又被抓取。 */
  private retainArchive(rows: readonly EvictedArticle[], now: number): void {
    const insert = this.database.prepare(`
      INSERT INTO archived_articles(feed_id,link,archived_at) VALUES(?,?,?)
      ON CONFLICT(feed_id,link) DO UPDATE SET archived_at=excluded.archived_at
    `)
    const insertIdentity = this.database.prepare(`
      INSERT INTO archived_article_ids(feed_id,article_id,archived_at) VALUES(?,?,?)
      ON CONFLICT(feed_id,article_id) DO UPDATE SET archived_at=excluded.archived_at
    `)
    for (const row of rows) {
      if (row.url) insert.run(row.feed_id, row.url, now)
      insertIdentity.run(row.feed_id, row.id, now)
    }
  }

  /** 无链接文章按稳定 ID 查询归档墓碑，仍分批处理完整候选集合。 */
  archivedArticleIds(feedId: string, ids: string[]): Set<string> {
    const archived = new Set<string>()
    for (let offset = 0; offset < ids.length; offset += ARTICLE_ID_QUERY_CHUNK_SIZE) {
      const chunk = ids.slice(offset, offset + ARTICLE_ID_QUERY_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = this.database.prepare(
        `SELECT article_id FROM archived_article_ids WHERE feed_id = ? AND article_id IN (${placeholders})`
      ).all(feedId, ...chunk) as unknown as Array<{ article_id: string }>
      for (const row of rows) archived.add(row.article_id)
    }
    return archived
  }
}
