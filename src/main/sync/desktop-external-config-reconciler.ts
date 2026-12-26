import type { JsonRuleRepository } from '../sources/json/json-rule-repository'
import type { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import type { WebsiteRuleRepository } from '../sources/website/website-rule-repository'
import type { DesktopConfigMutations } from './sync-config-mutations'
import type { SyncRuntimeRepository } from './sync-runtime-repository'

interface ConfigStores {
  website: WebsiteRuleRepository
  json: JsonRuleRepository
  preferences: WebsiteParsePreferenceRepository
}

/** 持久收件箱回放后，核实旧外部配置与已同步字段之间的差异。 */
export class DesktopExternalConfigReconciler {
  constructor(
    private readonly runtime: SyncRuntimeRepository,
    private readonly config: DesktopConfigMutations,
    private readonly stores: ConfigStores
  ) {}

  /** 一次取得当前账户全部订阅及映射，避免按订阅重复解析同一份偏好文档。 */
  reconcile(syncSpaceId: string): number {
    return this.runtime.writeTransaction(() => {
      const binding = this.runtime.findBindingBySpace(syncSpaceId)
      if (!binding || binding.lifecycleState !== 'ACTIVE' || !this.runtime.findActiveActor(syncSpaceId)) return 0
      const accountId = binding.localAccountId
      const liveFeeds = this.runtime.databaseHandle().prepare(`SELECT f.id,m.sync_id FROM feeds f
        LEFT JOIN sync_identity_mapping m ON m.sync_space_id=? AND m.entity_type='feed' AND m.local_id=f.id
        WHERE f.account_id=? ORDER BY f.id`).iterate(syncSpaceId, accountId)
      const feedIds = new Set<string>()
      for (const row of liveFeeds) {
        if (!row.sync_id) throw new Error('Active Feed has no Sync mapping during CONFIG reconciliation: ' + row.id)
        feedIds.add(String(row.id))
      }
      const { website, json, preferences } = this.stores
      return this.config.reconcile(accountId, { type: 'website_rule', store: website })
        + this.config.reconcile(accountId, { type: 'json_rule', store: json })
        + this.config.reconcile(accountId, { type: 'website_parse_preference', store: preferences, feedIds })
    })
  }
}
