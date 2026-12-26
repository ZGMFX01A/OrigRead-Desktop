import type { ArticleFilterRepository } from '../filter/article-filter-repository'
import type { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import type { ConfigCapture, DesktopConfigMutations } from './sync-config-mutations'
import type { SyncRuntimeRepository } from './sync-runtime-repository'

interface FeedConfigStores {
  filters: ArticleFilterRepository
  preferences: WebsiteParsePreferenceRepository
}

/** 直接删除和进程重启后的补清共用同一入口。只有缺失业务行且有同代或更高代墓碑时才补清。 */
export class DesktopFeedScopedConfigReconciler {
  constructor(
    private readonly runtime: SyncRuntimeRepository,
    private readonly config: DesktopConfigMutations,
    private readonly stores: FeedConfigStores
  ) {}

  /** 启动回填先于会话，绑定和墓碑与被清理的本地配置使用相同写视图。 */
  reconcile(syncSpaceId: string): void {
    this.config.transaction(capture => {
      const binding = this.runtime.findBindingBySpace(syncSpaceId)
      if (!binding || binding.lifecycleState !== 'ACTIVE' || !this.runtime.findActiveActor(syncSpaceId)) return
      const rows = this.runtime.databaseHandle().prepare(`SELECT m.local_id FROM sync_identity_mapping m
        JOIN sync_entity_tombstone t ON t.sync_space_id=m.sync_space_id AND t.entity_type=m.entity_type
          AND t.entity_sync_id=m.sync_id AND t.generation>=m.generation
        WHERE m.sync_space_id=? AND m.entity_type='feed'
          AND NOT EXISTS(SELECT 1 FROM feeds f WHERE f.id=m.local_id AND f.account_id=?)
        ORDER BY m.local_id`).all(syncSpaceId, binding.localAccountId)
      this.remove(capture, binding.localAccountId, new Set(rows.map(row => String(row.local_id))))
    })
  }

  /** 直接删除也由配置事务持有全部外部文件前像。 */
  cleanup(accountId: number, feedIds: Set<string>): void {
    this.config.transaction(capture => this.remove(capture, accountId, feedIds))
  }

  /** 过滤规则及网站偏好各写一次文档；设备检测缓存随本机记录清除。 */
  private remove(capture: ConfigCapture, accountId: number, feedIds: Set<string>): void {
    if (!feedIds.size) return
    const { filters, preferences } = this.stores
    const keys = this.config.filterKeys(accountId, feedIds, filters)
    if (keys.size) capture(accountId, { type: 'filter_rule', store: filters }, () => filters.deleteByFeeds(keys))
    capture(accountId, { type: 'website_parse_preference', store: preferences, feedIds },
      () => preferences.deleteByFeeds(feedIds))
  }
}
