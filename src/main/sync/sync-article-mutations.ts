import type { SourceType } from '../../shared/library'
import type { SyncIdentityMappingRecord as Mapping } from '../../shared/sync-identity'
import type { SyncPayloadBlobRef } from '../../shared/sync-protocol'
import { articleCandidateKey, feedCandidateKey } from './sync-canonical-identity'
import { articleFullContentBlobRef, SYNC_ARTICLE_FULL_CONTENT_FIELD,
  SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND } from './sync-blob-payload'
import { type LibraryMutationPorts, type LocalMutationWriter, withLocalMutation } from './sync-local-mutation'

/** 仅限文章交互状态，数据库列名不接受外部字符串。 */
const columns = { isUnread: 'is_unread', isStarred: 'is_starred', isReadLater: 'is_read_later' } as const

interface ArticleFieldChange {
  articleIds: readonly string[]
  field: keyof typeof columns
  value: boolean
}

interface ArticleSource {
  id: string
  feedId: string
  url: string | null
  sourceType: SourceType
  feedUrl: string
}

/** 用户标记是字段操作；全文发布和本机驱逐各自拥有不同的同步语义。 */
export class DesktopArticleMutations {
  constructor(private readonly ports: LibraryMutationPorts) {}

  /** 只给本账户实际变动的文章分配 Dot，重复 ID 不会产生重复操作。 */
  captureField(accountId: number, input: ArticleFieldChange, mutate: () => void): void {
    if (!input.articleIds.length) return mutate()
    withLocalMutation(this.ports, accountId, writer => {
      if (!writer) return mutate()
      const { field, value } = input
      const rows = this.sources(accountId, input.articleIds, { field, value })
      writer.preload('article', rows.map(row => row.id))
      writer.preload('feed', [...new Set(rows.map(row => row.feedId))])
      mutate()
      writer.publish('ARTICLE_STATE', rows.map(row => ({
        mapping: articleIdentity(writer, row), kind: 'FIELD_SET', field, value
      })))
    })
  }

  /** 先确认业务行仍在目标账户，避免下载期间删除的文章重新获得正文引用。 */
  captureBody(accountId: number, input: { articleId: string; html: string | null }, mutate: () => number): number {
    const { articleId, html } = input
    if (html === null) return this.evict(accountId, articleId, mutate)
    if (!html.trim()) return mutate()
    return withLocalMutation(this.ports, accountId, writer => {
      const changes = mutate()
      if (!changes) return changes
      if (!writer) {
        const mapping = this.boundArticle(accountId, articleId)
        if (mapping) this.clearEviction(mapping)
        return changes
      }
      const row = this.sources(accountId, [articleId])[0]
      if (!row) throw new Error(`Cannot create Sync mapping for missing article ${articleId}`)
      const mapping = articleIdentity(writer, row)
      const reference = articleFullContentBlobRef(html)
      // 先验证并持久化内容，引用、版本、业务行和驱逐解除随后一起提交。
      this.ports.localBlobStore.putUtf8Text(reference, html)
      this.publishReference(writer, mapping, reference)
      this.clearEviction(mapping)
      return changes
    })
  }

  /** 与标记共用主键范围查询，不为身份补建装入正文。 */
  private sources(accountId: number, ids: readonly string[], change?: Pick<ArticleFieldChange, 'field' | 'value'>): ArticleSource[] {
    const predicate = change ? ` AND a.${columns[change.field]}<>?` : ''
    const args = change ? [Number(change.value)] : []
    return this.ports.database.prepare(`SELECT a.id,a.feed_id AS feedId,a.url,
        f.source_type AS sourceType,f.url AS feedUrl
      FROM json_each(?) wanted CROSS JOIN articles a JOIN feeds f ON f.id=a.feed_id AND f.account_id=a.account_id
      WHERE a.id=wanted.value AND a.account_id=?${predicate} ORDER BY a.id`)
      .all(JSON.stringify([...new Set(ids)]), accountId, ...args) as unknown as ArticleSource[]
  }

  /** 已有清单可能仍处于缺失状态；同代同哈希只恢复本地可用性，重建代次必须重新签出。 */
  private publishReference(writer: LocalMutationWriter, mapping: Mapping, reference: SyncPayloadBlobRef): void {
    const { blobs, state } = this.ports
    const { syncSpaceId, syncId, generation } = mapping
    const { hash, totalBytes } = reference.manifest
    blobs.registerManifest(reference.manifest, 'READY')
    blobs.markReadyVerified(hash, totalBytes)
    blobs.replaceOwnerReference(syncSpaceId, {
      replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article', ownerEntitySyncId: syncId,
      ownerEntityGeneration: generation, referenceKind: reference.referenceKind, hash
    })
    const field = SYNC_ARTICLE_FULL_CONTENT_FIELD
    const previous = state.fields.find({ syncSpaceId, entityType: 'article', entitySyncId: syncId, fieldId: field })
    if (previous?.entityGeneration === generation && previous.valueJson === JSON.stringify(hash)) return
    writer.publish('ARTICLE_STATE', [{ mapping, kind: 'FIELD_SET', field, value: hash, blobRefs: [reference] }])
  }

  /** 清理缓存只针对当前绑定的已有身份，不建立身份或分配删除操作。 */
  private boundArticle(accountId: number, articleId: string): Mapping | null {
    const binding = this.ports.runtime.findBinding(accountId)
    return binding ? this.ports.identities.findByLocalId(binding.syncSpaceId, 'article', articleId) : null
  }

  /** 驱逐标识与正文清空必须原子提交，避免清空失败后仍跳过远端回填。 */
  private evict(accountId: number, articleId: string, mutate: () => number): number {
    return this.ports.runtime.writeTransaction(() => {
      const changes = mutate()
      const mapping = changes ? this.boundArticle(accountId, articleId) : null
      if (mapping) this.ports.localEviction.markEvicted(mapping.syncSpaceId, 'article', mapping.syncId,
        mapping.generation, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND)
      return changes
    })
  }

  /** 只解除写入时固定的身份与代次。 */
  private clearEviction(mapping: Mapping): void {
    this.ports.localEviction.clearEvicted(mapping.syncSpaceId, 'article', mapping.syncId,
      mapping.generation, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND)
  }
}

/** 老库可能尚未映射文章及其订阅；首次写入用父源的创建候选键建立稳定身份。 */
function articleIdentity(writer: LocalMutationWriter, row: ArticleSource): Mapping {
  return writer.ensure({ type: 'article', id: row.id, canonical: () => {
    const feed = writer.ensure({ type: 'feed', id: row.feedId, canonical: () => feedCandidateKey(row.sourceType, row.feedUrl) })
    return articleCandidateKey(feed.canonicalKey, row.url)
  } })
}
