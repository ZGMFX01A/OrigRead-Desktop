import type { DatabaseSync } from 'node:sqlite'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { LibraryRepository } from '../database/library-repository'
import type { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import type { BusinessIdentity } from './sync-business-identity'
import { parentGeneration, type Changes } from './sync-business-payload'
import type { Restoration } from './sync-business-registers'
import { configRuleSyncId } from './sync-canonical-identity'
import type { ConfigRegisters } from './sync-config-projection'
import { projectCurrentFeedConfig } from './sync-paged-feed-config'
import type { SyncStateRepository } from './sync-state-repository'

type Type = 'website_parse_preference' | 'rsshub_subscription_source'
interface FeedScope {
  readonly space: string
  readonly id: string
  readonly localId: string
  readonly generation: number | null
  readonly pending?: { op: SyncOperationRecord; incoming: unknown }
}
export interface FeedConfigStores {
  readonly preferences?: Pick<WebsiteParsePreferenceRepository, 'getUserSyncState' | 'applyUserSyncStates' | 'delete'>
  readonly library: Pick<LibraryRepository, 'replaceRssHubSourceUrlFromSync' | 'getRssHubSourceUrl'>
}
interface Dependencies extends FeedConfigStores {
  readonly identity: BusinessIdentity
  readonly state: SyncStateRepository
  readonly database: DatabaseSync
}

/** 持久化字段与原子配置身份一一对应，不能将解析偏好和来源地址混入同一个寄存器。 */
const FIELDS = { website_parse_preference: 'preference', rsshub_subscription_source: 'source' } as const

/** Feed 别名可共享物理配置槽位，逻辑字段、来源及墓碑仍按原始身份分别维护。 */
export class FeedConfigProjection {
  constructor(private readonly config: ConfigRegisters, private readonly deps: Dependencies) {}

  /** 同一代次的父引用解析成功才绑定配置；父对象未到时继续等待。 */
  apply(op: SyncOperationRecord, type: Type): void {
    const { identity, preferences } = this.deps
    if (type === 'website_parse_preference' && !preferences) throw new SyncApplyDeferredError('Website parse preference repository unavailable')
    const space = op.syncSpaceId
    const target = this.config.begin(op, type, id => this.remove(op, type, id))
    if (!target) return
    const mapping = target.mapping
    const baseline = mapping?.generation === op.entityGeneration ? () => this.baseline(space, type, mapping.localId) : undefined
    const { winner: raw, incoming } = this.config.atomic(op, FIELDS[type], baseline)
    const id = this.feedId(type, raw)
    if (op.entitySyncId !== configRuleSyncId(type, id)) throw new Error(type + ' Sync identity mismatch')
    const generation = parentGeneration(raw.feedGeneration, 'feedGeneration')
    const parent = identity.parent({ space }, 'feed', { id, generation })
    if (!parent) return
    this.config.bind(op, target, id)
    this.project(type, raw, { space, id, generation, localId: parent.localId, pending: { op, incoming } })
  }

  /** 删除的是一条逻辑配置；物理槽位仍由当前父代次中未删除的成员共同决定。 */
  private remove(op: SyncOperationRecord, type: Type, id: string): void {
    const { identity, state } = this.deps
    const space = op.syncSpaceId
    const current = state.fields.find({
      syncSpaceId: space, entityType: type, entitySyncId: op.entitySyncId, fieldId: FIELDS[type]
    })
    const value = current ? JSON.parse(current.valueJson) as Changes : null
    const direct = identity.identities.findBySyncId(space, 'feed', id)
    if (!value && !direct) return
    const generation = value ? parentGeneration(value.feedGeneration, 'feedGeneration') ?? 0 : direct!.generation
    const feed = identity.parent({ space }, 'feed', { id, generation })
    if (!feed) return
    const absent = { feedSyncId: id, feedGeneration: generation, __syncAbsent: true }
    this.project(type, absent, { space, id, generation, localId: feed.localId })
  }

  /** 配置寄存器各自保留身份；本次胜者（含缺席）必须覆盖同代组件的全部现存物理行。 */
  private project(type: Type, parent: Changes, ref: FeedScope): void {
    const { database, state, identity } = this.deps
    const projection = projectFeedAliases({ database, state, aliases: identity.aliases }, type,
      { ...ref, parent, account: () => identity.account(ref.space) })
    if (projection) this.publish(type, projection.feedIds, projection.winner)
    else this.publish(type, [ref.localId], parent)
  }

  /** 同步缺省是显式删除，不能用空 URL 代替，也不能从站点自动解析结果推断用户偏好。 */
  private feedId(type: Type, raw: Changes): string {
    const id = typeof raw.feedSyncId === 'string' ? raw.feedSyncId : ''
    if (type === 'website_parse_preference') {
      if (!id) throw new SyncApplyDeferredError('Website parse preference payload has no feedSyncId')
      return id
    }
    if (!id.trim() || (raw.__syncAbsent !== true && (typeof raw.sourceUrl !== 'string' || !raw.sourceUrl.trim()))) {
      throw new SyncApplyDeferredError('RSSHub subscription source requires feedSyncId and sourceUrl')
    }
    return id.trim()
  }

  /** 显式保留同步前的无配置状态，撤销时不制造默认配置。 */
  private baseline(space: string, type: Type, feedId: string): Changes {
    const feed = this.deps.identity.identities.findBySyncId(space, 'feed', feedId)
    if (!feed) return {}
    const parent = { feedSyncId: feed.syncId, feedGeneration: feed.generation }
    if (type === 'website_parse_preference') {
      const state = this.deps.preferences!.getUserSyncState(feed.localId)
      return { preference: { ...parent, ...(state ?? { __syncAbsent: true }) } }
    }
    const sourceUrl = this.deps.library.getRssHubSourceUrl(feed.localId)
    return { source: sourceUrl == null ? { ...parent, __syncAbsent: true } : { ...parent, sourceUrl } }
  }

  /** 回滚读真实历史父代次，不再用当前胜者覆盖恢复值。 */
  restore(restored: Restoration, type: Type): void {
    const { current, value } = restored
    if (current.fieldId !== FIELDS[type] || !value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('REBASE_UNSAFE: malformed feed configuration')
    }
    const raw = value as Changes
    if (typeof raw.feedSyncId !== 'string' || !raw.feedSyncId) throw new Error('REBASE_UNSAFE: missing feedSyncId')
    const generation = parentGeneration(raw.feedGeneration, 'feedGeneration')
    const parent = this.deps.identity.parent({ space: current.syncSpaceId }, 'feed', { id: raw.feedSyncId, generation })
    if (parent) this.publish(type, [parent.localId], raw)
  }

  /** 只走原有免 Outbox 回声的写入口，RSSHub URL 变化同时清除旧实例路由。 */
  private publish(type: Type, feedIds: readonly string[], raw: Changes): void {
    const absent = raw.__syncAbsent === true
    if (type === 'website_parse_preference') {
      if (!this.deps.preferences) throw new Error('REBASE_UNSAFE: website parse preference repository unavailable')
      const state = preferenceState(raw)
      // 一次写入用户三列，不覆盖每条本机来源不同的自动检测缓存。
      this.deps.preferences.applyUserSyncStates(new Map(feedIds.map(feedId => [feedId, state] as const)))
      return
    }
    const url = typeof raw.sourceUrl === 'string' ? raw.sourceUrl.trim() : ''
    if (!absent && !url) throw new SyncApplyDeferredError('Winning RSSHub source has no sourceUrl')
    for (const feedId of feedIds) this.deps.library.replaceRssHubSourceUrlFromSync(feedId, absent ? null : url)
  }
}

/** 只投影用户显式配置的字段，稀疏偏好按仓库缺省定义补齐。 */
export function preferenceState(raw: Changes) {
  if (raw.__syncAbsent === true) return null
  return {
    dynamicRenderingEnabled: raw.dynamicRenderingEnabled === true,
    preferredRuleId: typeof raw.preferredRuleId === 'string' ? raw.preferredRuleId : null,
    preferredRuleName: typeof raw.preferredRuleName === 'string' ? raw.preferredRuleName : null
  }
}

interface ProjectionSource {
  readonly database: DatabaseSync
  readonly state: SyncStateRepository
  readonly aliases: Pick<BusinessIdentity['aliases'], 'componentMembers'>
}

/** 本机写出和入站回放共用同一套候选裁决。没有同代别名时调用方只需维护原行。 */
export function projectFeedAliases(source: ProjectionSource, type: Type,
  ref: Omit<FeedScope, 'localId'> & { parent: Changes; account: () => number }) {
  const { database, state, aliases } = source
  const { space, id, generation, parent, pending } = ref
  if (generation == null) return null
  const members = aliases.componentMembers({ syncSpaceId: space, entityType: 'feed', syncId: id, generation })
  if (members.size === 1) return null
  // 未物化的别名可参与裁决，但不能为其他账户、已删除或新代次的来源创建偏好。
  const rows = database.prepare(`SELECT m.local_id FROM json_each(?) member
    CROSS JOIN sync_identity_mapping m ON m.sync_id=member.value
    JOIN feeds f ON f.id=m.local_id AND f.account_id=?
    WHERE m.sync_space_id=? AND m.entity_type='feed' AND m.generation=?
      AND NOT EXISTS(SELECT 1 FROM sync_entity_tombstone t WHERE t.sync_space_id=m.sync_space_id
        AND t.entity_type='feed' AND t.entity_sync_id=m.sync_id AND t.generation>=m.generation)
    ORDER BY m.local_id`).all(JSON.stringify([...members]), ref.account(), space, generation)
  const winner = projectCurrentFeedConfig({ database, state, space, type, parent, members, pending })
  return { feedIds: rows.map(row => String(row.local_id)), winner }
}
