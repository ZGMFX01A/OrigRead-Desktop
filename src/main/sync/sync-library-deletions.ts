import { EVICTED_PARENT_PREFIX, evictedParent } from './sync-evicted-article-parent'
import type { SyncIdentityMappingRecord as Mapping } from '../../shared/sync-identity'
import type { ChangeIdentity, LibraryMutationPorts, LocalChange, LocalMutationWriter } from './sync-local-mutation'
import type { LibraryKind } from './sync-library-selection'
import { articleCandidateKey } from './sync-canonical-identity'
import { articleParent, capturedArticleParents, type MissingArticle } from './sync-article-parent-evidence'
import { sameRelationOrigin } from './sync-signed-fields'

interface DeletionComponent {
  members: Set<string>
  live: string[]
  hasArticle: boolean
}

type Components = ReadonlyMap<string, DeletionComponent>
type Context = LocalMutationWriter['context']

/** 本机缓存可能已被清除。真正删除订阅时按同代父关系补齐同步子项，禁止把本机清理升级为全局删除。 */
export function publishLibraryDeletes(ports: LibraryMutationPorts, writer: LocalMutationWriter,
  removed: Record<LibraryKind, Mapping[]>): void {
  if (!removed.article.length && !removed.feed.length && !removed.group.length) return
  const components = deletionComponents(ports, writer.context)
  const parents = feedMembers(components, removed.feed)
  const articles: ChangeIdentity[] = [...removed.article]
  if (parents.size) {
    for (const row of remainingChildren(ports, writer, parents)) articles.push(row)
    const scope = { context: writer.context, parents, components }
    for (const child of previousChildren(ports, scope, articles)) articles.push(child)
  }
  writer.publish('ARTICLE_STATE', distinctDeletes(components, articles))
  writer.publish('LIBRARY', distinctDeletes(components, removed.feed))
  writer.publish('LIBRARY', distinctDeletes(components, removed.group))
}

/** 固定本批次的别名图，查找和删除投影共享同一组件；已重建或删除的成员不参与当前父关系选胜。 */
function deletionComponents(ports: LibraryMutationPorts, context: Context): Components {
  const rows = ports.database.prepare(`SELECT e.entity_type,e.alias_sync_id,e.canonical_sync_id,e.generation,
      a.id AS article,m.generation AS mapped,t.generation AS deleted
    FROM sync_entity_alias e
    LEFT JOIN sync_identity_mapping m ON m.sync_space_id=e.sync_space_id AND m.entity_type=e.entity_type AND m.sync_id=e.alias_sync_id
    LEFT JOIN articles a ON e.entity_type='article' AND a.id=m.local_id AND a.account_id=? AND e.generation=m.generation
    LEFT JOIN sync_entity_tombstone t ON t.sync_space_id=e.sync_space_id AND t.entity_type=e.entity_type AND t.entity_sync_id=e.alias_sync_id
    WHERE e.sync_space_id=? AND e.entity_type IN ('article','feed','group')`).iterate(context.localAccountId, context.syncSpaceId)
  const index = new Map<string, DeletionComponent>()
  for (const row of rows) {
    const generation = Number(row.generation)
    const id = String(row.alias_sync_id)
    const prefix = String(row.entity_type) + ':' + generation + ':'
    const key = prefix + row.canonical_sync_id
    const component: DeletionComponent = index.get(key) ?? { members: new Set(), live: [], hasArticle: false }
    component.members.add(id)
    index.set(key, component)
    index.set(prefix + id, component)
    if (row.deleted != null && Number(row.deleted) >= generation) continue
    if (row.mapped != null && Number(row.mapped) > generation) continue
    component.live.push(id)
    if (row.article != null) component.hasArticle = true
  }
  return index
}

/** 同一组件只签一个删除 Dot，由别名投影向所有同代成员传播。 */
function distinctDeletes(components: Components, subjects: ChangeIdentity[]): LocalChange[] {
  const seen = new Set<string>()
  const result: LocalChange[] = []
  for (const mapping of subjects) {
    const { entityType, syncId, generation } = mapping
    const prefix = entityType + ':' + generation + ':'
    if (seen.has(prefix + syncId)) continue
    const members = components.get(prefix + syncId)?.members ?? new Set([syncId])
    for (const member of members) seen.add(prefix + member)
    result.push({ kind: 'GLOBAL_DELETE', mapping, members })
  }
  return result
}

/** 父级只认同一代次的同步 ID；历史别名不能带走重建后的新订阅。 */
function feedMembers(components: Components, feeds: Mapping[]): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>()
  for (const feed of feeds) {
    const members = components.get('feed:' + feed.generation + ':' + feed.syncId)?.members ?? [feed.syncId]
    for (const id of members) {
      const generations = result.get(id) ?? new Set<number>()
      generations.add(feed.generation)
      result.set(id, generations)
    }
  }
  return result
}

/** 如果另一个别名仍有本机订阅，必须先显式删除其现存子行，不能依赖父行外键级联。 */
function remainingChildren(ports: LibraryMutationPorts, writer: LocalMutationWriter, parents: Map<string, Set<number>>): Mapping[] {
  const { syncSpaceId, localAccountId } = writer.context
  const rows = ports.database.prepare(`SELECT a.id,a.url,m.sync_id,m.generation,m.canonical_key
    FROM sync_identity_mapping m JOIN articles a ON a.feed_id=m.local_id AND a.account_id=?
    WHERE m.sync_space_id=? AND m.entity_type='feed' AND m.sync_id IN (SELECT value FROM json_each(?))
    ORDER BY a.id`).all(localAccountId, syncSpaceId, JSON.stringify([...parents.keys()]))
    .filter(row => parents.get(String(row.sync_id))!.has(Number(row.generation)))
  writer.preload('article', rows.map(row => String(row.id)))
  return rows.map(row => writer.ensure({ type: 'article', id: String(row.id),
    canonical: () => articleCandidateKey(row.canonical_key as string | null, row.url as string | null) }))
}

interface DeletedParents {
  context: Context
  parents: ReadonlyMap<string, Set<number>>
  components: Components
}

interface ParentRow {
  sync_id: string
  generation: number
  feed: string | null
  token: string | null
  parent_generation: string | null
  parent_token: string | null
  retained: number
  evicted: string | null
}

/** 仅失去文章业务行的本代映射需要查证；普通单身份关系用联查结果，不逐篇回放旧操作。 */
function clearedArticles(ports: LibraryMutationPorts, context: Context): Iterable<ParentRow> {
  return ports.database.prepare(`SELECT m.sync_id,m.generation,w.value AS evicted,r.value_json AS feed,r.version_token AS token,
      g.value_json AS parent_generation,g.version_token AS parent_token,
      r.version_token IS NULL AND EXISTS(SELECT 1 FROM sync_field_candidate c
        WHERE c.sync_space_id=m.sync_space_id AND c.entity_type='article' AND c.entity_sync_id=m.sync_id
          AND c.entity_generation=m.generation AND c.field_id='feedSyncId') AS retained
    FROM sync_identity_mapping m
    LEFT JOIN app_settings w ON w.key=? || json_array(m.sync_space_id,m.sync_id,m.generation)
    LEFT JOIN sync_field_version r ON r.sync_space_id=m.sync_space_id AND r.entity_type='article'
      AND r.entity_sync_id=m.sync_id AND r.entity_generation=m.generation AND r.field_id='feedSyncId'
    LEFT JOIN sync_field_version g ON g.sync_space_id=m.sync_space_id AND g.entity_type='article'
      AND g.entity_sync_id=m.sync_id AND g.entity_generation=m.generation AND g.field_id='feedGeneration'
    WHERE m.sync_space_id=? AND m.entity_type='article'
      AND NOT EXISTS(SELECT 1 FROM articles a WHERE a.id=m.local_id AND a.account_id=?)
      AND NOT EXISTS(SELECT 1 FROM sync_entity_tombstone t WHERE t.sync_space_id=m.sync_space_id
        AND t.entity_type='article' AND t.entity_sync_id=m.sync_id AND t.generation>=m.generation)
    ORDER BY w.value IS NULL,m.sync_id`).iterate(EVICTED_PARENT_PREFIX, context.syncSpaceId, context.localAccountId) as unknown as Iterable<ParentRow>
}

/** 同代组件取全部真实候选；单身份的代次字段若来自另一操作，也回查胜出 ID 同源的历史字段。 */
function liveParent(ports: LibraryMutationPorts, item: MissingArticle, row: ParentRow) {
  if (item.members.length === 1 && row.token && row.parent_token && sameRelationOrigin(row.token, row.parent_token)) {
    return articleParent({ valueJson: row.feed!, versionToken: row.token },
      { valueJson: row.parent_generation!, versionToken: row.parent_token })
  }
  if (item.members.length === 1 && !row.token && !row.retained) return
  const { syncSpaceId, syncId, generation } = item.subject
  const winner = ports.history.articleParent({ syncSpaceId, entityType: 'article',
    entitySyncId: syncId, entityGeneration: generation }, item.members)
  return winner && articleParent(winner.id, winner.generation)
}

/** 同步关系优先；驱逐见证只在无真实候选时补齐归属，旧存量再按已观察快照取证。 */
function localParent(ports: LibraryMutationPorts, item: MissingArticle, row: ParentRow) {
  const parent = liveParent(ports, item, row)
  if (parent || row.evicted == null) return parent
  return evictedParent(row.evicted)
}

/** 已删除的物理行与其所有别名都已进入发布批次，回查历史时不再逐个查找。 */
function coveredArticles(components: Components, current: readonly ChangeIdentity[]): Set<string> {
  const seen = new Set<string>()
  for (const row of current) {
    const key = row.generation + ':' + row.syncId
    if (seen.has(key)) continue
    const members = components.get('article:' + key)?.members ?? [row.syncId]
    for (const id of members) seen.add(row.generation + ':' + id)
  }
  return seen
}

/** 当前批次已实际删除的文章不回读快照，仍有存活行的别名组件也不能按历史归属删除。 */
function* previousChildren(ports: LibraryMutationPorts, scope: DeletedParents,
  current: readonly ChangeIdentity[]): Generator<ChangeIdentity> {
  const { context, components, parents } = scope
  const seen = coveredArticles(components, current)
  const missing: MissingArticle[] = []
  for (const row of clearedArticles(ports, context)) {
    const key = row.generation + ':' + row.sync_id
    if (seen.has(key)) continue
    const component = components.get('article:' + key)
    if (component?.hasArticle) continue
    const members = component?.live ?? [row.sync_id]
    for (const member of members) seen.add(row.generation + ':' + member)
    const subject: ChangeIdentity = { syncSpaceId: context.syncSpaceId, entityType: 'article',
      syncId: row.sync_id, generation: row.generation }
    const item = { subject, members }
    const parent = localParent(ports, item, row)
    if (!parent) missing.push(item)
    else if (parents.get(parent.feedId)?.has(parent.generation)) yield subject
  }
  for (const { subject, parent } of capturedArticleParents(ports, context.syncSpaceId, missing)) {
    if (parents.get(parent.feedId)?.has(parent.generation)) yield subject
  }
}
