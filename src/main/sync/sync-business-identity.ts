import type { DatabaseSync } from 'node:sqlite'
import { isSyncEntityType, type SyncIdentityMappingRecord as Mapping } from '../../shared/sync-identity'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { DesktopSyncAliasResolver } from './sync-alias-protocol'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import type { Subject } from './sync-business-history'
import type { SyncIdentityRepository } from './sync-identity-repository'

export interface Target { readonly account: number; readonly localId: string }
export interface Parent { readonly id: string; readonly generation: number | null }
type Identities = Pick<SyncIdentityRepository, 'findByLocalId' | 'findBySyncId' | 'insertMapping' | 'updateMappings'>
type Aliases = Pick<DesktopSyncAliasResolver, 'resolveMapping' | 'applyGlobalDelete' | 'componentMembers'>

/** 跨设备主键只能从当前空间的映射取得。代次未到要延迟，已过期或被删除的父引用则不再应用。 */
export class BusinessIdentity {
  constructor(private readonly database: DatabaseSync, readonly identities: Identities, readonly aliases: Aliases) {}

  /** 账户不随远端载荷传入；本地绑定决定所有阅读库写入的范围。 */
  account(space: string, restoring = false): number {
    const row = this.database.prepare('SELECT local_account_id FROM sync_local_space_binding WHERE sync_space_id=?').get(space)
    if (row) return Number(row.local_account_id)
    if (restoring) throw new Error('REBASE_UNSAFE: rollback binding is unavailable')
    throw new SyncApplyDeferredError('Missing local Space binding')
  }

  /** 没有直接行的阅读库别名只能恢复组件内同代实体，已复活的旧身份不得越代写入。 */
  restoration(entity: Subject): Target {
    const { syncSpaceId, entityType, entitySyncId, entityGeneration } = entity
    if (!isSyncEntityType(entityType)) throw new Error('REBASE_UNSAFE: unsupported rollback projection')
    const direct = this.identities.findBySyncId(syncSpaceId, entityType, entitySyncId)
    const shared = ['article', 'feed', 'group'].includes(entityType)
    const mapping = !direct && shared ? this.aliases.resolveMapping({
      syncSpaceId, entityType, syncId: entitySyncId, generation: entityGeneration
    }) : direct
    if (mapping?.generation !== entityGeneration) throw new Error('REBASE_UNSAFE: rollback generation mismatch')
    return { account: this.account(syncSpaceId, true), localId: mapping.localId }
  }

  /** 同一身份的较新代次已经取代旧代，旧墓碑仍然保留。 */
  deleted(entity: Subject): boolean {
    const row = this.database.prepare(`SELECT generation FROM sync_entity_tombstone
      WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=?`)
      .get(entity.syncSpaceId, entity.entityType, entity.entitySyncId)
    return row != null && Number(row.generation) >= entity.entityGeneration
  }

  /** 别名组件统一负责依赖检查、级联清理和墓碑，不能在外层再次删除订阅配置。 */
  library(op: SyncOperationRecord, type: 'group' | 'feed' | 'article') {
    const account = this.account(op.syncSpaceId)
    if (op.operationType === 'GLOBAL_DELETE') {
      this.aliases.applyGlobalDelete(op)
      return null
    }
    if (this.deleted(op)) return null
    const direct = this.identities.findBySyncId(op.syncSpaceId, type, op.entitySyncId)
    if (direct && direct.generation > op.entityGeneration) return null
    if (direct?.generation === op.entityGeneration) return { account, mapping: direct }
    // 新增实体通常没有别名，不应再用相同键重复查询已经确认缺失的直接映射。
    const identity = { syncSpaceId: op.syncSpaceId, entityType: type, syncId: op.entitySyncId, generation: op.entityGeneration }
    const members = this.aliases.componentMembers(identity)
    const sibling = members.size > 1 ? this.aliases.resolveMapping(identity) : null
    if (sibling || !direct) return { account, mapping: sibling }
    if (op.operationType !== 'UPSERT') throw new SyncApplyDeferredError('Waiting for ' + type + ' generation ' + op.entityGeneration)
    // 删除不移除映射。复活沿用原本地键与候选键，不能重新分配主键或借用旧代次的寄存器。
    const mapping = { ...direct, generation: op.entityGeneration, updatedAt: Date.now() }
    this.identities.updateMappings([mapping])
    return { account, mapping }
  }

  /** 仅新身份派生候选键，修改 URL 和撤销均不重写旧映射。 */
  insert(entity: Subject, localId: string, canonicalKey: string | null): Mapping {
    if (!isSyncEntityType(entity.entityType)) throw new SyncApplyDeferredError('Unsupported entity: ' + entity.entityType)
    const now = Date.now()
    const mapping = {
      syncSpaceId: entity.syncSpaceId, entityType: entity.entityType, syncId: entity.entitySyncId,
      localId, canonicalKey, generation: entity.entityGeneration, createdAt: now, updatedAt: now
    }
    this.identities.insertMapping(mapping)
    return mapping
  }

  /** 只有显式代次的父级才能在同代别名中寻找本地行。 */
  parent(scope: { space: string; account?: number; restoring?: boolean }, type: 'feed' | 'group', ref: Parent): Mapping | null {
    const { space } = scope
    const { id, generation } = ref
    const parent = type === 'group'
      ? groupParent({ database: this.database, aliases: this.aliases, identities: this.identities }, space, ref)
      : { mapping: this.feedMapping(space, ref), deleted: false }
    if (parent.deleted) return null
    const { mapping } = parent
    const waiting = 'Waiting for ' + type + ' ' + id
    const expected = generation ?? 0
    const missing = { entityType: type, entitySyncId: id, generation: expected }
    if (!mapping) throw new SyncApplyDeferredError(waiting, missing)
    if (mapping.generation < expected) throw new SyncApplyDeferredError(waiting + ' generation ' + expected, missing)
    if (mapping.generation > expected) return null
    if (this.hasParent(scope, type, mapping)) return mapping
    if (this.deleted({ syncSpaceId: space, entityType: type, entitySyncId: id, entityGeneration: expected })) return null
    throw new SyncApplyDeferredError(waiting, missing)
  }

  /** 缺失显式父代次时不得跨代套用当前别名；同代直连命中时无需再查组件。 */
  private feedMapping(space: string, ref: Parent) {
    const direct = this.identities.findBySyncId(space, 'feed', ref.id)
    if (ref.generation == null || direct?.generation === ref.generation) return direct
    return this.aliases.resolveMapping({ syncSpaceId: space, entityType: 'feed', syncId: ref.id, generation: ref.generation }) ?? direct
  }

  /** 一次读取同时证明父行存在及归属，避免再按账户反查一次。 */
  private hasParent(scope: { account?: number; restoring?: boolean }, type: 'feed' | 'group', mapping: Mapping): boolean {
    const sql = type === 'feed' ? 'SELECT account_id FROM feeds WHERE id=?' : 'SELECT account_id FROM groups WHERE id=?'
    const owner = this.database.prepare(sql).get(mapping.localId)
    if (!owner) return false
    if (scope.account == null || owner.account_id === scope.account) return true
    if (scope.restoring) throw new Error('REBASE_UNSAFE: ' + type + ' rollback target is unavailable')
    throw new SyncApplyDeferredError('Missing winning ' + type)
  }
}

/** 增量与安装共用同代组解析。原身份和实际映射上的覆盖墓碑均优先，缺代次不能借用别名。 */
export function groupParent(deps: { database: DatabaseSync; identities: Pick<Identities, 'findBySyncId'>;
  aliases: Pick<Aliases, 'resolveMapping'> }, space: string, ref: Parent) {
  const { id, generation } = ref
  const direct = deps.identities.findBySyncId(space, 'group', id)
  const exact = generation != null && (!direct || direct.generation < generation)
  const mapping = exact
    ? deps.aliases.resolveMapping({ syncSpaceId: space, entityType: 'group', syncId: id, generation }) ?? direct
    : direct
  const deleted = deps.database.prepare(`SELECT 1 FROM sync_entity_tombstone
    WHERE sync_space_id=? AND entity_type='group' AND entity_sync_id IN (?,?) AND generation>=? LIMIT 1`)
    .get(space, id, mapping?.syncId ?? id, generation ?? 0)
  return { mapping, deleted: !!deleted }
}
