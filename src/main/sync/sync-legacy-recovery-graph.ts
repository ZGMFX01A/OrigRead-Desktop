import type { SyncReplicationLane } from '../../shared/sync-runtime'
import type { GenesisEntity, LanePayload, SnapshotTombstoneRow as Deletion } from './sync-genesis-model'
import { mergeSnapshotTombstones } from './sync-legacy-merge-metadata'
import { PAGED_ENTITY_DEPENDENCY_ORDER, pagedEntityDependencies } from './sync-paged-entity-dependencies'

type Subject = Pick<GenesisEntity, 'entityType' | 'entitySyncId'>
type Dependency = Subject & { generation?: number }

/** 业务类型与稳定 ID 共同确定父身份，代次在命中后单独核对。 */
function key(row: Subject): string {
  return row.entityType + ':' + row.entitySyncId
}

/** 单包只跨分片保留父代次及真实删除证据，正文和候选随所属分片释放。 */
export class LegacyRecoveryGraph {
  private readonly alive = new Map<string, number>()
  private readonly deleted = new Map<string, Map<number, Deletion>>()

  constructor(private readonly lanes: ReadonlySet<SyncReplicationLane>) {}

  /** 先解决同片依赖，再过滤业务行和所有版本。Blob 索引由合并器只为幸存行重算。 */
  reconcile(payload: LanePayload, summary: { deleted: Deletion[]; witnesses: Deletion[] }) {
    for (const row of summary.witnesses) this.remember(row)
    const groups = new Map<string, GenesisEntity[]>()
    for (const row of payload.entities) {
      const bucket = groups.get(row.entityType) ?? []
      bucket.push(row)
      groups.set(row.entityType, bucket)
    }
    const removed = new Map<string, Deletion>()
    for (const type of PAGED_ENTITY_DEPENDENCY_ORDER) {
      for (const row of groups.get(type) ?? []) {
        const witness = this.parentDeletion(row)
        if (witness) {
          removed.set(key(row), this.cascade(row, witness))
          continue
        }
        // 聊天中的文章引用不是强依赖，文章主键无需跨片保留。
        if (type !== 'article') this.alive.set(key(row), row.generation)
      }
    }
    if (!removed.size) return { ...payload, deleted: summary.deleted }
    return {
      entities: payload.entities.filter(row => !removed.has(key(row))),
      fieldVersions: payload.fieldVersions.filter(row => !removed.has(key(row))),
      deleted: mergeSnapshotTombstones(summary.deleted, [...removed.values()])
    }
  }

  /** 保留两端各代墓碑；仅保留最高代会错过已经复活的父实体在旧代的删除。 */
  private remember(row: Deletion): void {
    const id = key(row)
    const generations = this.deleted.get(id) ?? new Map<number, Deletion>()
    const prior = generations.get(row.generation)
    const selected = prior ? mergeSnapshotTombstones([prior], [row])[0]! : row
    generations.set(row.generation, selected)
    this.deleted.set(id, generations)
  }

  /** 沿真实依赖传播父删除的原令牌和时刻；墓碑本身仍属于子身份及其代次。 */
  private cascade(row: GenesisEntity, witness: Deletion): Deletion {
    const deletion = { entityType: row.entityType, entitySyncId: row.entitySyncId, generation: row.generation,
      versionToken: witness.versionToken, deletedAt: witness.deletedAt }
    this.remember(deletion)
    return deletion
  }

  /** 未协商阅读库时，不基于不存在的输入推断配置已删除。 */
  private parentDeletion(row: GenesisEntity): Deletion | undefined {
    for (const parent of legacyParents(row)) {
      if (parent.entityType === 'feed' && !this.lanes.has('LIBRARY')) continue
      const generation = this.alive.get(key(parent))
      if (generation != null && (parent.generation == null || generation === parent.generation)) continue
      const witness = this.witness(parent)
      if (witness) return witness
      throw new Error('SNAPSHOT_CORRUPTED: recovery entity has missing parent or mismatched generation: ' + key(parent))
    }
  }

  /** 明确的父代次只认精确删除；未标代次的 AI 外键与分页合并保持一致。 */
  private witness(parent: Dependency): Deletion | undefined {
    const rows = this.deleted.get(key(parent))
    if (!rows) return undefined
    if (parent.generation != null) return rows.get(parent.generation)
    return mergeSnapshotTombstones([...rows.values()], [])[0]
  }
}

/** 单包首版使用 groupId/feedId，阅读库和附属配置省略父代次时只承认零代。 */
function legacyParents({ entityType, fields }: GenesisEntity): Dependency[] {
  const values = entityType === 'feed' ? { ...fields, groupSyncId: fields.groupSyncId ?? fields.groupId }
    : entityType === 'article' ? { ...fields, feedSyncId: fields.feedSyncId ?? fields.feedId } : fields
  // 共用解码已将旧阅读库父引用限定为零代，单包还需对附属配置的 Feed 引用应用同样的规则。
  return pagedEntityDependencies(entityType, values).map(parent =>
    parent.entityType === 'feed' && parent.generation == null ? { ...parent, generation: 0 } : parent)
}
