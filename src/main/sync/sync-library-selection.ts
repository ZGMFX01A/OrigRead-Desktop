import type { DatabaseSync } from 'node:sqlite'

/** 普通编辑携带受影响实体；只有导入和初始化才读取整个账户。 */
export interface SyncLibrarySelection {
  groupIds?: readonly string[]
  feedIds?: readonly string[]
  articleIds?: readonly string[]
  articleFeedIds?: readonly string[]
  cascade?: boolean
}

export type LibraryKind = 'group' | 'feed' | 'article'
export type LibraryFields = Record<string, unknown>
export type LibraryRows = Record<LibraryKind, Map<string, LibraryFields>>

interface Selection {
  database: DatabaseSync
  accountId: number
  scope?: SyncLibrarySelection
}

/** 仅投影同步协议字段，正文 Blob、自动检测缓存和本机元数据不进入差异比较。 */
const projection = {
  group: { table: 'groups', fields: 'id,name' },
  feed: { table: 'feeds', fields: `id,name,url,source_type AS sourceType,icon,group_id AS groupLocalId,
    is_notification AS isNotification,is_full_content AS isFullContent,is_browser AS isBrowser` },
  article: { table: 'articles', fields: `id,feed_id AS feedLocalId,title,COALESCE(url,'') AS url,author,
    COALESCE(published_at,created_at) AS publishedAt,description,COALESCE(content_html,'') AS contentHtml,
    image_url AS imageUrl,is_unread AS isUnread,is_starred AS isStarred,is_read_later AS isReadLater` }
}

/** 每个视图只展开一次选区。先查子行再补齐父行，普通改名不会遍历所有下属订阅和文章。 */
export function readLibraryRows(input: Selection): LibraryRows {
  const scope = input.scope
  if (!scope) return { group: read(input, 'group'), feed: read(input, 'feed'), article: read(input, 'article') }
  const { feedIds = [], articleFeedIds = [] } = scope
  const feeds = new Set([...feedIds, ...articleFeedIds])
  const groups = new Set(scope.groupIds)
  const articles = new Set(scope.articleIds)
  if (scope.cascade && groups.size) {
    for (const id of children(input, 'feed', groups)) feeds.add(id)
  }
  const articleParents = scope.cascade ? feeds : new Set(scope.articleFeedIds)
  if (articleParents.size) {
    for (const id of children(input, 'article', articleParents)) articles.add(id)
  }
  const article = read(input, 'article', articles)
  for (const row of article.values()) feeds.add(String(row.feedLocalId))
  const feed = read(input, 'feed', feeds)
  for (const row of feed.values()) groups.add(String(row.groupLocalId))
  return { group: read(input, 'group', groups), feed, article }
}

/** 级联范围按账户和父键索引展开，避免空选区或混合 OR 条件退化为整库扫描。 */
function children(input: Selection, kind: 'feed' | 'article', parents: Set<string>): string[] {
  const column = kind === 'feed' ? 'group_id' : 'feed_id'
  const rows = input.database.prepare(`SELECT child.id FROM json_each(?) parent
    CROSS JOIN ${projection[kind].table} child WHERE child.account_id=? AND child.${column}=parent.value`)
    .all(JSON.stringify([...parents]), input.accountId)
  return rows.map(row => String(row.id))
}

/** 仅按主键读取选定行，SQL 按 ID 确定操作次序；空集合不同于全量读取。 */
function read(input: Selection, kind: LibraryKind, ids?: Set<string>): Map<string, LibraryFields> {
  const result = new Map<string, LibraryFields>()
  if (ids?.size === 0) return result
  const { table, fields } = projection[kind]
  const rows = ids
    ? input.database.prepare(`SELECT ${fields} FROM ${table} WHERE rowid IN (
        SELECT item.rowid FROM json_each(?) wanted CROSS JOIN ${table} item
        WHERE item.id=wanted.value AND item.account_id=?
      ) ORDER BY id`).iterate(JSON.stringify([...ids]), input.accountId)
    : input.database.prepare(`SELECT ${fields} FROM ${table} WHERE account_id=? ORDER BY id`).iterate(input.accountId)
  for (const { id, ...values } of rows) {
    const booleans = booleanFields[kind]
    const row: LibraryFields = values
    for (const name of booleans) row[name] = values[name] === 1
    result.set(String(id), row)
  }
  return result
}

/** SQLite 的整型标志在跨端协议中使用 JSON boolean。 */
const booleanFields = {
  group: [],
  feed: ['isNotification', 'isFullContent', 'isBrowser'],
  article: ['isUnread', 'isStarred', 'isReadLater']
}

/** 移动父级只会让实体离开选区；一次核实所有候选行，仅真实删除才能写入墓碑。 */
export function deletedIds(input: Selection, kind: LibraryKind, candidates: string[]): string[] {
  if (!candidates.length || !input.scope) return candidates
  return input.database.prepare(`SELECT value FROM json_each(?) candidate WHERE NOT EXISTS (
      SELECT 1 FROM ${projection[kind].table} item WHERE item.id=candidate.value AND item.account_id=?
    ) ORDER BY candidate.key`).all(JSON.stringify(candidates), input.accountId).map(row => String(row.value))
}
