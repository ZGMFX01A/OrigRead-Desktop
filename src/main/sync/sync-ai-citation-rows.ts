import { SyncApplyDeferredError } from './sync-apply-coordinator'
import { relationLocalId } from './sync-canonical-identity'
import type { HistoryRow } from './sync-ai-history-identity'
import { nullableNumber, nullableText, numberValue, text, type HistoryPayload } from './sync-ai-history-payload'

/** 旧证据及批注记录没有显式版本时采用首版结构。 */
const LEGACY_SCHEMA = 1

/** 证据定位符中的文章和工具引用可选，不把其他设备的同步 ID 写进本机定位信息。 */
function materializeLocator(row: HistoryRow, locator: unknown): Record<string, unknown> {
  if (!locator || typeof locator !== 'object' || Array.isArray(locator)) return {}
  const result = { ...locator as Record<string, unknown> }
  const articleSyncId = text(result.articleSyncId)
  const toolCallSyncId = text(result.toolCallSyncId)
  delete result.articleSyncId
  delete result.toolCallSyncId
  if (articleSyncId) result.articleId = row.optional('article', articleSyncId)
  if (toolCallSyncId) result.toolCallId = row.optional('tool_call', toolCallSyncId)
  return result
}

/** 上下文依赖原始会话和回答，正文快照与提示快照允许独立回填。 */
export function applyContextRef(row: HistoryRow, payload: HistoryPayload): void {
  const { operation, database } = row
  if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('ContextRef only supports UPSERT/delete')
  const mapping = row.owner()
  const conversationId = row.required('conversation', text(payload.conversationSyncId))
  const assistantId = row.required('message', text(payload.assistantMessageSyncId))
  const articleId = row.optional('article', text(payload.articleSyncId))
  database.prepare(
    'INSERT INTO llm_context_refs(id,conversation_id,assistant_message_id,context_id,type,title,source_id,article_id,source_url,' +
    'content_snapshot,prompt_content_snapshot,content_sha256,priority,included_in_prompt,truncated_in_prompt,created_at) ' +
    'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
    'title=excluded.title,source_id=excluded.source_id,article_id=excluded.article_id,source_url=excluded.source_url,' +
    'content_snapshot=excluded.content_snapshot,prompt_content_snapshot=excluded.prompt_content_snapshot,' +
    'content_sha256=excluded.content_sha256,priority=excluded.priority,included_in_prompt=excluded.included_in_prompt,' +
    'truncated_in_prompt=excluded.truncated_in_prompt'
  ).run(
    mapping.localId, conversationId, assistantId, text(payload.contextId) ?? mapping.localId,
    text(payload.type) ?? 'MANUAL', nullableText(payload.title), nullableText(payload.sourceId), articleId,
    nullableText(payload.sourceUrl), text(payload.contentSnapshot) ?? '', nullableText(payload.promptContentSnapshot),
    text(payload.contentSha256) ?? '', numberValue(payload.priority, 0), Number(payload.includedInPrompt === true),
    Number(payload.truncatedInPrompt === true), numberValue(payload.createdAt, Date.now())
  )
}

/** 证据块的上下文必须存在，重放保留原始定位键和排序。 */
export function applyEvidenceBlock(row: HistoryRow, payload: HistoryPayload): void {
  const { operation, database } = row
  if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('EvidenceBlock only supports UPSERT/delete')
  const mapping = row.owner()
  const contextId = row.required('context_ref', text(payload.contextRefSyncId))
  database.prepare(
    'INSERT INTO llm_evidence_blocks(id,context_ref_id,stable_locator_key,kind,ordinal,text_snapshot,normalized_sha256,' +
    'locator_json,schema_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
    'text_snapshot=excluded.text_snapshot,normalized_sha256=excluded.normalized_sha256,locator_json=excluded.locator_json'
  ).run(
    mapping.localId, contextId, text(payload.stableLocatorKey) ?? mapping.localId, text(payload.kind) ?? 'PARAGRAPH',
    numberValue(payload.ordinal, 0), text(payload.textSnapshot) ?? '', text(payload.normalizedSha256) ?? '',
    JSON.stringify(materializeLocator(row, payload.locator)),
    numberValue(payload.schemaVersion, LEGACY_SCHEMA), numberValue(payload.createdAt, Date.now())
  )
}

/** 证据引用必须先有目标行，引用正文可由附件阶段稍后补齐。 */
export function applyCitationRef(row: HistoryRow, payload: HistoryPayload): void {
  const { operation, database } = row
  if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('CitationRef only supports UPSERT/delete')
  const mapping = row.owner()
  const conversationId = row.required('conversation', text(payload.conversationSyncId))
  const assistantId = row.required('message', text(payload.assistantMessageSyncId))
  const contextId = row.required('context_ref', text(payload.contextRefSyncId))
  // 旧版本未声明目标类型时引用上下文；不能把未知实体类型重定向到上下文。
  const targetKind = payload.targetKind ?? 'CONTEXT_REF'
  if (targetKind !== 'CONTEXT_REF' && targetKind !== 'EVIDENCE_BLOCK') {
    throw new SyncApplyDeferredError('Unsupported citation target: ' + String(targetKind))
  }
  const evidenceId = targetKind === 'EVIDENCE_BLOCK'
    ? row.required('evidence_block', text(payload.evidenceBlockSyncId))
    : null
  database.prepare(
    'INSERT INTO llm_citation_refs(id,conversation_id,assistant_message_id,context_ref_id,evidence_block_id,target_kind,' +
    'protocol_id,display_order,quote_snapshot,source_url,locator_json,schema_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(id) DO UPDATE SET protocol_id=excluded.protocol_id,display_order=excluded.display_order,' +
    'quote_snapshot=excluded.quote_snapshot,source_url=excluded.source_url,locator_json=excluded.locator_json'
  ).run(
    mapping.localId, conversationId, assistantId, contextId, evidenceId, targetKind,
    text(payload.protocolId) ?? mapping.localId, nullableNumber(payload.displayOrder), text(payload.quoteSnapshot) ?? '',
    nullableText(payload.sourceUrl),
    payload.locator == null ? null : JSON.stringify(materializeLocator(row, payload.locator)),
    numberValue(payload.schemaVersion, LEGACY_SCHEMA), numberValue(payload.createdAt, Date.now())
  )
}

/** 在原回答中更新引用插入点和出现序号，不改变归属。 */
export function applyCitationAnnotation(row: HistoryRow, payload: HistoryPayload): void {
  const { operation, database } = row
  if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('CitationAnnotation only supports UPSERT/delete')
  const mapping = row.owner()
  const conversationId = row.required('conversation', text(payload.conversationSyncId))
  const assistantId = row.required('message', text(payload.assistantMessageSyncId))
  database.prepare(
    'INSERT INTO llm_citation_annotations(id,conversation_id,assistant_message_id,canonical_insertion_offset,occurrence_ordinal,' +
    'schema_version,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
    'canonical_insertion_offset=excluded.canonical_insertion_offset,occurrence_ordinal=excluded.occurrence_ordinal'
  ).run(
    mapping.localId, conversationId, assistantId, numberValue(payload.canonicalInsertionOffset, 0),
    numberValue(payload.occurrenceOrdinal, 0), numberValue(payload.schemaVersion, LEGACY_SCHEMA),
    numberValue(payload.createdAt, Date.now())
  )
}

/** 引用关系以两个端点为主键，重建时唯一需要更新的业务字段是引用顺序。 */
export function applyCitationAnnotationRef(row: HistoryRow, payload: HistoryPayload): void {
  const { operation, database } = row
  if (operation.operationType !== 'RELATION_SET') throw new SyncApplyDeferredError('CitationAnnotationRef requires RELATION_SET')
  const annotationId = row.required('citation_annotation', text(payload.annotationSyncId))
  const citationId = row.required('citation_ref', text(payload.citationRefSyncId))
  const localRelationId = relationLocalId('citation_annotation_ref', annotationId, citationId)
  row.owner(localRelationId)
  database.prepare(
    'INSERT INTO llm_citation_annotation_refs(annotation_id,citation_ref_id,ref_ordinal) VALUES(?,?,?) ' +
    'ON CONFLICT(annotation_id,citation_ref_id) DO UPDATE SET ref_ordinal=excluded.ref_ordinal'
  ).run(annotationId, citationId, numberValue(payload.refOrdinal, 0))
}
