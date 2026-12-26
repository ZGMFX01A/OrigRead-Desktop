import type { SyncEntityType, SyncIdentityMappingRecord as Mapping } from '../../shared/sync-identity'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { JsonRule } from '../../shared/json-source'
import type { WebsiteRule } from '../../shared/website'
import type { RssHubSettings } from '../../shared/rsshub'
import type { RssHubSettingsRepository } from '../sources/rsshub/rsshub-settings-repository'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import type { BusinessIdentity, Target } from './sync-business-identity'
import { payloadObject, propertyFields, type Changes } from './sync-business-payload'
import type { BusinessRegisters, Restoration } from './sync-business-registers'
import { sha256Hex } from './sync-operation-canonicalizer'
import { configRuleSyncId } from './sync-canonical-identity'
import type { SyncStateRepository } from './sync-state-repository'
import { SyncVersionToken } from './sync-version-token'

interface RuleStore<T> {
  listSyncRules(): T[]
  replaceSyncRules(rules: T[]): number
}

export interface ConfigStores {
  readonly website?: RuleStore<WebsiteRule>
  readonly json?: RuleStore<JsonRule>
  readonly rsshub?: Pick<RssHubSettingsRepository, 'current' | 'replaceSyncSettings'>
}

interface ConfigTarget { readonly mapping: Mapping | null }

/** RSSHub 设置只有一个同步身份，和逐订阅的来源 URL 配置独立。 */
const SETTINGS_ID = 'rsshub-settings'

/** 配置身份、墓碑与原子字段遵循同一代次规则；仓库仍各自负责业务格式和持久化。 */
export class ConfigRegisters {
  constructor(private readonly identity: BusinessIdentity, private readonly state: Pick<SyncStateRepository, 'recordTombstone'>,
    private readonly fields: BusinessRegisters) {}

  /** 迟到删除仍清除已映射的本代配置，旧代操作不能覆盖重建后的新配置。 */
  begin(op: SyncOperationRecord, type: SyncEntityType, remove: (localId: string) => void): ConfigTarget | null {
    const mapping = this.identity.identities.findBySyncId(op.syncSpaceId, type, op.entitySyncId)
    if (mapping && mapping.generation > op.entityGeneration) return null
    const deleted = this.identity.deleted(op)
    if (op.operationType !== 'GLOBAL_DELETE') return deleted ? null : { mapping }
    const local = type === 'filter_rule' && !deleted ? this.bindFilter(op, { mapping }) : mapping
    if (!deleted) {
      const token = SyncVersionToken.operation(op.actorIncarnationId, op.replicationLaneId, op.sequence)
      this.state.recordTombstone({
        syncSpaceId: op.syncSpaceId, entityType: type, entitySyncId: op.entitySyncId,
        generation: op.entityGeneration, versionToken: token, sourceOperationId: op.operationId
      })
    }
    // 同一 Feed 的其他配置必须在本成员墓碑生效之后再参与选胜。
    if (local) remove(local.localId)
    return null
  }

  /** 全局设置无墓碑，只有更高代次的当前映射可以取代旧设置。 */
  settingsTarget(op: SyncOperationRecord): ConfigTarget | null {
    const mapping = this.identity.identities.findBySyncId(op.syncSpaceId, 'rsshub_settings', op.entitySyncId)
    return mapping && mapping.generation > op.entityGeneration ? null : { mapping }
  }

  /** 过滤规则删除也保留本机映射，后续复活沿用同一 ID。 */
  bindFilter(op: SyncOperationRecord, target: ConfigTarget): Mapping {
    const id = target.mapping?.localId ?? sha256Hex(`filter:${op.syncSpaceId}:${op.entitySyncId}`)
    return this.bind(op, target, id)
  }

  /** 校验业务 ID 后才写入新映射；已有映射只能提升代次，不可改绑。 */
  bind(op: SyncOperationRecord, target: ConfigTarget, localId: string): Mapping {
    const mapping = target.mapping
    if (!mapping) return this.identity.insert(op, localId, null)
    if (mapping.localId !== localId) throw new Error('CONFIG mapping localId mismatch for ' + op.entityType)
    if (mapping.generation === op.entityGeneration) return mapping
    const updated = { ...mapping, generation: op.entityGeneration, updatedAt: Date.now() }
    this.identity.identities.updateMappings([updated])
    return updated
  }

  /** 用户配置以整条记录裁决，不将对象属性拆成各自可胜出的字段。 */
  atomic(op: SyncOperationRecord, field: string, baseline?: () => Changes) {
    const changes = propertyFields(op)
    if (!Object.hasOwn(changes, field)) throw new SyncApplyDeferredError('Unsupported ' + op.entityType + ' mutation')
    const patch = this.fields.merge(op, { [field]: changes[field] }, { baseline })
    return { winner: payloadObject(patch.values[field], op.entityType), incoming: changes[field] }
  }
}

/** 网站、JSON 规则和 RSSHub 全局设置的投影。仅替换可同步规则，不覆盖自动发现等本机状态。 */
export class ConfigProjection {
  constructor(private readonly config: ConfigRegisters, private readonly stores: ConfigStores) {}

  /** 规则 ID 来自跨端规则本身，先核对 Sync ID 再替换对应规则。 */
  rule<T extends { id: string }>(op: SyncOperationRecord, type: 'website_rule' | 'json_rule', store?: RuleStore<T>): void {
    if (!store) throw new SyncApplyDeferredError(type + ' repository unavailable')
    const target = this.config.begin(op, type, id => store.replaceSyncRules(store.listSyncRules().filter(rule => rule.id !== id)))
    if (!target) return
    const rules = store.listSyncRules()
    const mapping = target.mapping
    const baseline = mapping?.generation === op.entityGeneration
      ? () => ({ rule: rules.find(item => item.id === mapping.localId) }) : undefined
    const { winner: decoded } = this.config.atomic(op, 'rule', baseline)
    if (typeof decoded.id !== 'string' || !decoded.id.trim()) throw new SyncApplyDeferredError('CONFIG rule payload has no id')
    if (configRuleSyncId(type, decoded.id) !== op.entitySyncId) throw new Error('CONFIG identity mismatch for ' + type)
    this.config.bind(op, target, decoded.id)
    store.replaceSyncRules([...rules.filter(rule => rule.id !== decoded.id), decoded as T])
  }

  /** 全局设置没有整体删除语义，旧设置通过原仓库恢复。 */
  settings(op: SyncOperationRecord): void {
    const store = this.stores.rsshub
    if (!store) throw new SyncApplyDeferredError('RSSHub settings repository unavailable')
    if (op.entitySyncId !== configRuleSyncId('rsshub_settings', SETTINGS_ID)) throw new Error('RSSHub settings Sync identity mismatch')
    if (op.operationType === 'GLOBAL_DELETE') throw new SyncApplyDeferredError('RSSHub settings cannot be globally deleted')
    const target = this.config.settingsTarget(op)
    if (!target) return
    this.config.bind(op, target, SETTINGS_ID)
    const { winner: settings } = this.config.atomic(op, 'settings', () => ({ settings: store.current() }))
    store.replaceSyncSettings(settings as unknown as RssHubSettings)
  }

  /** 回滚必须命中原映射；仓库不可用或恢复错对象会使整个撤销事务失败。 */
  restore(target: Target, restored: Restoration): void {
    const { current: { entityType, fieldId }, value } = restored
    requireRollbackObject(value)
    if (entityType === 'rsshub_settings' && fieldId === 'settings' && this.stores.rsshub) {
      this.stores.rsshub.replaceSyncSettings(value as RssHubSettings)
      return
    }
    if (fieldId !== 'rule' || !('id' in value) || value.id !== target.localId) throw new Error('REBASE_UNSAFE: rule identity mismatch')
    if (entityType === 'website_rule') return restoreRule(this.stores.website, value as WebsiteRule)
    if (entityType === 'json_rule') return restoreRule(this.stores.json, value as JsonRule)
    throw new Error('REBASE_UNSAFE: unsupported CONFIG rollback projection')
  }
}

/** 按原顺序保留其它用户规则，匹配项由合法历史替换。 */
function restoreRule<T extends { id: string }>(store: RuleStore<T> | undefined, value: T): void {
  if (!store) throw new Error('REBASE_UNSAFE: rule repository unavailable')
  store.replaceSyncRules([...store.listSyncRules().filter(rule => rule.id !== value.id), value])
}

/** 历史配置是完整对象，损坏的基线禁止传给业务仓库。 */
function requireRollbackObject(value: unknown): asserts value is object {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('REBASE_UNSAFE: malformed CONFIG payload')
}
