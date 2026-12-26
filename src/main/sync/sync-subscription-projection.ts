import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SourceType } from '../../shared/library'
import type { SyncIdentityMappingRecord as Mapping } from '../../shared/sync-identity'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import type { BusinessIdentity, Target } from './sync-business-identity'
import { mutationFields, parentGeneration, payloadObject, propertyFields, type Changes } from './sync-business-payload'
import type { BusinessRegisters, FieldPatch, Restoration } from './sync-business-registers'
import { expandFeedFields } from './sync-signed-fields'
import { feedCandidateKey } from './sync-canonical-identity'

/** 订阅源历史可能把名称存为 title；名字同时存在时沿用正式键优先。 */
const FEED_FIELDS = ['groupSyncId', 'groupGeneration', 'name', 'title', 'url', 'icon', 'sourceType',
  'isNotification', 'isFullContent', 'isBrowser']

interface Feed {
  groupId: string
  name: string
  url: string
  icon: string | null
  sourceType: SourceType
  isNotification: number
  isFullContent: number
  isBrowser: number
}

/** 限制映射到现有 SQLite source_type 枚举，旧版大小写在边界统一。 */
function sourceType(raw: unknown, restoring: boolean): SourceType {
  const type = typeof raw === 'string' ? raw.trim().toLowerCase() : null
  if (type === 'rss' || type === 'website' || type === 'json') return type
  if (restoring) throw new Error('REBASE_UNSAFE: invalid Feed sourceType')
  throw new SyncApplyDeferredError('Unsupported Feed sourceType')
}

/** 平铺的旧 groupId 仍表示跨设备 ID；显式的父代次必须伴随父身份。 */
function feedFields(input: Changes): Changes {
  const { groupId, title, groupGeneration, groupSyncId: group, field, value, ...values } = expandFeedFields(input, false)
  const generation = parentGeneration(groupGeneration, 'groupGeneration')
  if (generation != null && !group) throw new SyncApplyDeferredError('Feed groupGeneration requires groupSyncId')
  for (const key of Object.keys(values)) {
    if (!FEED_FIELDS.includes(key)) throw new SyncApplyDeferredError('Feed field projection unavailable: ' + key)
  }
  // 枚举只在业务表转小写；日志、候选、快照必须保留作者签名的值。
  if ('sourceType' in values) sourceType(values.sourceType, false)
  return {
    ...values,
    ...(typeof group === 'string' && group ? { groupSyncId: group } : {}),
    ...(generation === null ? {} : { groupGeneration })
  }
}

/** 初始化值仅适用于允许缺省元数据的旧 UPSERT；更新和撤销保留未提供的业务列。 */
function feedValues(values: Changes, groupId: string, previous?: Feed): Feed {
  const name = values.name ?? values.title ?? previous?.name ?? 'Feed'
  const icon = 'icon' in values ? values.icon : previous?.icon
  const flag = (field: 'isNotification' | 'isFullContent' | 'isBrowser') =>
    Number(field in values ? Boolean(values[field]) : previous?.[field] === 1)
  return {
    groupId, name: String(name), url: String(values.url ?? previous?.url ?? 'about:blank'),
    icon: typeof icon === 'string' ? icon : null,
    sourceType: sourceType(values.sourceType ?? previous?.sourceType ?? 'rss', false),
    isNotification: flag('isNotification'), isFullContent: flag('isFullContent'), isBrowser: flag('isBrowser')
  }
}

/** 订阅源、分组和跨端归组关系的业务所有者。删除统一由别名组件执行。 */
export class SubscriptionProjection {
  constructor(private readonly db: DatabaseSync, private readonly identity: BusinessIdentity,
    private readonly registers: BusinessRegisters) {}

  /** 即使默认分组恢复代次，仍保留本地 ID 和默认标记。 */
  group(op: SyncOperationRecord): void {
    const target = this.identity.library(op, 'group')
    if (!target) return
    const { account, mapping } = target
    const changes = propertyFields(op)
    const group = this.existingGroup(op, target, changes)
    const baseline = group ? () => ({ name: group.name }) : undefined
    const patch = this.registers.merge(op, changes, { baseline })
    const name = patch.values.name
    if (typeof name !== 'string') throw new SyncApplyDeferredError('Invalid group name')
    const localId = mapping?.localId ?? randomUUID()
    if (group) {
      this.db.prepare('UPDATE groups SET name=? WHERE id=? AND account_id=?').run(name, localId, account)
      return
    }
    this.db.prepare('INSERT INTO groups(id,account_id,name) VALUES(?,?,?)').run(localId, account, name)
    if (!mapping) this.identity.insert(op, localId, null)
  }

  /** 分组主键不可在账户之间复用；缺失的更新等待完整 UPSERT。 */
  private existingGroup(op: SyncOperationRecord, target: { account: number; mapping: Mapping | null }, changes: Changes) {
    if (Object.keys(changes).length !== 1 || typeof changes.name !== 'string') {
      throw new SyncApplyDeferredError('Group payload requires a string name')
    }
    const { mapping, account } = target
    const group = mapping ? this.db.prepare('SELECT name,account_id FROM groups WHERE id=?').get(mapping.localId) : null
    if (group && group.account_id !== account) throw new Error('Group belongs to another account')
    if (!group && op.operationType !== 'UPSERT') throw new SyncApplyDeferredError('Missing group row')
    return group
  }

  /** Feed 只加载一次本地行；选胜后再决定父引用是否仍有效。 */
  feed(op: SyncOperationRecord): void {
    const target = this.identity.library(op, 'feed')
    if (!target) return
    const { mapping, account } = target
    const localId = mapping?.localId ?? randomUUID()
    const previous = this.existingFeed(op, target)
    const changes = feedFields(propertyFields(op))
    const baseline = previous
      ? () => this.baseline(op.syncSpaceId, previous, changes) : undefined
    const patch = this.registers.merge(op, changes, { baseline, include: FEED_FIELDS })
    const groupId = this.groupId({ space: op.syncSpaceId, account }, patch, previous)
    if (!groupId) return
    const feed = feedValues(patch.values, groupId, previous)
    if (previous) return this.update({ localId, account }, feed)
    this.insert({ localId, account }, feed)
    if (!mapping) this.identity.insert(op, localId, feedCandidateKey(feed.sourceType, feed.url))
  }

  /** 过期父代次保留已有归属，但不得用任意分组创建新订阅。 */
  private groupId(scope: { space: string; account: number }, patch: FieldPatch, previous?: Feed) {
    const id = patch.values.groupSyncId
    if (typeof id !== 'string') return previous?.groupId ?? this.initialGroup(scope.account)
    const parent = this.identity.parent(scope, 'group', { id, generation: patch.generation('group') })
    return parent?.localId ?? previous?.groupId
  }

  /** 关系操作只更新父外键，不触碰名称、图标、源类型或阅读选项。 */
  relation(op: SyncOperationRecord): void {
    const space = op.syncSpaceId
    const account = this.identity.account(space)
    if (this.identity.deleted(op)) return
    const payload = payloadObject(JSON.parse(op.payloadJson), 'Relation')
    const changes = feedFields(mutationFields('RELATION_SET', payload, op))
    const ref = { id: op.entitySyncId, generation: op.entityGeneration }
    const mapping = this.identity.parent({ space, account }, 'feed', ref)
    if (!mapping) return
    const previous = this.read({ localId: mapping.localId, account })
    if (!previous) throw new SyncApplyDeferredError('Relation feed endpoint not found in local database')
    const baseline = () => this.baseline(space, previous, changes)
    const patch = this.registers.merge(op, changes, { baseline })
    const id = patch.values.groupSyncId
    if (typeof id !== 'string') throw new SyncApplyDeferredError('Invalid winning relation group')
    const group = this.identity.parent({ space, account }, 'group', { id, generation: patch.generation('group') })
    if (!group) return
    this.db.prepare('UPDATE feeds SET group_id=?,updated_at=? WHERE id=? AND account_id=?')
      .run(group.localId, Date.now(), mapping.localId, account)
  }

  /** 被拒绝的代次字段只恢复证据，归组动作必须由同源 ID 驱动。 */
  restore(target: Target, restored: Restoration): void {
    const { current, value } = restored
    const field = current.fieldId
    if (current.entityType === 'group') return this.restoreName(target, restored)
    if (!FEED_FIELDS.includes(field) || field === 'title') {
      throw new Error('REBASE_UNSAFE: unsupported rollback projection')
    }
    if (field === 'groupGeneration') return
    const previous = this.read(target)
    if (!previous) throw new Error('REBASE_UNSAFE: missing Feed row')
    const group = field === 'groupSyncId' ? this.restoreGroup(target, restored) : previous.groupId
    if (!group) return
    const changes = { [field]: field === 'sourceType' ? sourceType(value, true) : value }
    this.update(target, feedValues(changes, group, previous))
  }

  /** 分组只允许恢复原名称；缺行时旧值和寄存器必须一起保留。 */
  private restoreName(target: Target, restored: Restoration): void {
    if (restored.current.fieldId !== 'name') throw new Error('REBASE_UNSAFE: unsupported Group rollback field')
    const result = this.db.prepare('UPDATE groups SET name=? WHERE id=? AND account_id=?')
      .run(String(restored.value), target.localId, target.account)
    if (!result.changes) throw new Error('REBASE_UNSAFE: missing Group row')
  }

  /** 撤销不能把本地外键当成同步 ID。 */
  private restoreGroup(target: Target, restored: Restoration): string | undefined {
    const { current, value, generation } = restored
    if (typeof value !== 'string') throw new Error('REBASE_UNSAFE: invalid Feed groupSyncId')
    const scope = { space: current.syncSpaceId, account: target.account, restoring: true }
    return this.identity.parent(scope, 'group', { id: value, generation: generation('group') })?.localId
  }

  /** 只有未提供父引用的新建操作可以采用旧版本的本地分组策略。 */
  private initialGroup(account: number): string {
    const row = this.db.prepare('SELECT id FROM groups WHERE account_id=? LIMIT 1').get(account)
    if (!row) throw new SyncApplyDeferredError('No local group available for feed')
    return String(row.id)
  }

  /** 仅关系操作需要反查原分组的同步身份。 */
  private baseline(space: string, previous: Feed, changes: Changes): Changes {
    const group = 'groupSyncId' in changes ? this.identity.identities.findByLocalId(space, 'group', previous.groupId) : null
    return {
      ...previous, groupSyncId: group?.syncId, groupGeneration: group?.generation,
      isNotification: previous.isNotification === 1, isFullContent: previous.isFullContent === 1, isBrowser: previous.isBrowser === 1
    }
  }

  /** 存在同代身份不表示业务行已到达，只有 UPSERT 可以重建。 */
  private existingFeed(op: SyncOperationRecord, target: { account: number; mapping: Mapping | null }): Feed | undefined {
    const previous = target.mapping ? this.read({ account: target.account, localId: target.mapping.localId }) : undefined
    if (!previous && op.operationType !== 'UPSERT') throw new SyncApplyDeferredError('Missing feed row for update')
    return previous
  }

  /** 只投影可同步的 Feed 列，本机抓取策略和来源页面不参与覆盖。 */
  private read(target: Target): Feed | undefined {
    return this.db.prepare(`SELECT name,url,icon,source_type AS sourceType,group_id AS groupId,
      is_notification AS isNotification,is_full_content AS isFullContent,is_browser AS isBrowser
      FROM feeds WHERE id=? AND account_id=?`).get(target.localId, target.account) as unknown as Feed | undefined
  }

  /** 插入与身份映射属于同一调用方事务。 */
  private insert(target: Target, feed: Feed): void {
    const now = Date.now()
    this.db.prepare(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,icon,is_notification,
      is_full_content,is_browser,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(target.localId, target.account, feed.groupId, feed.name, feed.url, feed.sourceType, feed.icon,
        feed.isNotification, feed.isFullContent, feed.isBrowser, now, now)
  }

  /** 更新既有订阅不改动身份的候选键。 */
  private update(target: Target, feed: Feed): void {
    this.db.prepare(`UPDATE feeds SET name=?,group_id=?,url=?,source_type=?,icon=?,is_notification=?,
      is_full_content=?,is_browser=?,updated_at=? WHERE id=? AND account_id=?`)
      .run(feed.name, feed.groupId, feed.url, feed.sourceType, feed.icon, feed.isNotification,
        feed.isFullContent, feed.isBrowser, Date.now(), target.localId, target.account)
  }
}
