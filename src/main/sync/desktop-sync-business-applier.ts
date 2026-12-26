import { REVERSIBLE_FIELDS } from './sync-business-components'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { LibraryRepository } from '../database/library-repository'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { SyncFieldVersionRecord, SyncStateRepository } from './sync-state-repository'
import { SyncApplyDeferredError, type SyncApplyHandler } from './sync-apply-coordinator'
import { DesktopSyncAliasResolver, DesktopSyncLocalEvictionService, type SyncAliasEdgePayloadV1 } from './sync-alias-protocol'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { SyncIdentityRepository } from './sync-identity-repository'
import { BusinessIdentity } from './sync-business-identity'
import { BusinessBlobs, type AiProjection } from './sync-business-blobs'
import { BusinessHistory } from './sync-business-history'
import { BusinessRegisters, type Restoration } from './sync-business-registers'
import { payloadObject } from './sync-business-payload'
import { ArticleProjection } from './sync-article-projection'
import { SubscriptionProjection } from './sync-subscription-projection'
import { ConfigProjection, ConfigRegisters, type ConfigStores } from './sync-config-projection'
import { FeedConfigProjection, type FeedConfigStores } from './sync-feed-config-projection'
import { FilterProjection, type FilterStore } from './sync-filter-projection'

interface ProjectionStores extends ConfigStores, Partial<FeedConfigStores> {
  readonly files?: DesktopSyncLocalBlobStore
  readonly ai?: AiProjection
  readonly filters?: FilterStore
}

type Apply = (operation: SyncOperationRecord) => void

/** 当前已实现的业务操作和 payload 版本，不代表传输协议版本。 */
const PROJECTION_SCHEMA = 1

/** 组合主进程和快照 Worker 共用的正式投影。事务、授权与 Inbox 生命周期仍由外层调用方掌握。 */
export class DesktopSyncBusinessApplier implements SyncApplyHandler {
  readonly blobs: BusinessBlobs
  private readonly identity: BusinessIdentity
  private readonly fields: BusinessRegisters
  private readonly articles: ArticleProjection
  private readonly subscriptions: SubscriptionProjection
  private readonly config: ConfigProjection
  private readonly scoped: FeedConfigProjection
  private readonly filters: FilterProjection
  private readonly routes: ReadonlyMap<string, Apply>
  private readonly aliases: DesktopSyncAliasResolver

  /** 仅在装配入口构造数据适配器；所有领域共享同一个数据库、代次解析和字段寄存器。 */
  constructor(database: DatabaseSync, state: SyncStateRepository, private readonly stores: ProjectionStores = {}) {
    this.aliases = new DesktopSyncAliasResolver(database, state, id => {
      stores.filters?.deleteByFeed(id)
      stores.preferences?.delete(id)
    })
    const identity = new BusinessIdentity(database, new SyncIdentityRepository(database), this.aliases)
    const history = new BusinessHistory(database, state)
    const fields = new BusinessRegisters(database, state, history)
    const config = new ConfigRegisters(identity, state, fields)
    this.identity = identity
    this.fields = fields
    this.blobs = new BusinessBlobs(database, identity, {
      history, files: stores.files, ai: stores.ai, blobs: new DesktopSyncBlobStateService(database),
      eviction: new DesktopSyncLocalEvictionService(database)
    })
    this.articles = new ArticleProjection(database, identity, { registers: fields, blobs: this.blobs })
    this.subscriptions = new SubscriptionProjection(database, identity, fields)
    this.filters = new FilterProjection(identity, config, { fields, filters: stores.filters })
    this.config = new ConfigProjection(config, stores)
    this.scoped = new FeedConfigProjection(config, {
      database, state, identity, preferences: stores.preferences, library: stores.library ?? new LibraryRepository(database)
    })
    this.routes = new Map<string, Apply>([
      ['alias_edge', op => this.alias(op)],
      ['filter_rule', op => this.filters.apply(op)],
      ['website_rule', op => this.config.rule(op, 'website_rule', stores.website)],
      ['json_rule', op => this.config.rule(op, 'json_rule', stores.json)],
      ['rsshub_settings', op => this.config.settings(op)],
      ['website_parse_preference', op => this.scoped.apply(op, 'website_parse_preference')],
      ['rsshub_subscription_source', op => this.scoped.apply(op, 'rsshub_subscription_source')],
      ['group', op => this.subscriptions.group(op)],
      ['feed', op => this.subscriptions.feed(op)],
      ['article', op => this.articles.apply(op)]
    ])
  }

  /** 不扩大临时授权的效果范围。 */
  canApplyProvisionally(op: SyncOperationRecord): boolean {
    if (op.operationType !== 'FIELD_SET') return false
    const { field } = payloadObject(JSON.parse(op.payloadJson), op.entityType)
    return typeof field === 'string' && REVERSIBLE_FIELDS.get(op.entityType)?.includes(field) === true
  }

  /** AI_HISTORY 独立解释自身关系；阅读库关系的归属必须与签名身份一致。 */
  apply(op: SyncOperationRecord): void {
    if (op.schemaVersion !== PROJECTION_SCHEMA || op.payloadSchemaVersion !== PROJECTION_SCHEMA) {
      throw new SyncApplyDeferredError('Unsupported operation schema; retained for a compatible client')
    }
    if (this.stores.ai?.owns(op.entityType)) return this.stores.ai.apply(op)
    const route = this.routes.get(op.entityType)
    if (op.operationType === 'RELATION_SET' && op.entityType === 'feed') {
      return this.subscriptions.relation(op)
    }
    if (!route) throw new SyncApplyDeferredError('Entity projection unavailable: ' + op.entityType)
    route(op)
  }

  /** 别名组件的合并与冲突校验只由原有解析器执行。 */
  private alias(op: SyncOperationRecord): void {
    if (op.operationType !== 'UPSERT') throw new SyncApplyDeferredError('alias_edge only supports UPSERT')
    const edge = payloadObject(JSON.parse(op.payloadJson), 'alias_edge') as unknown as SyncAliasEdgePayloadV1
    this.aliases.applyEdge(op.syncSpaceId, edge, { sourceOperationId: op.operationId })
  }

  /** 同一撤销批次只使用事务内固定的实际来源，不按接收顺序逐条复活其他撤销效果。 */
  rollbackFields(fields: readonly SyncFieldVersionRecord[], revoked: ReadonlySet<string>): void {
    this.fields.restore(fields, revoked, restored => this.restore(restored))
  }

  /** 每个领域自行拥有前向投影及其逆向恢复，不能由未知实体直接更新阅读库。 */
  private restore(restored: Restoration): void {
    const target = this.identity.restoration(restored.current)
    const type = restored.current.entityType
    switch (type) {
      case 'article': return this.articles.restore(target, restored)
      case 'feed':
      case 'group': return this.subscriptions.restore(target, restored)
      case 'filter_rule': return this.filters.restore(target, restored)
      case 'website_parse_preference':
      case 'rsshub_subscription_source': return this.scoped.restore(restored, type)
      case 'website_rule':
      case 'json_rule':
      case 'rsshub_settings': return this.config.restore(target, restored)
      default: throw new Error('REBASE_UNSAFE: unsupported rollback projection')
    }
  }
}
