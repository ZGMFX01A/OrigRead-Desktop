import type { ArticleFilterRule } from '../../shared/filter-rules'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { ArticleFilterRepository } from '../filter/article-filter-repository'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import type { BusinessIdentity, Target } from './sync-business-identity'
import { propertyFields, type Changes } from './sync-business-payload'
import type { BusinessRegisters, Restoration } from './sync-business-registers'
import type { ConfigRegisters } from './sync-config-projection'

export type FilterStore = Pick<ArticleFilterRepository, 'getById' | 'upsert' | 'delete' | 'deleteByFeed'>

/** 可撤销的过滤规则字段；父代次只参与同源关系判断。 */
const FILTER_FIELDS = ['keyword', 'feedSyncId', 'feedGeneration', 'feedName', 'type', 'enabled']

/** 旧规则默认 KEYWORD 且启用，不应把不支持的明确类型也当作 KEYWORD。 */
function filterRule(id: string, feedId: string | null, values: Changes): ArticleFilterRule {
  if (typeof values.keyword !== 'string') throw new SyncApplyDeferredError('Missing filter rule keyword')
  if (values.type !== undefined && values.type !== 'KEYWORD' && values.type !== 'REGEX') {
    throw new SyncApplyDeferredError('Unsupported filter rule type')
  }
  return {
    id, feedId, keyword: values.keyword, feedName: typeof values.feedName === 'string' ? values.feedName : null,
    type: values.type ?? 'KEYWORD', enabled: values.enabled !== false
  }
}

/** 过滤规则按字段裁决，和以整项裁决的网站及 JSON 规则分开处理。 */
export class FilterProjection {
  constructor(private readonly identity: BusinessIdentity, private readonly config: ConfigRegisters,
    private readonly deps: { fields: BusinessRegisters; filters?: FilterStore }) {}

  /** 规则可以从全局转到单订阅；父代次失效时移除本地投影，不得变为全局生效。 */
  apply(op: SyncOperationRecord): void {
    const { filters, fields } = this.deps
    if (!filters) throw new SyncApplyDeferredError('Filter rule repository unavailable')
    const target = this.config.begin(op, 'filter_rule', id => filters.delete(id))
    if (!target) return
    const { localId: id } = this.config.bindFilter(op, target)
    const previous = filters.getById(id)
    const changes = propertyFields(op)
    const unknown = Object.keys(changes).find(field => !FILTER_FIELDS.includes(field))
    if (unknown) throw new SyncApplyDeferredError('FilterRule field projection unavailable: ' + unknown)
    const baseline = previous ? () => this.baseline(op.syncSpaceId, previous) : undefined
    const patch = fields.merge(op, changes, { baseline, include: ['feedSyncId'] })
    const values = { ...previous, ...patch.values }
    const feedId = this.feed(op.syncSpaceId, values, patch.generation)
    if (feedId === undefined) {
      filters.delete(id)
      return
    }
    filters.upsert(filterRule(id, feedId, values))
  }

  /** 存储本地规则的同步父引用，而不是当前设备的外键。 */
  private baseline(space: string, rule: ArticleFilterRule): Changes {
    if (rule.feedId == null) return { ...rule, feedSyncId: null, feedGeneration: null }
    const feed = this.identity.identities.findByLocalId(space, 'feed', rule.feedId)
    return { ...rule, feedSyncId: feed?.syncId, feedGeneration: feed?.generation }
  }

  /** null 是全局规则，undefined 是父已过期，两者不可互换。 */
  private feed(space: string, values: Changes, generation: Restoration['generation']): string | null | undefined {
    if (!('feedSyncId' in values)) return typeof values.feedId === 'string' ? values.feedId : null
    if (values.feedSyncId == null) return null
    if (typeof values.feedSyncId !== 'string') throw new SyncApplyDeferredError('Invalid FilterRule feedSyncId')
    return this.identity.parent({ space }, 'feed', { id: values.feedSyncId, generation: generation('feed') })?.localId
  }

  /** 不从已被订阅清理级联删除的单个字段重建整条规则。 */
  restore(target: Target, restored: Restoration): void {
    const { current, value, generation } = restored
    const filters = this.deps.filters
    if (!filters) throw new Error('REBASE_UNSAFE: FilterRule repository is unavailable')
    const field = current.fieldId
    if (!FILTER_FIELDS.includes(field)) throw new Error('REBASE_UNSAFE: unsupported FilterRule rollback field')
    if (field === 'feedGeneration') return
    const previous = filters.getById(target.localId)
    if (!previous) return
    if (field === 'enabled' && typeof value !== 'boolean') throw new Error('REBASE_UNSAFE: invalid FilterRule enabled')
    const values = { ...previous, [field]: value }
    const feed = this.feed(current.syncSpaceId, values, generation)
    if (feed === undefined) {
      filters.delete(target.localId)
      return
    }
    filters.upsert(filterRule(target.localId, feed, values))
  }
}
