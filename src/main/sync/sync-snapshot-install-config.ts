import type { ArticleFilterRule } from '../../shared/filter-rules'
import type { JsonRule } from '../../shared/json-source'
import type { RssHubSettings } from '../../shared/rsshub'
import type { WebsiteRule } from '../../shared/website'
import type { WebsiteParsePreferenceUserSyncState } from '../sources/website/website-parse-preference-repository'
import type { LegacyEntity } from './sync-legacy-alias-fields'
import { SnapshotConfigIdentities } from './sync-snapshot-config-identities'
import { type InstallDependencies, type InstallScope, SnapshotCorruptedError, SyncRebaseUnsafeError } from './sync-snapshot-install-model'

type Raw = Record<string, unknown>
type Preference = WebsiteParsePreferenceUserSyncState | null

/** 外部仓库只持有最终投影所需的数据；来源游标仅遍历一次，不重复解码和裁决 CONFIG。 */
export function installConfig(deps: InstallDependencies, scope: InstallScope,
  source: (live: (value: Raw) => boolean) => Iterable<LegacyEntity>): void {
  const ids = new SnapshotConfigIdentities(deps, scope)
  const config = new SnapshotConfig(ids)
  for (const entity of source(value => ids.live(value))) {
    ids.validate(entity)
    if (ids.live(entity)) config.add(entity)
  }
  config.replace(deps)
}

/** 原子配置以对象传输，不能将缺失字段解释为清空设置。 */
function object(value: unknown, label: string): Raw {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SnapshotCorruptedError('CONFIG ' + label)
  return value as Raw
}

/** 非空的配置域必须有真实仓库接收；旧工具无需为未启用的空域提供仓库。 */
function unavailable(label: string): never {
  throw new SyncRebaseUnsafeError('REBASE_UNSAFE: ' + label + ' projection is unavailable')
}

/** 按仓库的替换契约收集最终值。订阅侧区分同步身份去重和物理行去重。 */
class SnapshotConfig {
  private readonly filters: ArticleFilterRule[] = []
  private readonly website: WebsiteRule[] = []
  private readonly json: JsonRule[] = []
  private settings?: RssHubSettings
  private readonly preferences = new Map<string, Preference>()
  private readonly preferenceIds = new Set<string>()
  private readonly sources = new Map<string, string | null>()
  private readonly sourceIds = new Set<string>()

  constructor(private readonly ids: SnapshotConfigIdentities) {}

  /** 一个实体只进入所属的一个产品仓库。 */
  add(entity: LegacyEntity): void {
    switch (entity.entityType) {
      case 'filter_rule': this.filters.push(this.filter(entity)); break
      case 'website_rule': this.website.push(this.rule<WebsiteRule>(entity, 'website')); break
      case 'json_rule': this.json.push(this.rule<JsonRule>(entity, 'JSON')); break
      case 'rsshub_settings':
        if (this.settings) throw new SnapshotCorruptedError('CONFIG Snapshot must contain exactly one RSSHub settings entity')
        this.settings = object(entity.fields.settings, 'RSSHub settings has no valid settings field') as unknown as RssHubSettings
        this.ids.bind(entity, 'rsshub-settings')
        break
      case 'website_parse_preference': this.preference(entity); break
      case 'rsshub_subscription_source': this.source(entity); break
    }
  }

  /** 历史过滤器可不绑定订阅，若指定代次则必须同时指定父身份。 */
  private filter(entity: LegacyEntity): ArticleFilterRule {
    const { fields } = entity
    const label = 'CONFIG filter rule ' + entity.entitySyncId
    if (fields.feedSyncId == null && fields.feedGeneration != null) {
      throw new SnapshotCorruptedError(label + ' has feedGeneration without feedSyncId')
    }
    const feedId = fields.feedSyncId == null ? null : this.ids.parent(String(fields.feedSyncId), fields.feedGeneration, label)
    if (typeof fields.keyword !== 'string') throw new SnapshotCorruptedError(label + ' has no keyword')
    if (fields.type !== undefined && fields.type !== 'KEYWORD' && fields.type !== 'REGEX') {
      throw new SnapshotCorruptedError(label + ' has invalid type')
    }
    return { id: this.ids.bind(entity), keyword: fields.keyword, feedId, enabled: fields.enabled !== false,
      feedName: fields.feedName == null ? null : String(fields.feedName), type: fields.type ?? 'KEYWORD' }
  }

  /** 网站与 JSON 规则均以规则自身的 ID 作为原子业务键。 */
  private rule<T extends WebsiteRule | JsonRule>(entity: LegacyEntity, label: string): T {
    const rule = object(entity.fields.rule, label + ' rule has no valid rule field')
    if (typeof rule.id !== 'string' || !rule.id.trim()) throw new SnapshotCorruptedError('CONFIG ' + label + ' rule has no id')
    this.ids.bind(entity, rule.id)
    return rule as unknown as T
  }

  /** 只覆盖用户明确同步的三列，保留设备的自动识别缓存。 */
  private preference(entity: LegacyEntity): void {
    const item = object(entity.fields.preference, 'website parse preference has no valid preference field')
    const id = item.feedSyncId
    if (typeof id !== 'string' || !id) throw new SnapshotCorruptedError('CONFIG website parse preference has no feedSyncId')
    if (this.preferenceIds.has(id)) throw new SnapshotCorruptedError('CONFIG Snapshot contains duplicate website parse preference for ' + id)
    this.preferenceIds.add(id)
    this.ids.bind(entity, id)
    const local = this.ids.parent(id, item.feedGeneration, 'CONFIG website parse preference ' + entity.entitySyncId)
    this.preferences.set(local, item.__syncAbsent === true ? null : {
      dynamicRenderingEnabled: item.dynamicRenderingEnabled === true,
      preferredRuleId: typeof item.preferredRuleId === 'string' ? item.preferredRuleId : null,
      preferredRuleName: typeof item.preferredRuleName === 'string' ? item.preferredRuleName : null
    })
  }

  /** RSSHub 只同步原始订阅地址，不把上一次解析结果带到本机。 */
  private source(entity: LegacyEntity): void {
    const item = object(entity.fields.source, 'RSSHub subscription source has no valid source field')
    const id = typeof item.feedSyncId === 'string' ? item.feedSyncId.trim() : ''
    const url = typeof item.sourceUrl === 'string' ? item.sourceUrl.trim() : ''
    if (!id || (item.__syncAbsent !== true && !url)) {
      throw new SnapshotCorruptedError('CONFIG RSSHub subscription source requires feedSyncId and sourceUrl')
    }
    if (this.sourceIds.has(id)) throw new SnapshotCorruptedError('CONFIG Snapshot contains duplicate RSSHub subscription source for ' + id)
    this.sourceIds.add(id)
    this.ids.bind(entity, id)
    const local = this.ids.parent(id, item.feedGeneration, 'CONFIG RSSHub subscription source ' + entity.entitySyncId)
    this.sources.set(local, item.__syncAbsent === true ? null : url)
  }

  /** 所有依赖验证通过后再替换规则，空集合表示清空当前仓库，不是保留旧规则。 */
  replace(deps: InstallDependencies): void {
    this.requireRuleOwners(deps)
    if (!this.settings) throw new SnapshotCorruptedError('CONFIG Snapshot must contain exactly one RSSHub settings entity')
    if (!deps.rssHubSettings) unavailable('RSSHub CONFIG')
    if (this.preferences.size && !deps.websiteParsePreferences) unavailable('Website parse preference CONFIG')
    deps.articleFilters?.replaceRules(this.filters)
    deps.websiteRules?.replaceSyncRules(this.website)
    deps.jsonRules?.replaceSyncRules(this.json)
    deps.rssHubSettings.replaceSyncSettings(this.settings)
    this.replaceFeedSettings(deps)
  }

  /** 三类规则写入前统一检查非空输入的接收仓库。 */
  private requireRuleOwners(deps: InstallDependencies): void {
    if (this.filters.length && !deps.articleFilters) unavailable('CONFIG')
    if (this.website.length && !deps.websiteRules) unavailable('Website CONFIG')
    if (this.json.length && !deps.jsonRules) unavailable('JSON CONFIG')
  }

  /** 同步域缺少的旧配置按身份清理，已由别名写入的物理行除外。 */
  private replaceFeedSettings(deps: InstallDependencies): void {
    if (deps.websiteParsePreferences) {
      for (const id of this.ids.absentFeeds('website_parse_preference', this.preferenceIds, this.preferences)) {
        this.preferences.set(id, null)
      }
      deps.websiteParsePreferences.applyUserSyncStates(this.preferences)
    }
    for (const id of this.ids.absentFeeds('rsshub_subscription_source', this.sourceIds, this.sources)) this.sources.set(id, null)
    const remove = deps.database.prepare('DELETE FROM rsshub_source_urls WHERE feed_id=?')
    for (const [id, url] of this.sources) {
      if (url == null) remove.run(id)
      else deps.library.replaceRssHubSourceUrlFromSync(id, url)
    }
  }
}
