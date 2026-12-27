import type { SyncEntityType } from '../../shared/sync-identity'
import { type InstallDependencies, type SnapshotDeleteScope, type SnapshotTombstone, SyncLocalRecoverySnapshotRequiredError } from './sync-snapshot-install-model'

/** 先恢复代次与删除证据，再按各业务库所有权清理投影。 */
export class SnapshotDeletions {
  constructor(private readonly deps: InstallDependencies) {}

  /** 同包新代和旧墓碑必须共存。只有快照不能证明当前新代时才要求本机恢复。 */
  restore(scope: SnapshotDeleteScope, tombstone: SnapshotTombstone): void {
    const { syncSpaceId, snapshotBundleId, now } = scope
    const { entityType, entitySyncId, generation = 1 } = tombstone
    const history = this.deps.aiHistory?.owns(entityType) ? this.deps.aiHistory : undefined
    if (history) {
      const mapping = this.deps.identities.findBySyncId(syncSpaceId, entityType, entitySyncId)
      if (mapping && mapping.generation > generation && !scope.hasEntity(entityType, entitySyncId, mapping.generation)) {
        throw new SyncLocalRecoverySnapshotRequiredError(
          `LOCAL_RECOVERY_REQUIRED: Snapshot tombstone ${entityType}/${entitySyncId} generation ${generation} is behind local AI_HISTORY generation`
        )
      }
    }
    this.deps.state.recordTombstone({
      syncSpaceId, entityType, entitySyncId, generation,
      versionToken: tombstone.versionToken ?? `TOMBSTONE|${snapshotBundleId}|${entitySyncId}`,
      deletedAt: tombstone.deletedAt ?? now
    })
    this.deps.aliases.reconcileDeleteWins(syncSpaceId, { entityType, syncId: entitySyncId, generation }, now)
    if (history) {
      history.materializeTombstone({ syncSpaceId, entityType, entitySyncId, generation })
      return
    }
    this.removeLibraryEntity(scope, { entityType, entitySyncId, generation })
  }

  /** 阅读库及订阅侧配置以本机映射为准，只有未被重建取代的删除才可清理业务行。 */
  private removeLibraryEntity(scope: SnapshotDeleteScope, entity: {
    entityType: SyncEntityType; entitySyncId: string; generation: number
  }): void {
    const { syncSpaceId, localAccountId, now } = scope
    const { entityType, entitySyncId, generation } = entity
    const mapping = this.deps.identities.findBySyncId(syncSpaceId, entityType, entitySyncId)
    if (!mapping || generation < mapping.generation) return
    if (entityType === 'article') {
      this.deps.blobs.removeOwnerReferences(syncSpaceId, {
        replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article', ownerEntitySyncId: entitySyncId,
        ownerEntityGeneration: generation
      })
      this.deps.database.prepare('DELETE FROM articles WHERE id=? AND account_id=?').run(mapping.localId, localAccountId)
    }
    if (entityType === 'feed') {
      this.deps.database.prepare('DELETE FROM feeds WHERE id=? AND account_id=?').run(mapping.localId, localAccountId)
      this.deps.articleFilters?.deleteByFeed(mapping.localId)
      this.deps.websiteParsePreferences?.delete(mapping.localId)
      this.deps.database.prepare('DELETE FROM rsshub_source_urls WHERE feed_id=?').run(mapping.localId)
    }
    if (entityType === 'group') {
      this.deps.database.prepare('DELETE FROM groups WHERE id=? AND account_id=?').run(mapping.localId, localAccountId)
    }
    if (entityType === 'website_parse_preference' || entityType === 'rsshub_subscription_source') {
      this.removeFeedSidecar(syncSpaceId, entityType, mapping.localId)
    }
    if (generation > mapping.generation) {
      this.deps.database.prepare(
        'UPDATE sync_identity_mapping SET generation=?,updated_at=? WHERE sync_space_id=? AND entity_type=? AND local_id=?'
      ).run(generation, now, syncSpaceId, entityType, mapping.localId)
    }
  }

  /** 订阅侧配置的映射保存的是父 Feed 同步 ID，删除前需还原本地 Feed ID。 */
  private removeFeedSidecar(space: string, type: 'website_parse_preference' | 'rsshub_subscription_source', feedId: string): void {
    const mapping = this.deps.identities.findBySyncId(space, 'feed', feedId)
    if (!mapping) return
    if (type === 'website_parse_preference') this.deps.websiteParsePreferences?.applyUserSyncState(mapping.localId, null)
    else this.deps.database.prepare('DELETE FROM rsshub_source_urls WHERE feed_id=?').run(mapping.localId)
  }
}
