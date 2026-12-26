import type { SyncSnapshotRecord } from '../../shared/sync-paged-snapshot'
import type { LegacyEntity } from './sync-legacy-alias-fields'
import { pagedAliasProjection } from './sync-paged-alias-projection'
import { snapshotCheckpoint } from './sync-snapshot-execution'
import { SnapshotLibrary } from './sync-snapshot-install-library'
import { type InstallDependencies, type InstallScope, type PagedSource, SnapshotCorruptedError,
  SyncLocalRecoverySnapshotRequiredError } from './sync-snapshot-install-model'

/** 旧分片的实体没有经过分页记录校验，必须在交给产品仓库前核对身份和代次。 */
function validateLegacyEntity(entity: LegacyEntity): void {
  const { entityType, entitySyncId, fields } = entity
  const generation = entity.generation ?? 0
  if (!entityType?.trim() || !entitySyncId?.trim()) {
    throw new SnapshotCorruptedError('Snapshot entity identity is blank')
  }
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new SnapshotCorruptedError(
      'Snapshot entity ' + entityType + '/' + entitySyncId + ' has invalid generation'
    )
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new SnapshotCorruptedError(
      'Snapshot entity ' + entityType + '/' + entitySyncId + ' has invalid fields'
    )
  }
}

/** 本机映射和父行证明只在当前事务批次内复用，跨提交必须重新读取。 */
export class SnapshotEntityBatch {
  private readonly library: SnapshotLibrary

  constructor(private readonly deps: InstallDependencies, private readonly scope: InstallScope, articles: readonly string[]) {
    this.library = new SnapshotLibrary(deps, scope, articles)
  }

  /** 旧包已在寄存器恢复时完成别名投影。 */
  legacy(entity: LegacyEntity): void {
    validateLegacyEntity(entity)
    this.materialize(entity)
  }

  /** 分页记录先按同代别名裁决，跨库错误必须包含当前实体的身份。 */
  paged(input: PagedSource, lane: string, record: SyncSnapshotRecord): void {
    snapshotCheckpoint()
    const type = String(record.value.entityType)
    const id = String(record.value.entitySyncId)
    try {
      const members = this.library.members(type, id, Number(record.value.generation))
      const value = pagedAliasProjection({ store: input.store, bundleId: this.scope.snapshotBundleId, lane, entity: record, members })
      this.materialize(value as unknown as LegacyEntity, input)
    } catch (error) {
      // 本机新代触发恢复合并，不能被一般性的安装损坏错误掩盖。
      if (error instanceof SyncLocalRecoverySnapshotRequiredError) throw error
      throw new Error('Paged entity ' + type + '/' + id + ': ' +
        (error instanceof Error ? error.message : String(error)), { cause: error })
    }
  }

  /** 基础身份与设备条目只持有同步元数据；阅读库和聊天库各自处理自己的业务行。 */
  private materialize(entity: LegacyEntity, page?: PagedSource): void {
    const { syncSpaceId } = this.scope
    const { entityType, entitySyncId } = entity
    const generation = entity.generation ?? 0
    const { aiHistory } = this.deps
    if (aiHistory?.owns(entityType)) {
      if (aiHistory.isSnapshotEntityGenerationStale(syncSpaceId, { entityType, entitySyncId, generation })) {
        throw new SyncLocalRecoverySnapshotRequiredError(
          `LOCAL_RECOVERY_REQUIRED: Snapshot ${entityType}/${entitySyncId} generation ${generation} is behind local AI_HISTORY generation`)
      }
      aiHistory.materializeSnapshotEntity(syncSpaceId, entity, page)
      return
    }
    if (entityType === 'group' || entityType === 'feed' || entityType === 'article') this.library.apply(entityType, entity)
  }
}
