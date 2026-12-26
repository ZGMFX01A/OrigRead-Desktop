import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { SyncIdentityMappingRecord as Mapping } from '../../shared/sync-identity'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import { SYNC_ARTICLE_FULL_CONTENT_FIELD as CONTENT } from './sync-blob-payload'
import type { BusinessBlobs } from './sync-business-blobs'
import type { BusinessIdentity, Target } from './sync-business-identity'
import { mutationFields, parentGeneration, payloadObject, type Changes } from './sync-business-payload'
import type { BusinessRegisters, Restoration } from './sync-business-registers'
import { articleCandidateKey } from './sync-canonical-identity'

/** 只有本地已定义的列名可以进入 SQL；正文引用和父代次不属于普通业务列。 */
const ARTICLE_COLUMNS = new Map([
  ['title', 'title'], ['url', 'url'], ['author', 'author'], ['publishedAt', 'published_at'],
  ['description', 'description'], ['contentHtml', 'content_html'], ['imageUrl', 'image_url'],
  ['isUnread', 'is_unread'], ['isStarred', 'is_starred'], ['isReadLater', 'is_read_later']
])

/** 只取本次需要的列，收藏操作不读取正文；published_at 历史上允许为空。 */
function readColumns(fields: Changes): string {
  const columns = ['id', 'account_id', 'created_at']
  if ('feedSyncId' in fields) columns.push('feed_id')
  for (const [field, column] of ARTICLE_COLUMNS) if (field in fields) columns.push(column)
  return columns.join(',')
}

/** 旧协议的可空文本与必填文本使用不同的 SQLite 表示。 */
function articleValue(field: string, value: unknown, restoring: boolean): SQLInputValue {
  if (field.startsWith('is')) return Number(restoring ? Boolean(value) : value === true)
  if (['author', 'imageUrl'].includes(field)) return typeof value === 'string' ? value : null
  if (field === 'publishedAt') return publishedAt(value, restoring)
  if (field === 'title' && typeof value !== 'string') {
    if (restoring) throw new Error('REBASE_UNSAFE: invalid Article title')
    throw new SyncApplyDeferredError('Invalid Article title')
  }
  return typeof value === 'string' ? value : ''
}

/** 拒绝无效的发布时间，不能把损坏的远端值悄悄替换为本机时间。 */
function publishedAt(value: unknown, restoring: boolean): number {
  if (Number.isSafeInteger(Number(value))) return Number(value)
  if (restoring) throw new Error('REBASE_UNSAFE: invalid Article publishedAt')
  throw new SyncApplyDeferredError('Invalid Article publishedAt')
}

/** 解析元数据与正文引用，任何未知字段都不能只写版本而跳过对应业务投影。 */
function articleFields(op: SyncOperationRecord, payload: Changes): Changes {
  if (op.operationType === 'RELATION_SET') throw new SyncApplyDeferredError('Article relation cannot sign a Feed field')
  const raw = mutationFields(op.operationType, payload, op)
  const { field, value, feedGeneration, ...fields } = raw
  for (const key of Object.keys(fields)) {
    if (key !== 'feedSyncId' && key !== CONTENT && !ARTICLE_COLUMNS.has(key)) {
      throw new SyncApplyDeferredError('Article field projection unavailable: ' + key)
    }
  }
  const generation = parentGeneration(feedGeneration, 'feedGeneration')
  if (generation == null) return fields
  if (!fields.feedSyncId) throw new SyncApplyDeferredError('Article feedGeneration requires feedSyncId')
  return { ...fields, feedGeneration }
}

/** 一次操作合并成一个列补丁；不重写正文缓存、归档和阅读历史等设备本地数据。 */
export class ArticleProjection {
  constructor(private readonly db: DatabaseSync, private readonly identity: BusinessIdentity,
    private readonly deps: { registers: BusinessRegisters; blobs: Pick<BusinessBlobs, 'apply'> }) {}

  /** 先对实际变更字段裁决，再用胜出的 Feed 和链接生成新映射。 */
  apply(op: SyncOperationRecord): void {
    const target = this.identity.library(op, 'article')
    if (!target) return
    const { account, mapping } = target
    const payload = payloadObject(JSON.parse(op.payloadJson), 'Article')
    const changes = articleFields(op, payload)
    const prior = this.existing(op, target, changes)
    const baseline = prior ? () => this.baseline(op.syncSpaceId, prior) : undefined
    const patch = this.deps.registers.merge(op, changes, { baseline })
    const update = this.columns(patch.values, false)
    const parent = this.feed({ space: op.syncSpaceId, account }, patch.values, patch.generation)
    if (parent) update.set('feed_id', parent.localId)
    const localId = mapping?.localId ?? randomUUID()
    if (prior) this.update({ account, localId }, update, false)
    else if (parent) {
      this.insert({ account, localId }, update)
      if (!mapping) {
        const url = update.get('url') as string | undefined
        this.identity.insert(op, localId, articleCandidateKey(parent.canonicalKey, url))
      }
    } else return
    if (CONTENT in changes) this.deps.blobs.apply(op, { account, localId }, { payload, changes, patch })
  }

  /** 账户与映射同时匹配才能更新；缺少行的新建操作必须持有真实父引用。 */
  private existing(op: SyncOperationRecord, target: { account: number; mapping: Mapping | null }, changes: Changes) {
    const { account, mapping } = target
    const prior = mapping ? this.db.prepare('SELECT ' + readColumns(changes) + ' FROM articles WHERE id=?').get(mapping.localId) : null
    if (prior && prior.account_id !== account) throw new Error('Article belongs to another account')
    if (prior) return prior
    if (op.operationType !== 'UPSERT') throw new SyncApplyDeferredError('Missing article row for update')
    if (!('feedSyncId' in changes)) throw new SyncApplyDeferredError('New Article UPSERT requires feedSyncId')
    return null
  }

  /** 回滚关系时只接受原 ID 配对的父代次；元数据变更永不重新派生已有身份。 */
  restore(target: Target, restored: Restoration): void {
    const { current: { fieldId, syncSpaceId }, value, generation } = restored
    if (fieldId === 'feedGeneration') return
    const values = { [fieldId]: value }
    if (fieldId !== 'feedSyncId' && !ARTICLE_COLUMNS.has(fieldId)) {
      throw new Error('REBASE_UNSAFE: unsupported Article rollback field ' + fieldId)
    }
    const update = this.columns(values, true)
    const feed = this.feed({ space: syncSpaceId, account: target.account, restoring: true }, values, generation)
    if (feed) update.set('feed_id', feed.localId)
    this.update(target, update, true)
  }

  /** 存量行按需捕获一份，父代次取自旧 Feed，不得采用新操作声明的代次。 */
  private baseline(space: string, row: Changes): Changes {
    const parent = row.feed_id == null ? null : this.identity.identities.findByLocalId(space, 'feed', String(row.feed_id))
    return {
      feedSyncId: parent?.syncId, feedGeneration: parent?.generation,
      title: row.title, url: row.url ?? '', author: row.author, imageUrl: row.image_url,
      publishedAt: row.published_at ?? row.created_at, description: row.description, contentHtml: row.content_html ?? '',
      isUnread: row.is_unread === 1, isStarred: row.is_starred === 1, isReadLater: row.is_read_later === 1
    }
  }

  /** 无父字段表示不移动既有文章，过期父身份不可挂到其它默认订阅。 */
  private feed(scope: { space: string; account: number; restoring?: boolean }, values: Changes,
    generation: Restoration['generation']) {
    if (!('feedSyncId' in values)) return null
    if (typeof values.feedSyncId !== 'string' || !values.feedSyncId) {
      if (scope.restoring) throw new Error('REBASE_UNSAFE: invalid Article feedSyncId')
      throw new SyncApplyDeferredError('Invalid Article feedSyncId')
    }
    return this.identity.parent(scope, 'feed', { id: values.feedSyncId, generation: generation('feed') })
  }

  /** 仅白名单中的业务字段参与列绑定。 */
  private columns(values: Changes, restoring: boolean): Map<string, SQLInputValue> {
    const result = new Map<string, SQLInputValue>()
    for (const [field, column] of ARTICLE_COLUMNS) {
      if (field in values) result.set(column, articleValue(field, values[field], restoring))
    }
    return result
  }

  /** 保留旧版精简 UPSERT 对缺省元数据和初始阅读状态的定义。 */
  private insert(target: Target, values: Map<string, SQLInputValue>): void {
    const now = Date.now()
    const row: Record<string, SQLInputValue> = {
      title: 'Article', url: '', author: null, published_at: now, description: '', content_html: '',
      image_url: null, is_unread: 1, is_starred: 0, is_read_later: 0, ...Object.fromEntries(values)
    }
    this.db.prepare(`INSERT INTO articles(id,account_id,feed_id,title,url,author,published_at,description,
      content_html,image_url,is_unread,is_starred,is_read_later,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(target.localId, target.account, row.feed_id!, row.title!, row.url!,
      row.author!, row.published_at!, row.description!, row.content_html!, row.image_url!, row.is_unread!,
      row.is_starred!, row.is_read_later!, now, now)
  }

  /** 一次写入所有变更，缺行不得被识别为撤销成功。 */
  private update(target: Target, columns: Map<string, SQLInputValue>, restoring: boolean): void {
    if (!columns.size) return
    const set = [...columns.keys()].map(column => column + '=?').join(',')
    const result = this.db.prepare('UPDATE articles SET ' + set + ',updated_at=? WHERE id=? AND account_id=?')
      .run(...columns.values(), Date.now(), target.localId, target.account)
    if (result.changes) return
    if (restoring) throw new Error('REBASE_UNSAFE: missing Article row')
    throw new SyncApplyDeferredError('Missing article row')
  }
}
