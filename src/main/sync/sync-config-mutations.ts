import { normalizeJsonRule, type JsonRule } from '../../shared/json-source'
import { normalizeWebsiteRule, type WebsiteRule } from '../../shared/website'
import { preferenceState, projectFeedAliases } from './sync-feed-config-projection'
import { expectedPreferences } from './sync-preference-comparison'
import type { SyncIdentityMappingRecord } from '../../shared/sync-identity'
import { isDeepStrictEqual } from 'node:util'
import type { ArticleFilterRule } from '../../shared/filter-rules'
import type { ArticleFilterRepository } from '../filter/article-filter-repository'
import type { JsonRuleRepository } from '../sources/json/json-rule-repository'
import type { RssHubSettingsRepository } from '../sources/rsshub/rsshub-settings-repository'
import type { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import type { WebsiteRuleRepository } from '../sources/website/website-rule-repository'
import { withLocalMutation, type LocalChange, type LocalMutationWriter, type MutationPorts } from './sync-local-mutation'

type ExternalSource =
  | { type: 'website_rule'; store: WebsiteRuleRepository }
  | { type: 'json_rule'; store: JsonRuleRepository }
  | { type: 'website_parse_preference'; store: WebsiteParsePreferenceRepository; feedIds: Set<string> }

export type ConfigSource = ExternalSource
  | { type: 'filter_rule'; store: ArticleFilterRepository }
  | { type: 'rsshub_settings'; store: RssHubSettingsRepository }
  | { type: 'rsshub_subscription_source'; feedId: string; read: () => string | null }

type ConfigRows = Map<string, unknown>
type ConfigChange = LocalChange & { mapping: SyncIdentityMappingRecord }
type Preference = { feedSyncId: string; feedGeneration: number } & Record<string, unknown>
type Restore = () => void
export type ConfigCapture = <T>(accountId: number, source: ConfigSource, mutate: () => T) => T

/** 原子配置以单个协议字段替换；过滤规则有独立的逐字段投影。 */
const atomicFields = {
  website_rule: 'rule', json_rule: 'rule', website_parse_preference: 'preference',
  rsshub_settings: 'settings', rsshub_subscription_source: 'source'
} as const

/** 真实编辑和外部配置漂移修复共用身份、差分和删除规则。 */
export class DesktopConfigMutations {
  constructor(private readonly ports: MutationPorts) {}

  /** 单次编辑与多文档清理使用相同的事务和外部文件恢复过程。 */
  capture<T>(accountId: number, source: ConfigSource, mutate: () => T): T {
    return this.transaction(capture => capture(accountId, source, mutate))
  }

  /** 独立文件不受 SQLite 保护；恢复栈跟随最外层提交，而不是在第一个保存点完成时丢弃。 */
  transaction<T>(work: (capture: ConfigCapture) => T): T {
    const restores: Restore[] = []
    // 先读取业务前像；无同步绑定时也要让组合清理的外部文件共同回滚。
    const capture: ConfigCapture = (accountId, source, mutate) => withLocalMutation(this.ports, accountId, writer => {
      const before = writer ? readConfig(writer, source) : null
      if (source.type !== 'rsshub_subscription_source' && source.type !== 'rsshub_settings') {
        const restore = source.store.captureFileRollback()
        if (restore) restores.push(restore)
      }
      const result = mutate()
      if (writer && before) this.publishEdit(writer, source, before)
      return result
    })
    try {
      return this.ports.runtime.writeTransaction(() => work(capture))
    } catch (error) {
      // 全部文件都要尝试恢复；保留引发失败的原始异常与每个恢复失败原因。
      const errors = [error]
      for (const restore of restores.reverse()) {
        try { restore() } catch (rollbackError) {
          // 一份文件恢复失败不应阻止恢复更早写入的文件。
          errors.push(rollbackError)
        }
      }
      if (errors.length > 1) throw new AggregateError(errors, 'CONFIG 写入失败，且外部文档未能恢复')
      throw error
    }
  }

  /** 先冻结这次显式编辑，再投影同代别名。投影写入不再参与差分，不能给其他物理行多签操作。 */
  private publishEdit(writer: LocalMutationWriter, source: ConfigSource, before: ConfigRows): void {
    const after = readConfig(writer, source)
    const changes = publishConfig(writer, source.type, { before, after })
    if (source.type !== 'website_parse_preference' || !changes.length) return
    const updates = new Map<string, ReturnType<typeof preferenceState>>()
    const { syncSpaceId: space, localAccountId } = writer.context
    for (const { mapping: { localId: id } } of changes) {
      const value = (after.get(id) ?? before.get(id)) as Preference
      const generation = value.feedGeneration
      const parent = after.has(id) ? value : { feedSyncId: id, feedGeneration: generation, __syncAbsent: true }
      const projection = projectFeedAliases(this.ports, source.type,
        { space, id, generation, parent, account: () => localAccountId })
      if (!projection) continue
      const state = preferenceState(projection.winner)
      for (const feedId of projection.feedIds) updates.set(feedId, state)
    }
    if (updates.size) source.store.applyUserSyncStates(updates)
  }

  /** 清理历史规则时按绑定空间解析来源；本机 ID 与旧同步 ID 冲突时本机优先。 */
  filterKeys(accountId: number, feedIds: ReadonlySet<string>, filters: ArticleFilterRepository): ReadonlySet<string> {
    const binding = this.ports.runtime.findBinding(accountId)
    if (!binding) return feedIds
    const ids = filters.getAll().flatMap(rule => rule.feedId ? [rule.feedId] : [])
    const feeds = this.ports.identities.filterFeeds(binding.syncSpaceId, ids)
    return new Set(ids.filter(id => feedIds.has(feeds.get(id)?.localId ?? id)))
  }

  /** 仅由已回放收件箱的会话调用；实际存储和同代快照必须在同一写视图下比较。 */
  reconcile(accountId: number, source: ExternalSource): number {
    return withLocalMutation(this.ports, accountId, writer => {
      if (!writer) return 0
      const space = writer.context.syncSpaceId
      const logical = this.expected(space, source.type)
      const after = readConfig(writer, source)
      const before = source.type === 'website_parse_preference'
        ? expectedPreferences(this.ports, space, { logical, after, feeds: source.feedIds })
        : logical
      return publishConfig(writer, source.type, { before, after }).length
    })
  }

  /** 一次联查取得尚未删除的当前代次字段，避免为每个映射分别查询墓碑与版本。 */
  private expected(space: string, type: ExternalSource['type']): ConfigRows {
    const rows = this.ports.database.prepare(`SELECT m.local_id,m.sync_id,v.value_json FROM sync_identity_mapping m
      JOIN sync_field_version v ON v.sync_space_id=m.sync_space_id AND v.entity_type=m.entity_type
        AND v.entity_sync_id=m.sync_id AND v.entity_generation=m.generation AND v.field_id=?
      LEFT JOIN sync_entity_tombstone t ON t.sync_space_id=m.sync_space_id AND t.entity_type=m.entity_type
        AND t.entity_sync_id=m.sync_id AND t.generation>=m.generation
      WHERE m.sync_space_id=? AND m.entity_type=? AND t.entity_sync_id IS NULL ORDER BY m.local_id`)
      .iterate(atomicFields[type], space, type)
    const expected: ConfigRows = new Map()
    for (const row of rows) {
      try {
        const raw = JSON.parse(String(row.value_json)) as unknown
        expected.set(String(row.local_id), normalizedConfig(type, raw))
      } catch {
        // JSON 异常可能含来源凭据，只报告可定位的实体，不拼接损坏原文。
        throw new Error(`Malformed CONFIG field version for ${type}/${row.sync_id}`)
      }
    }
    return expected
  }
}

/** 对端规则可能省略默认字段，按真实仓库投影比较，不能把本机补齐的默认值当新编辑。 */
function normalizedConfig(type: ExternalSource['type'], raw: unknown): unknown {
  if (type === 'website_rule') return normalizeWebsiteRule(raw as WebsiteRule)
  if (type === 'json_rule') return normalizeJsonRule(raw as JsonRule)
  return raw
}

/** 只取可同步配置，不能将内置规则、RSSHub 健康信息或自动识别结果当成本地修改。 */
function readConfig(writer: LocalMutationWriter, source: ConfigSource): ConfigRows {
  switch (source.type) {
    case 'website_rule':
    case 'json_rule':
      return new Map<string, unknown>(source.store.listSyncRules().map(rule => [rule.id, rule] as const))
    case 'filter_rule':
      return new Map(source.store.getAll().map(rule => [rule.id, rule]))
    case 'rsshub_settings':
      return new Map([['rsshub-settings', source.store.current()]])
    case 'website_parse_preference':
      return preferences(writer, source)
    case 'rsshub_subscription_source': {
      const sourceUrl = source.read()?.trim()
      if (!sourceUrl) return new Map()
      const feed = writer.known('feed', source.feedId)
      if (!feed) throw new Error('RSSHub subscription source feed is not mapped: ' + source.feedId)
      return new Map([[feed.syncId, { feedSyncId: feed.syncId, feedGeneration: feed.generation, sourceUrl }]])
    }
  }
}

/** 偏好文档只解析一次，协议主键使用订阅同步 ID 而非本机 ID。 */
function preferences(writer: LocalMutationWriter, source: Extract<ConfigSource, { type: 'website_parse_preference' }>): ConfigRows {
  const rows: ConfigRows = new Map()
  const values = source.store.listUserSyncStates(source.feedIds)
  const ids = [...values.keys()].sort()
  writer.preload('feed', ids)
  for (const id of ids) {
    const feed = writer.known('feed', id)
    if (!feed) throw new Error('Website parse preference feed is not mapped: ' + id)
    const state = values.get(id)!
    rows.set(feed.syncId, {
      feedSyncId: feed.syncId, feedGeneration: feed.generation,
      dynamicRenderingEnabled: state.dynamicRenderingEnabled,
      preferredRuleId: state.preferredRuleId, preferredRuleName: state.preferredRuleName
    })
  }
  return rows
}

/** 差异统计直接来自真正发布的操作，不重复序列化比较两次。 */
function publishConfig(writer: LocalMutationWriter, type: ConfigSource['type'],
  { before, after }: { before: ConfigRows; after: ConfigRows }): ConfigChange[] {
  const changes: ConfigChange[] = []
  const deterministic = type !== 'filter_rule'
  const feeds = type === 'filter_rule' ? writer.filterFeeds([...after.values()].flatMap(value => {
    const { feedId } = value as ArticleFilterRule
    return feedId ? [feedId] : []
  })) : new Map<string, SyncIdentityMappingRecord>()
  for (const [id, value] of after) {
    if (before.has(id) && isDeepStrictEqual(before.get(id), value)) continue
    const fields = type === 'filter_rule' ? filterFields(feeds, value as ArticleFilterRule) : { [atomicFields[type]]: value }
    const mapping = writer.ensure({ type, id, deterministic, revive: deterministic || !before.has(id) })
    changes.push({ kind: 'UPSERT', mapping, fields })
  }
  for (const id of before.keys()) {
    if (after.has(id)) continue
    changes.push({ kind: 'GLOBAL_DELETE', mapping: writer.ensure({ type, id, deterministic }) })
  }
  writer.publish('CONFIG', changes)
  return changes
}

/** 过滤规则的来源引用和代次必须同时出现，不能把缺失的本地引用变成全局规则。 */
function filterFields(feeds: ReadonlyMap<string, SyncIdentityMappingRecord>, rule: ArticleFilterRule) {
  const feed = rule.feedId ? feeds.get(rule.feedId) : null
  if (rule.feedId && !feed) throw new Error('Filter rule ' + rule.id + ' references a feed with no Sync mapping')
  return {
    keyword: rule.keyword, feedSyncId: feed?.syncId ?? null, feedGeneration: feed?.generation ?? null,
    feedName: rule.feedName, type: rule.type, enabled: rule.enabled
  }
}
