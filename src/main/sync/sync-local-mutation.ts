import type { BusinessHistory } from './sync-business-history'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncEntityType, SyncIdentityMappingRecord as Mapping } from '../../shared/sync-identity'
import type { SyncPayloadBlobRef } from '../../shared/sync-protocol'
import type { SyncOutboxDraft, SyncOutboxRecord, SyncReplicationLane, SyncWritableActorContext } from '../../shared/sync-runtime'
import type { DesktopSyncBlobStateService } from './sync-blob-state'
import type { DesktopSyncAliasResolver, DesktopSyncLocalEvictionService } from './sync-alias-protocol'
import { configRuleSyncId, newSyncId } from './sync-canonical-identity'
import type { SyncIdentityRepository } from './sync-identity-repository'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { operationId } from './sync-operation-canonicalizer'
import type { DesktopSyncOutboxAllocator } from './sync-outbox-allocator'
import type { DesktopSyncRuntimeCoordinator } from './sync-runtime-coordinator'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import { SyncVersionToken } from './sync-version-token'

export interface MutationPorts {
  readonly database: DatabaseSync
  readonly runtime: SyncRuntimeRepository
  readonly coordinator: DesktopSyncRuntimeCoordinator
  readonly identities: SyncIdentityRepository
  readonly allocator: DesktopSyncOutboxAllocator
  readonly aliases: DesktopSyncAliasResolver
  readonly history: BusinessHistory
  readonly state: SyncStateRepository
}

export interface LibraryMutationPorts extends MutationPorts {
  readonly blobs: DesktopSyncBlobStateService
  readonly localBlobStore: DesktopSyncLocalBlobStore
  readonly localEviction: DesktopSyncLocalEvictionService
}

export type ChangeIdentity = Pick<Mapping, 'syncSpaceId' | 'entityType' | 'syncId' | 'generation'>
export type LocalChange = { mapping: ChangeIdentity } & (
  | { kind: 'UPSERT'; fields: Record<string, unknown> }
  | { kind: 'FIELD_SET'; field: string; value: boolean | string; blobRefs?: SyncPayloadBlobRef[] }
  | { kind: 'GLOBAL_DELETE'; members?: ReadonlySet<string> }
)

interface IdentityKey {
  type: SyncEntityType
  id: string
  canonical?: () => string | null
  deterministic?: boolean
  revive?: boolean
}

/** 未绑定账户直接执行业务。已绑定时先取得写锁并校验 Actor，不在失败后重放业务回调。 */
export function withLocalMutation<T>(ports: MutationPorts, accountId: number, work: (writer: LocalMutationWriter | null) => T): T {
  if (!ports.runtime.findBinding(accountId)) return work(null)
  return ports.runtime.writeTransaction(() => {
    const context = ports.coordinator.currentWritableContext(accountId)
    return work(context ? new LocalMutationWriter(ports, context) : null)
  })
}

/** 只在一次写事务内使用；共享实体身份、同代字段观察和 Outbox 对应的本地投影。 */
export class LocalMutationWriter {
  private readonly mappings = new Map<SyncEntityType, Map<string, Mapping>>()

  constructor(private readonly ports: MutationPorts, readonly context: SyncWritableActorContext) {}

  /** 大批文章一次按本地主键装入映射；空结果也是该事务已确认的未映射集合。 */
  preload(type: SyncEntityType, ids: readonly string[]): void {
    if (!ids.length) return
    this.mappings.set(type, this.ports.identities.findByLocalIds(this.context.syncSpaceId, type, ids))
  }

  /** 只在没有批量读取该实体类型时逐条查库。 */
  known(type: SyncEntityType, id: string): Mapping | null {
    const loaded = this.mappings.get(type)
    if (loaded) return loaded.get(id) ?? null
    return this.ports.identities.findByLocalId(this.context.syncSpaceId, type, id)
  }

  /** 过滤规则兼容旧快照的同步 ID，不改变普通库实体的本地寻址。 */
  filterFeeds(keys: readonly string[]): ReadonlyMap<string, Mapping> {
    return this.ports.identities.filterFeeds(this.context.syncSpaceId, keys)
  }

  /** 仅创建时固定候选键，后续编辑 URL 不改变身份；只有重建的实体才能越过删除代次。 */
  ensure(key: IdentityKey): Mapping {
    const known = this.known(key.type, key.id)
    const existing = known ?? this.insert(key)
    // 对端可能先删除后送达创建，确定性配置即便还没有本机映射也必须检查同一同步 ID 的墓碑。
    const mapping = this.revive(existing, key.revive && Boolean(known || key.deterministic))
    this.mappings.get(key.type)?.set(key.id, mapping)
    return mapping
  }

  /** 原子配置按协议确定身份；规则或来源的不同本地键不能占用同一同步 ID。 */
  private insert(key: IdentityKey): Mapping {
    const { type: entityType, id: localId } = key
    const { syncSpaceId } = this.context
    const syncId = key.deterministic ? configRuleSyncId(entityType, localId) : newSyncId()
    if (key.deterministic && this.ports.identities.findBySyncId(syncSpaceId, entityType, syncId)) {
      throw new Error('CONFIG mapping collision for ' + entityType + '/' + localId)
    }
    const now = Date.now()
    const mapping = { syncSpaceId, entityType, syncId, localId, canonicalKey: key.canonical?.() ?? null,
      generation: 0, createdAt: now, updatedAt: now }
    this.ports.identities.insertMapping(mapping)
    return mapping
  }

  /** 墓碑本身留作历史证据，新实体使用其后一代。 */
  private revive(mapping: Mapping, requested = false): Mapping {
    if (!requested) return mapping
    const row = this.ports.database.prepare(`SELECT generation FROM sync_entity_tombstone
      WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=?`)
      .get(mapping.syncSpaceId, mapping.entityType, mapping.syncId)
    if (!row || Number(row.generation) < mapping.generation) return mapping
    const revived = { ...mapping, generation: Number(row.generation) + 1, updatedAt: Date.now() }
    this.ports.identities.updateMappings([revived])
    return revived
  }

  /** 按调用顺序发布同通道的一组变更，不跨父子依赖或删除边界合并。 */
  publish(lane: SyncReplicationLane, changes: readonly LocalChange[]): void {
    this.ports.allocator.allocateBatch(this.context, lane, {
      entries: changes,
      draft: change => this.draft(change),
      record: (change, row) => this.project(change, row)
    })
  }

  /** 使用当前代次的同名字段作为观察证据，不能继承删除前的版本。 */
  private draft(change: LocalChange): SyncOutboxDraft {
    const { entityType, syncId: entitySyncId, generation: entityGeneration, syncSpaceId } = change.mapping
    const subject = { syncSpaceId, entityType, entitySyncId, entityGeneration }
    const base = { entityType, entitySyncId, entityGeneration, mutationType: change.kind }
    if (change.kind === 'GLOBAL_DELETE') return { ...base, payloadJson: '{}' }
    const fields = change.kind === 'UPSERT' ? Object.keys(change.fields).sort() : [change.field]
    const current = this.ports.state.currentFields(subject, fields)
    const observed: Record<string, string> = {}
    for (const field of fields) {
      const version = current.get(field)
      if (version) observed[field] = version.versionToken
    }
    const payload = change.kind === 'UPSERT' ? { fields: change.fields }
      : { field: change.field, value: change.value, blobRefs: change.blobRefs }
    return { ...base, payloadJson: JSON.stringify(payload), observedEntityVersionJson: JSON.stringify(observed) }
  }

  /** 每条操作只派生一次版本和来源 ID，所有字段复用该 Dot 冻结的因果上下文。 */
  private project(change: LocalChange, row: SyncOutboxRecord): void {
    const { syncSpaceId, entityType, entitySyncId, entityGeneration, actorIncarnationId, replicationLaneId, sequence } = row
    const sourceOperationId = operationId(syncSpaceId, actorIncarnationId, replicationLaneId, sequence)
    if (change.kind === 'GLOBAL_DELETE' && replicationLaneId !== 'CONFIG') {
      this.ports.aliases.applyGlobalDelete({ ...row, operationId: sourceOperationId }, row.createdAt, change.members)
      return
    }
    const versionToken = SyncVersionToken.operation(actorIncarnationId, replicationLaneId, sequence)
    if (change.kind === 'GLOBAL_DELETE') {
      this.ports.state.recordTombstone({
        syncSpaceId, entityType, entitySyncId, generation: entityGeneration, versionToken, deletedAt: row.createdAt,
        sourceOperationId
      })
      return
    }
    const fields = change.kind === 'UPSERT' ? change.fields : { [change.field]: change.value }
    for (const [fieldId, value] of Object.entries(fields)) {
      this.ports.state.upsertFieldVersion({
        syncSpaceId, entityType, entitySyncId, entityGeneration, fieldId, versionToken, sourceOperationId,
        valueJson: JSON.stringify(value), causalContextJson: row.causalContextJson,
        logicalClock: sequence, updatedAt: row.createdAt
      })
    }
  }
}
