import type { SyncEntityType } from '../../shared/sync-identity'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import { relationLocalId } from './sync-canonical-identity'
import { SyncVersionToken } from './sync-version-token'
import { HISTORY_TABLES } from './sync-ai-history-identity'
import type { HistoryStores } from './sync-ai-history-payload'

export interface HistoryTombstone {
  syncSpaceId: string
  entityType: string
  entitySyncId: string
  generation: number
}

type Storage = Pick<HistoryStores, 'database' | 'identities' | 'blobs'>
type Relation = 'conversation_article' | 'citation_annotation_ref'

/** 历史映射只有端点摘要，需按原端点顺序反查。所有 SQL 标识符都来自固定关系定义。 */
const RELATIONS = {
  conversation_article: { table: 'llm_conversation_articles', left: 'conversation_id', right: 'article_id' },
  citation_annotation_ref: { table: 'llm_citation_annotation_refs', left: 'annotation_id', right: 'citation_ref_id' }
} as const

/** 即使更高代先到，增量仍要保留原始删除来源；快照则由安装器登记其自身的删除证明。 */
export function deleteHistoryOperation(stores: HistoryStores, operation: SyncOperationRecord): void {
  const { syncSpaceId, entityType, entitySyncId, entityGeneration: generation } = operation
  const target = { syncSpaceId, entityType, entitySyncId, generation }
  stores.state.recordTombstone({
    ...target, sourceOperationId: operation.operationId,
    versionToken: SyncVersionToken.operation(operation.actorIncarnationId, operation.replicationLaneId, operation.sequence)
  })
  materializeHistoryDeletion(stores, target)
}

/** 先释放精确代次，再按当前身份判断业务行与级联引用是否仍属于本次删除。 */
export function materializeHistoryDeletion(stores: Storage, target: HistoryTombstone): void {
  const { syncSpaceId, entitySyncId, generation } = target
  const type = target.entityType as SyncEntityType
  const owner = { replicationLaneId: 'AI_HISTORY', ownerEntityType: type, ownerEntitySyncId: entitySyncId }
  stores.blobs.removeOwnerReferences(syncSpaceId, { ...owner, ownerEntityGeneration: generation })
  const mapping = stores.identities.findBySyncId(syncSpaceId, type, entitySyncId)
  if (!mapping || mapping.generation > generation) return
  // 中间重建可能从未抵达。删除旧业务行时也要释放该行实际持有的低代正文。
  if (mapping.generation < generation) {
    stores.blobs.removeOwnerReferences(syncSpaceId, { ...owner, ownerEntityGeneration: mapping.generation })
  }
  const { localId } = mapping
  if (type === 'conversation_article' || type === 'citation_annotation_ref') {
    return deleteRelation(stores.database, type, localId)
  }
  const table = HISTORY_TABLES.get(type)
  if (!table) throw new SyncApplyDeferredError('Unsupported AI_HISTORY deletion: ' + type)
  releaseChildren(stores, syncSpaceId, { type, localId })
  stores.database.prepare(`DELETE FROM ${table} WHERE id=?`).run(localId)
}

/** 在 SQLite 执行外键级联之前按源表解析仍可定位的子级持有者。 */
function releaseChildren(stores: Storage, syncSpaceId: string, parent: { type: SyncEntityType; localId: string }): void {
  const { type, localId } = parent
  if (type === 'conversation') releaseConversation(stores, syncSpaceId, localId)
  if (type === 'message') releaseMessage(stores, syncSpaceId, localId)
  if (type === 'context_ref') releaseContext(stores, syncSpaceId, localId)
  if (type === 'evidence_block') {
    const rows = stores.database.prepare('SELECT id FROM llm_citation_refs WHERE evidence_block_id=?').iterate(localId)
    for (const row of rows) releaseOwner(stores, syncSpaceId, { type: 'citation_ref', id: String(row.id) })
  }
}

/** 只遍历两个端点，找到目标后按复合主键删除，不加载全库关系到内存。 */
function deleteRelation(database: Storage['database'], type: Relation, localId: string): void {
  const { table, left, right } = RELATIONS[type]
  const rows = database.prepare(`SELECT ${left} AS first_id,${right} AS second_id FROM ${table}`).iterate()
  for (const row of rows) {
    const first = String(row.first_id)
    const second = String(row.second_id)
    if (relationLocalId(type, first, second) !== localId) continue
    database.prepare(`DELETE FROM ${table} WHERE ${left}=? AND ${right}=?`).run(first, second)
    return
  }
}

/** 会话删除前收集仍可通过本地端点定位的文章附件及消息下属引用。 */
function releaseConversation(stores: Storage, space: string, conversation: string): void {
  const messages = stores.database.prepare('SELECT id FROM llm_messages WHERE conversation_id=?').iterate(conversation)
  for (const row of messages) releaseMessage(stores, space, String(row.id))
  const articles = stores.database.prepare('SELECT article_id FROM llm_conversation_articles WHERE conversation_id=?')
  for (const row of articles.iterate(conversation)) {
    const id = relationLocalId('conversation_article', conversation, String(row.article_id))
    releaseOwner(stores, space, { type: 'conversation_article', id })
  }
}

/** 消息同时拥有工具结果和上下文，外键级联后将无法定位这些附件。 */
function releaseMessage(stores: Storage, space: string, message: string): void {
  const tools = stores.database.prepare('SELECT id FROM llm_tool_calls WHERE assistant_message_id=?')
  for (const row of tools.iterate(message)) releaseOwner(stores, space, { type: 'tool_call', id: String(row.id) })
  const contexts = stores.database.prepare('SELECT id FROM llm_context_refs WHERE assistant_message_id=?')
  for (const row of contexts.iterate(message)) {
    releaseOwner(stores, space, { type: 'context_ref', id: String(row.id) })
    releaseContext(stores, space, String(row.id))
  }
}

/** 引用无论指向上下文还是具体证据块都具有上下文外键，按此键一次释放全部引文。 */
function releaseContext(stores: Storage, space: string, context: string): void {
  const evidence = stores.database.prepare('SELECT id FROM llm_evidence_blocks WHERE context_ref_id=?')
  for (const row of evidence.iterate(context)) releaseOwner(stores, space, { type: 'evidence_block', id: String(row.id) })
  const citations = stores.database.prepare('SELECT id FROM llm_citation_refs WHERE context_ref_id=?')
  for (const row of citations.iterate(context)) releaseOwner(stores, space, { type: 'citation_ref', id: String(row.id) })
}

/** 只解除当前空间映射对应的引用，共用同一摘要的其他持有者仍有效。 */
function releaseOwner(stores: Storage, space: string, owner: { type: SyncEntityType; id: string }): void {
  const mapping = stores.identities.findByLocalId(space, owner.type, owner.id)
  if (mapping) stores.blobs.removeOwnerReferences(space, {
    replicationLaneId: 'AI_HISTORY', ownerEntityType: owner.type, ownerEntitySyncId: mapping.syncId,
    ownerEntityGeneration: mapping.generation
  })
}
