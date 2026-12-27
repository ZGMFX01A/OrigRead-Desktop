import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncEntityType, SyncIdentityMappingRecord } from '../../shared/sync-identity'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { SyncIdentityRepository } from './sync-identity-repository'
import type { PagedSource } from './sync-snapshot-install-model'
import { liveMembers, memberStatement } from './sync-business-components'
import { SyncApplyDeferredError } from './sync-apply-coordinator'

export type HistoryWrite = Pick<SyncOperationRecord, 'syncSpaceId' | 'entityType' | 'entitySyncId' |
  'entityGeneration' | 'operationType' | 'replicationLaneId'>

export interface HistoryDatabase {
  readonly database: DatabaseSync
  readonly identities: SyncIdentityRepository
}

/** 仅允许真实外键表参与查询和删除。会话文章保存独立快照，article 只要求身份映射。 */
export const HISTORY_TABLES: ReadonlyMap<SyncEntityType, string> = new Map<SyncEntityType, string>([
  ['conversation', 'llm_conversations'], ['message', 'llm_messages'], ['tool_call', 'llm_tool_calls'],
  ['context_ref', 'llm_context_refs'], ['evidence_block', 'llm_evidence_blocks'],
  ['citation_ref', 'llm_citation_refs'], ['citation_annotation', 'llm_citation_annotations']
])

/** 跨作者允许重建先于删除到达。墓碑封住同代及以前，存活映射只排除严格更早的代次。 */
export function isObsoleteGeneration(database: DatabaseSync, operation: HistoryWrite): boolean {
  const { syncSpaceId, entityType, entitySyncId, entityGeneration } = operation
  return Boolean(database.prepare(`
    SELECT 1 FROM sync_entity_tombstone
    WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND generation>=?
    UNION ALL
    SELECT 1 FROM sync_identity_mapping
    WHERE sync_space_id=? AND entity_type=? AND sync_id=? AND generation>?
    LIMIT 1
  `).get(syncSpaceId, entityType, entitySyncId, entityGeneration, syncSpaceId, entityType, entitySyncId, entityGeneration))
}

/** 复用已有本地身份，只在重建时推进代次；关系实体使用两个端点导出的稳定本地键。 */
function ensureOwnerMapping(identities: SyncIdentityRepository, operation: HistoryWrite,
  preferredLocalId?: string): SyncIdentityMappingRecord {
  const entityType = operation.entityType as SyncEntityType
  const existing = identities.findBySyncId(operation.syncSpaceId, entityType, operation.entitySyncId)
  if (existing) {
    if (operation.entityGeneration < existing.generation) {
      throw new SyncApplyDeferredError('Stale ' + operation.entityType + ' generation')
    }
    if (operation.entityGeneration > existing.generation) {
      const updated = { ...existing, generation: operation.entityGeneration, updatedAt: Date.now() }
      identities.updateMappings([updated])
      return updated
    }
    return existing
  }
  const now = Date.now()
  const mapping: SyncIdentityMappingRecord = {
    syncSpaceId: operation.syncSpaceId,
    entityType,
    localId: preferredLocalId ?? randomUUID(),
    syncId: operation.entitySyncId,
    canonicalKey: null,
    generation: operation.entityGeneration,
    createdAt: now,
    updatedAt: now
  }
  identities.insertMapping(mapping)
  return mapping
}

/** 仅以已准入的 ARTICLE_STATE 实体索引确定目标代次，不能拿聊天关系的代次代替文章代次。 */
function pageArticleGeneration(page: PagedSource | undefined, entitySyncId: string): number | undefined {
  if (!page?.manifest.lanes.some(lane => lane.replicationLaneId === 'ARTICLE_STATE')) return
  const snapshotBundleId = page.manifest.snapshotBundleId
  let generation: number | undefined
  for (const row of page.store.derived.entities({ snapshotBundleId, lane: 'ARTICLE_STATE', entityType: 'article', entitySyncId })) {
    if (generation == null || row.generation > generation) generation = row.generation
  }
  return generation
}

/** 历史引用没有文章代次，别名边只能证明唯一代次时才可替代已合并的直接映射。 */
function uniqueGeneration(database: DatabaseSync, space: string, id: string): number | undefined {
  const row = database.prepare(`SELECT MIN(generation) AS generation FROM sync_entity_alias
    WHERE sync_space_id=? AND entity_type='article' AND alias_sync_id=? HAVING COUNT(DISTINCT generation)=1`)
    .get(space, id)
  return row && Number(row.generation)
}

/** 复用 Reader 的同代存活组件，优先使用本身份；没有文章记录时只保留直接映射的历史附件。 */
function articleLocalId(stores: HistoryDatabase, syncSpaceId: string,
  ref: { id: string; page?: PagedSource }): string | null {
  const { database, identities } = stores
  const generation = pageArticleGeneration(ref.page, ref.id)
  const direct = identities.findBySyncId(syncSpaceId, 'article', ref.id)
  let mapping = direct
  if (!direct || (generation != null && generation !== direct.generation)) {
    const entityGeneration = generation ?? uniqueGeneration(database, syncSpaceId, ref.id)
    if (entityGeneration == null) return null
    const members = liveMembers(memberStatement(database), {
      syncSpaceId, entityType: 'article', entitySyncId: ref.id, entityGeneration
    })
    const available = identities.findBySyncIds(syncSpaceId, 'article', [...members])
    mapping = members.map(id => available.get(id)).find(row => row?.generation === entityGeneration) ?? null
  }
  if (!mapping) return null
  const owner = database.prepare(`SELECT b.sync_space_id FROM articles a
    LEFT JOIN sync_local_space_binding b ON b.local_account_id=a.account_id WHERE a.id=?`).get(mapping.localId)
  const valid = owner ? owner.sync_space_id === syncSpaceId : mapping.syncId === ref.id
  return valid ? mapping.localId : null
}

/** 绑定操作所属空间，依赖解析和写入均使用外层投影事务的连接。 */
export function bindHistoryRow(stores: HistoryDatabase, operation: HistoryWrite, page?: PagedSource) {
  const { database, identities } = stores
  const { syncSpaceId } = operation
  // 对必需外键，已知映射不能代替尚未到达的业务行。
  function required(entityType: SyncEntityType, syncId: string | null): string {
    if (!syncId) throw new SyncApplyDeferredError('Missing ' + entityType + ' Sync ID dependency')
    const localId = optional(entityType, syncId)
    const parent = { entityType, entitySyncId: syncId }
    if (!localId) throw new SyncApplyDeferredError('Missing ' + entityType + ' mapping ' + syncId, parent)
    const table = HISTORY_TABLES.get(entityType)
    if (table && !database.prepare(`SELECT 1 FROM ${table} WHERE id=? LIMIT 1`).get(localId)) {
      throw new SyncApplyDeferredError('Missing ' + entityType + ' entity ' + syncId, parent)
    }
    return localId
  }
  // 文章与工具定位符允许原始对象已被删除，历史正文仍可单独展示。
  function optional(entityType: SyncEntityType, syncId: string | null): string | null {
    if (!syncId) return null
    if (entityType === 'article') return articleLocalId(stores, syncSpaceId, { id: syncId, page })
    return identities.findBySyncId(syncSpaceId, entityType, syncId)?.localId ?? null
  }
  return {
    database, operation, required, optional,
    owner: (localId?: string) => ensureOwnerMapping(identities, operation, localId)
  }
}

export type HistoryRow = ReturnType<typeof bindHistoryRow>
