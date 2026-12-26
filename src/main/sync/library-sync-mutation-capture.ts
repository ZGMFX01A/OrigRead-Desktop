import type { SourceType } from '../../shared/library'
import type { SyncIdentityMappingRecord } from '../../shared/sync-identity'
import { articleCandidateKey, feedCandidateKey } from './sync-canonical-identity'
import { deletedIds, readLibraryRows, type LibraryFields, type LibraryKind, type LibraryRows,
  type SyncLibrarySelection } from './sync-library-selection'
import { publishLibraryDeletes } from './sync-library-deletions'
import { hasDeletedDefaultGroup, isAccountDefaultGroup } from './sync-default-group-recovery'
import { LocalMutationWriter, withLocalMutation, type LibraryMutationPorts, type LocalChange } from './sync-local-mutation'
import { DesktopArticleMutations } from './sync-article-mutations'
import { DesktopConfigMutations } from './sync-config-mutations'

export interface LibrarySyncMutationCapture {
  readonly library: DesktopLibrarySyncMutationCapture
  readonly articles: DesktopArticleMutations
  readonly config: DesktopConfigMutations
}

/** 主进程和 SQLite 集成测试使用相同的连接、凭据和 Outbox 分配器。 */
export function createLibraryMutations(ports: LibraryMutationPorts): LibrarySyncMutationCapture {
  return {
    library: new DesktopLibrarySyncMutationCapture(ports),
    articles: new DesktopArticleMutations(ports),
    config: new DesktopConfigMutations(ports)
  }
}

interface Capture {
  writer: LocalMutationWriter
  accountId: number
  scope?: SyncLibrarySelection
  before?: LibraryRows
  after: LibraryRows
}

/** 订阅树捕获只负责父子顺序、选区变化和旧空间初始化。 */
export class DesktopLibrarySyncMutationCapture {
  constructor(private readonly ports: LibraryMutationPorts) {}

  /** 业务写入前后在同一个 SQLite 视图内比较，父行身份亦按此次捕获固定。 */
  capture<T>(accountId: number, mutate: () => T, scope?: SyncLibrarySelection): T {
    return withLocalMutation(this.ports, accountId, writer => {
      if (!writer) return mutate()
      const selection = { database: this.ports.database, accountId, scope }
      const before = readLibraryRows(selection)
      const result = mutate()
      this.publish({ accountId, scope, writer, before, after: readLibraryRows(selection) })
      return result
    })
  }

  /** 首次补发和默认组恢复不做伪差分，只读一份现状。完成标记与全部 Outbox 同事务。 */
  bootstrapCurrentLibraryState(accountId: number): boolean {
    const { database, coordinator } = this.ports
    return withLocalMutation(this.ports, accountId, current => {
      if (!current) return false
      const { syncSpaceId } = current.context
      const restore = hasDeletedDefaultGroup(database, { accountId, syncSpaceId })
      if (!restore && !this.needsBootstrap(syncSpaceId, accountId)) return false
      // 旧 Actor 的错误删除阻塞了顺序前缀，恢复必须使用新的 incarnation。
      const writer = restore
        ? new LocalMutationWriter(this.ports, coordinator.rotateActor(accountId, 'default-group-delete-recovery'))
        : current
      this.publish({ accountId, writer, after: readLibraryRows({ database, accountId }) })
      database.prepare(`INSERT INTO sync_space_join_bootstrap(sync_space_id,local_account_id,completed_at)
        VALUES(?,?,?) ON CONFLICT(sync_space_id,local_account_id) DO UPDATE SET completed_at=excluded.completed_at`)
        .run(syncSpaceId, accountId, Date.now())
      return true
    })
  }

  /** 仅修复早期空 UPSERT；有效 Genesis 不能被伪装成较新的本地编辑。 */
  private needsBootstrap(space: string, accountId: number): boolean {
    const { runtime, database } = this.ports
    const marker = database.prepare(`SELECT completed_at FROM sync_space_join_bootstrap
      WHERE sync_space_id=? AND local_account_id=?`).get(space, accountId)
    if (!marker && runtime.snapshots.findLatestGenesisSession(space)?.stage !== 'ACTIVE') return true
    const device = runtime.findDeviceIdentity()
    if (!device) throw new Error('Active Sync Space has no device identity')
    return Boolean(database.prepare(`SELECT 1 FROM sync_operation_log
      WHERE sync_space_id=? AND author_device_id=? AND operation_type='UPSERT'
      AND payload_json='{"fields":{}}' AND created_at>=? LIMIT 1`).get(space, device.deviceId, Number(marker?.completed_at ?? 0)))
  }

  /** 先按组、源、文章建立新关系，再按相反依赖顺序删除；禁止跨通道重排。 */
  private publish(input: Capture): void {
    const { writer, before, after } = input
    for (const type of ['group', 'feed', 'article'] as const) {
      const ids = new Set(after[type].keys())
      if (before) for (const id of before[type].keys()) ids.add(id)
      writer.preload(type, [...ids])
      writer.publish(type === 'article' ? 'ARTICLE_STATE' : 'LIBRARY', this.upserts(input, type))
    }
    if (!before) return
    const removed: Record<LibraryKind, SyncIdentityMappingRecord[]> = { article: [], feed: [], group: [] }
    for (const type of ['article', 'feed', 'group'] as const) {
      const missing = [...before[type].keys()].filter(id => !after[type].has(id))
      const selection = { database: this.ports.database, accountId: input.accountId, scope: input.scope }
      const ids = deletedIds(selection, type, missing)
      removed[type] = ids.map(id => identity(writer, before, { type, id, revive: false }))
    }
    publishLibraryDeletes(this.ports, writer, removed)
  }

  /** 已知实体只发布改变的字段；首次映射、恢复默认组和补发必须提供完整内容。 */
  private upserts(input: Capture, type: LibraryKind): LocalChange[] {
    const { after, writer, before, accountId } = input
    const changes: LocalChange[] = []
    for (const [id, row] of after[type]) {
      const old = before?.[type].get(id)
      const fields = old && writer.known(type, id) ? changedFields(old, row) : { ...row }
      if (!Object.keys(fields).length) continue
      const revive = before ? !old : type === 'group' && isAccountDefaultGroup(this.ports.database, { accountId, groupId: id })
      const mapping = identity(writer, after, { type, id, revive })
      changes.push({ kind: 'UPSERT', mapping, fields: resolveParents(writer, fields) })
    }
    return changes
  }

}

/** 所有库字段都是标量，按原值比较以避免序列化整篇内容。 */
function changedFields(old: LibraryFields, row: LibraryFields): LibraryFields {
  return Object.fromEntries(Object.entries(row).filter(([field, value]) => old[field] !== value))
}

/** 先做本地差分，再将变动的父引用原子替换成同步 ID 和代次。 */
function resolveParents(writer: LocalMutationWriter, fields: LibraryFields): LibraryFields {
  const { groupLocalId, feedLocalId, ...rest } = fields
  if ('groupLocalId' in fields) {
    const group = writer.known('group', String(groupLocalId))
    if (!group) throw new Error('Feed has no local group')
    return { ...rest, groupSyncId: group.syncId, groupGeneration: group.generation }
  }
  if ('feedLocalId' in fields) {
    const feed = writer.known('feed', String(feedLocalId))
    if (!feed) throw new Error('Article has no local feed')
    return { ...rest, feedSyncId: feed.syncId, feedGeneration: feed.generation }
  }
  return rest
}

/** 创建候选键使用对应视图；级联删除后只能从前像恢复旧订阅身份。 */
function identity(writer: LocalMutationWriter, rows: LibraryRows,
  key: { type: LibraryKind; id: string; revive: boolean }): SyncIdentityMappingRecord {
  const { type, id } = key
  return writer.ensure({ ...key, canonical: () => {
    const row = rows[type].get(id)!
    if (type === 'group') return null
    if (type === 'feed') return feedCandidateKey(row.sourceType as SourceType, String(row.url))
    const feedId = String(row.feedLocalId)
    if (!rows.feed.has(feedId)) throw new Error(`Article ${id} has no local feed`)
    const feed = identity(writer, rows, { type: 'feed', id: feedId, revive: false })
    return articleCandidateKey(feed.canonicalKey, String(row.url))
  } })
}
