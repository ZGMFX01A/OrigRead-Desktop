import { randomUUID } from 'node:crypto'
import type { SyncEntityType, SyncIdentityMappingRecord } from '../../shared/sync-identity'
import { configRuleSyncId } from './sync-canonical-identity'
import type { LegacyEntity } from './sync-legacy-alias-fields'
import { CONFIG_TYPES } from './sync-snapshot-selection'
import { type InstallDependencies, type InstallScope, SnapshotCorruptedError, SnapshotDependencyMissingError,
  SyncLocalRecoverySnapshotRequiredError, SyncRebaseUnsafeError } from './sync-snapshot-install-model'

/** 一次 CONFIG 安装只在业务删除完成后读取当前映射与墓碑，避免为每条规则重复解析依赖。 */
export class SnapshotConfigIdentities {
  private readonly mappings = new Map<string, SyncIdentityMappingRecord>()
  private readonly tombstones = new Map<string, number>()
  private readonly feedIds: ReadonlySet<string>

  constructor(private readonly deps: InstallDependencies, private readonly scope: InstallScope) {
    const { database, identities } = deps
    for (const type of [...CONFIG_TYPES, 'feed']) {
      for (const row of identities.listByType(scope.syncSpaceId, type as SyncEntityType)) {
        this.mappings.set(type + ':' + row.syncId, row)
      }
    }
    const deleted = database.prepare(`SELECT entity_type,entity_sync_id,generation FROM sync_entity_tombstone
      WHERE sync_space_id=? AND entity_type IN (SELECT value FROM json_each(?))`)
      .iterate(scope.syncSpaceId, JSON.stringify([...CONFIG_TYPES]))
    for (const row of deleted) this.tombstones.set(String(row.entity_type) + ':' + String(row.entity_sync_id), Number(row.generation))
    this.feedIds = new Set(database.prepare('SELECT id FROM feeds WHERE account_id=?').all(scope.localAccountId).map(row => String(row.id)))
  }

  /** 只对尚未被同代或新代墓碑删除的配置恢复映射。 */
  live(value: { entityType?: unknown; entitySyncId?: unknown; generation?: unknown }): boolean {
    const generation = this.tombstones.get(String(value.entityType) + ':' + value.entitySyncId)
    return generation == null || generation < Number(value.generation ?? 0)
  }

  /** 旧包的未声明代次等于首代；身份、字段和类型白名单都在进入仓库前核对。 */
  validate(entity: LegacyEntity): void {
    const { entityType, entitySyncId, fields } = entity
    const generation = entity.generation ?? 0
    if (!validName(entityType)) throw new SnapshotCorruptedError('CONFIG Snapshot entity has no entityType')
    if (!validName(entitySyncId)) throw new SnapshotCorruptedError('CONFIG Snapshot entity has no entitySyncId')
    if (!CONFIG_TYPES.has(entityType)) throw new SyncRebaseUnsafeError('REBASE_UNSAFE: unsupported CONFIG Snapshot entity type ' + entityType)
    const label = 'CONFIG Snapshot entity ' + entityType + '/' + entitySyncId
    if (!validGeneration(generation)) throw new SnapshotCorruptedError(label + ' has invalid generation')
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new SnapshotCorruptedError(label + ' has no fields')
  }

  /** 过滤规则分配独立本机主键；其余原子配置必须匹配由本地业务键派生的同步身份。 */
  bind(entity: LegacyEntity, localKey?: string): string {
    const { syncSpaceId, now } = this.scope
    const entityType = entity.entityType as SyncEntityType
    const { entitySyncId: syncId } = entity
    const generation = entity.generation ?? 0
    if (localKey != null && syncId !== configRuleSyncId(entityType, localKey)) {
      throw new SnapshotCorruptedError('CONFIG Snapshot identity mismatch for ' + entityType + '/' + localKey)
    }
    const key = entityType + ':' + syncId
    const existing = this.mappings.get(key)
    if (!existing) {
      const mapping = { syncSpaceId, entityType, localId: localKey ?? randomUUID(), syncId, canonicalKey: null,
        generation, createdAt: now, updatedAt: now }
      this.deps.identities.insertMapping(mapping)
      this.mappings.set(key, mapping)
      return mapping.localId
    }
    if (localKey != null && existing.localId !== localKey) {
      throw new SnapshotCorruptedError('CONFIG Snapshot mapping localId mismatch for ' + entityType)
    }
    if (generation < existing.generation) {
      throw new SyncLocalRecoverySnapshotRequiredError(
        `LOCAL_RECOVERY_REQUIRED: CONFIG ${entityType}/${syncId} generation ${generation} is behind local generation ${existing.generation}`)
    }
    if (generation > existing.generation) {
      const mapping = { ...existing, generation, updatedAt: now }
      this.deps.identities.updateMappings([mapping])
      this.mappings.set(key, mapping)
    }
    return existing.localId
  }

  /** 旧包未声明代次时必须有直接映射；显式代次的别名才能共享父行。 */
  parent(id: string, raw: unknown, label: string): string {
    const generation = raw == null ? null : Number(raw)
    const direct = this.mappings.get('feed:' + id)
    const mapping = generation == null || direct?.generation === generation ? direct :
      this.deps.aliases.resolveMapping({ syncSpaceId: this.scope.syncSpaceId, entityType: 'feed', syncId: id, generation })
    if (!mapping) throw new SnapshotDependencyMissingError(label + ' is waiting for feed ' + id)
    if (generation != null && !validGeneration(generation)) {
      throw new SnapshotCorruptedError(label + ' has invalid feedGeneration')
    }
    if (generation == null && mapping.generation > 0) {
      throw new SnapshotCorruptedError(label + ' omits feedGeneration for revived feed ' + id)
    }
    if (!this.feedIds.has(mapping.localId)) throw new SnapshotDependencyMissingError(label + ' is waiting for materialized feed ' + id)
    return mapping.localId
  }

  /** 清理使用同代次别名的实际父行，不能抹掉同一物理订阅刚写入的配置。 */
  *absentFeeds(type: string, incoming: ReadonlySet<string>, local: ReadonlyMap<string, unknown>): Generator<string> {
    for (const mapping of this.mappings.values()) {
      if (mapping.entityType !== type || incoming.has(mapping.localId)) continue
      const feed = this.cleanupFeed(mapping.localId)
      if (feed && !local.has(feed)) yield feed
    }
  }

  /** 直接命中不会再次查库，孤立的逻辑身份才按别名组件寻找父订阅。 */
  private cleanupFeed(feedSyncId: string): string | null {
    const direct = this.mappings.get('feed:' + feedSyncId)
    if (direct) return direct.localId
    const row = this.deps.database.prepare(`SELECT m.local_id FROM sync_entity_alias a
      JOIN sync_entity_alias b ON b.sync_space_id=a.sync_space_id AND b.entity_type=a.entity_type
        AND b.generation=a.generation AND b.canonical_sync_id=a.canonical_sync_id
      JOIN sync_identity_mapping m ON m.sync_space_id=b.sync_space_id AND m.entity_type=b.entity_type
        AND m.sync_id=b.alias_sync_id AND m.generation=b.generation
      WHERE a.sync_space_id=? AND a.entity_type='feed' AND a.alias_sync_id=? ORDER BY m.generation DESC LIMIT 1`)
      .get(this.scope.syncSpaceId, feedSyncId) as { local_id: string } | undefined
    return row?.local_id ?? null
  }
}

/** 同步实体类型与身份均使用非空文本，旧配置不做隐式字符串转换。 */
function validName(value: unknown): boolean { return typeof value === 'string' && Boolean(value.trim()) }

/** 配置身份与父引用只能使用精确的非负整数代次。 */
function validGeneration(value: number): boolean { return Number.isSafeInteger(value) && value >= 0 }
