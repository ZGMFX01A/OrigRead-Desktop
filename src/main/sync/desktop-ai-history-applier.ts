import type { SyncEntityType } from '../../shared/sync-identity'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { SyncSnapshotBodies } from './sync-snapshot-bodies'
import type { PagedSource } from './sync-snapshot-install-model'
import type { LegacyEntity } from './sync-legacy-alias-fields'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import { isLegacyJoinRelation } from './sync-legacy-join'
import { bindHistoryRow, isObsoleteGeneration, type HistoryRow, type HistoryWrite } from './sync-ai-history-identity'
import { attachHistoryBodies, mergeHistoryPayload, type HistoryPayload, type HistoryStores } from './sync-ai-history-payload'
import { deleteHistoryOperation, materializeHistoryDeletion, type HistoryTombstone } from './sync-ai-history-deletion'
import { applyConversation, applyConversationArticle, applyMessage, applyToolCall } from './sync-ai-chat-rows'
import {
  applyContextRef, applyEvidenceBlock, applyCitationRef, applyCitationAnnotation, applyCitationAnnotationRef
} from './sync-ai-citation-rows'

interface Projection {
  readonly snapshotType: 'UPSERT' | 'RELATION_SET'
  readonly write: (row: HistoryRow, payload: HistoryPayload) => void
}

/** 快照和增量共享实体归属及真实写入入口，关系快照按端点组合键投影。 */
const PROJECTIONS = new Map<string, Projection>([
  ['conversation', { snapshotType: 'UPSERT', write: applyConversation }],
  ['conversation_article', { snapshotType: 'RELATION_SET', write: applyConversationArticle }],
  ['message', { snapshotType: 'UPSERT', write: applyMessage }],
  ['tool_call', { snapshotType: 'UPSERT', write: applyToolCall }],
  ['context_ref', { snapshotType: 'UPSERT', write: applyContextRef }],
  ['evidence_block', { snapshotType: 'UPSERT', write: applyEvidenceBlock }],
  ['citation_ref', { snapshotType: 'UPSERT', write: applyCitationRef }],
  ['citation_annotation', { snapshotType: 'UPSERT', write: applyCitationAnnotation }],
  ['citation_annotation_ref', { snapshotType: 'RELATION_SET', write: applyCitationAnnotationRef }]
])

/** 只在调用方已取得的同库写事务内物化历史，不自行接收、授权或确认日志。 */
export class DesktopAiHistoryApplier {
  constructor(private readonly stores: HistoryStores, readonly bodies: SyncSnapshotBodies) {}

  owns(entityType: string): boolean {
    return PROJECTIONS.has(entityType)
  }

  /** 本机映射已进入更高代时，安装器需先走恢复合并，不能直接安装旧视图。 */
  isSnapshotEntityGenerationStale(space: string, entity: Pick<HistoryTombstone, 'entityType' | 'entitySyncId' | 'generation'>): boolean {
    const mapping = this.stores.identities.findBySyncId(space, entity.entityType as SyncEntityType, entity.entitySyncId)
    return Boolean(mapping && entity.generation < mapping.generation)
  }

  /** 基线字段已裁决，直接物化，不伪造操作序号或根据作者名推断快照。 */
  materializeSnapshotEntity(syncSpaceId: string, entity: LegacyEntity, page?: PagedSource): void {
    const projection = PROJECTIONS.get(entity.entityType)
    if (!projection) throw new SyncApplyDeferredError('Unsupported AI_HISTORY Snapshot entity')
    const owner: HistoryWrite = {
      syncSpaceId, entityType: entity.entityType, entitySyncId: entity.entitySyncId,
      entityGeneration: entity.generation ?? 0, operationType: projection.snapshotType, replicationLaneId: 'AI_HISTORY'
    }
    if (isObsoleteGeneration(this.stores.database, owner)) return
    // 只有分页安装拥有独立正文验收阶段，旧单包和流式安装在当前事务内完成正文。
    const source = page ? 'PAGED' : 'LEGACY'
    const payload = attachHistoryBodies(this.stores, this.bodies, { owner, payload: entity.fields, source })
    projection.write(bindHistoryRow(this.stores, owner, page), payload)
  }

  /** 快照安装器已经记录原始墓碑，这里只执行同代业务删除。 */
  materializeTombstone(target: HistoryTombstone): void {
    materializeHistoryDeletion(this.stores, target)
  }

  /** 先裁定删除与代次，旧代不读取附件，也不写入候选版本；增量必须按真实因果上下文合并。 */
  apply(operation: SyncOperationRecord): void {
    const projection = PROJECTIONS.get(operation.entityType)
    if (!projection) throw new SyncApplyDeferredError('Unsupported AI_HISTORY entity')
    if (operation.operationType === 'GLOBAL_DELETE') return deleteHistoryOperation(this.stores, operation)
    if (isObsoleteGeneration(this.stores.database, operation)) return
    const payload = mergeHistoryPayload(this.stores, this.bodies, operation)
    // 旧入组把关系整行装在 UPSERT.fields；只还原业务写端语义，候选和签名原件仍是 UPSERT。
    const { syncSpaceId, entityType, entitySyncId, entityGeneration, replicationLaneId } = operation
    const owner: HistoryWrite = projection.snapshotType === 'RELATION_SET' && isLegacyJoinRelation(operation)
      ? { syncSpaceId, entityType, entitySyncId, entityGeneration, replicationLaneId, operationType: 'RELATION_SET' } : operation
    projection.write(bindHistoryRow(this.stores, owner), payload)
  }
}
