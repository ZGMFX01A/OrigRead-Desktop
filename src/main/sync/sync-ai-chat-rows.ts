import { SyncApplyDeferredError } from './sync-apply-coordinator'
import { relationLocalId } from './sync-canonical-identity'
import type { HistoryRow } from './sync-ai-history-identity'
import { nullableNumber, nullableText, numberValue, text, type HistoryPayload } from './sync-ai-history-payload'

/** 协议允许小字段更新的会话列，SQL 列名只来自这份映射。 */
const CONVERSATION_COLUMNS = new Map([
  ['title', 'title'], ['providerId', 'provider_id'], ['model', 'model'], ['skillId', 'skill_id']
])

/** 单字段修改依赖已有会话行；只有 UPSERT 能创建会话。 */
export function applyConversation(row: HistoryRow, payload: HistoryPayload): void {
  const { operation, database } = row
  const mapping = row.owner()
  if (operation.operationType === 'FIELD_SET') {
    const field = text(payload.field)
    const column = field && CONVERSATION_COLUMNS.get(field)
    if (!column) throw new SyncApplyDeferredError('Unsupported Conversation FIELD_SET')
    const value = field === 'title' ? (text(payload.value) ?? 'New chat') : nullableText(payload.value)
    const result = database.prepare(`UPDATE llm_conversations SET ${column}=?,updated_at=? WHERE id=?`)
      .run(value, Date.now(), mapping.localId)
    if (!result.changes) throw new SyncApplyDeferredError('Missing conversation entity ' + operation.entitySyncId)
    return
  }
  if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('Conversation only supports UPSERT/FIELD_SET/delete')
  const articleId = row.optional('article', text(payload.articleSyncId))
  const conflict = ' ON CONFLICT(id) DO UPDATE SET title=excluded.title,provider_id=excluded.provider_id,model=excluded.model,' +
      'skill_id=excluded.skill_id,article_id=excluded.article_id,article_title=excluded.article_title,' +
      'article_link=excluded.article_link,updated_at=excluded.updated_at'
  database.prepare(
    'INSERT INTO llm_conversations(id,title,provider_id,model,skill_id,article_id,article_title,article_link,created_at,updated_at) ' +
    'VALUES(?,?,?,?,?,?,?,?,?,?)' + conflict
  ).run(
    mapping.localId,
    text(payload.title) ?? 'New chat',
    nullableText(payload.providerId),
    nullableText(payload.model),
    nullableText(payload.skillId),
    articleId,
    nullableText(payload.articleTitle),
    nullableText(payload.articleLink),
    numberValue(payload.createdAt, Date.now()),
    numberValue(payload.updatedAt, Date.now())
  )
}

/** 历史分支更新不得凭映射创建空消息，缺少消息时等待 UPSERT。 */
export function applyMessage(row: HistoryRow, payload: HistoryPayload): void {
  const { operation, database } = row
  const mapping = row.owner()
  if (operation.operationType === 'FIELD_SET') {
    if (payload.field !== 'historyActive') throw new SyncApplyDeferredError('Unsupported Message FIELD_SET')
    const result = database.prepare('UPDATE llm_messages SET history_active=?,updated_at=? WHERE id=?')
      .run(Number(payload.value === true), Date.now(), mapping.localId)
    if (!result.changes) throw new SyncApplyDeferredError('Missing message entity ' + operation.entitySyncId)
    return
  }
  if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('Message only supports UPSERT/FIELD_SET/delete')
  const conversationId = row.required('conversation', text(payload.conversationSyncId))
  database.prepare(
    'INSERT INTO llm_messages(' +
    'id,conversation_id,role,content,request_task,provider_id,model,reasoning,status,error_message,history_active,' +
    'web_search_status,web_search_query,web_search_provider_name,web_search_result_count,web_search_error_message,' +
    'prompt_tokens,completion_tokens,duration_ms,token_usage_estimated,finish_reason,created_at,updated_at) ' +
    'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
    'content=excluded.content,request_task=excluded.request_task,provider_id=excluded.provider_id,model=excluded.model,' +
    'reasoning=excluded.reasoning,status=excluded.status,error_message=excluded.error_message,history_active=excluded.history_active,' +
    'web_search_status=excluded.web_search_status,web_search_query=excluded.web_search_query,' +
    'web_search_provider_name=excluded.web_search_provider_name,web_search_result_count=excluded.web_search_result_count,' +
    'web_search_error_message=excluded.web_search_error_message,prompt_tokens=excluded.prompt_tokens,' +
    'completion_tokens=excluded.completion_tokens,duration_ms=excluded.duration_ms,' +
    'token_usage_estimated=excluded.token_usage_estimated,finish_reason=excluded.finish_reason,updated_at=excluded.updated_at'
  ).run(
    mapping.localId, conversationId, text(payload.role) ?? 'ASSISTANT', text(payload.content) ?? '',
    nullableText(payload.requestTask), nullableText(payload.providerId), nullableText(payload.model),
    nullableText(payload.reasoning), text(payload.status) ?? 'COMPLETE', nullableText(payload.errorMessage),
    Number(payload.historyActive !== false), nullableText(payload.webSearchStatus), nullableText(payload.webSearchQuery),
    nullableText(payload.webSearchProviderName), nullableNumber(payload.webSearchResultCount), nullableText(payload.webSearchErrorMessage),
    nullableNumber(payload.promptTokens), nullableNumber(payload.completionTokens), nullableNumber(payload.durationMs),
    Number(payload.tokenUsageEstimated === true), nullableText(payload.finishReason),
    numberValue(payload.createdAt, Date.now()), numberValue(payload.updatedAt, Date.now())
  )
}

/** 工具调用归属于已存在的回答，后续结果只更新执行状态与返回内容。 */
export function applyToolCall(row: HistoryRow, payload: HistoryPayload): void {
  const { operation, database } = row
  if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('ToolCall only supports UPSERT/delete')
  const mapping = row.owner()
  const conversationId = row.required('conversation', text(payload.conversationSyncId))
  const assistantId = row.required('message', text(payload.assistantMessageSyncId))
  database.prepare(
    'INSERT INTO llm_tool_calls(id,conversation_id,assistant_message_id,provider_call_id,tool_id,api_name,arguments_json,status,' +
    'result_content,error_message,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(id) DO UPDATE SET status=excluded.status,result_content=excluded.result_content,' +
    'error_message=excluded.error_message,updated_at=excluded.updated_at'
  ).run(
    mapping.localId, conversationId, assistantId, text(payload.providerCallId) ?? mapping.localId,
    text(payload.toolId) ?? '', text(payload.apiName) ?? '', text(payload.argumentsJson) ?? '{}',
    text(payload.status) ?? 'ERROR', nullableText(payload.resultContent), nullableText(payload.errorMessage),
    numberValue(payload.createdAt, Date.now()), numberValue(payload.updatedAt, Date.now())
  )
}

/** 两端点不随重建变化；创建时间与位置共同决定排序，必须写回本代的字段胜者。 */
export function applyConversationArticle(row: HistoryRow, payload: HistoryPayload): void {
  const { operation, database } = row
  if (operation.operationType !== 'RELATION_SET') throw new SyncApplyDeferredError('ConversationArticle requires RELATION_SET')
  const conversationId = row.required('conversation', text(payload.conversationSyncId))
  const articleId = row.required('article', text(payload.articleSyncId))
  const localRelationId = relationLocalId('conversation_article', conversationId, articleId)
  row.owner(localRelationId)
  database.prepare(
    'INSERT INTO llm_conversation_articles(conversation_id,article_id,title,link,original_content,summary,position,created_at) ' +
    'VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(conversation_id,article_id) DO UPDATE SET ' +
    'title=excluded.title,link=excluded.link,original_content=excluded.original_content,summary=excluded.summary,' +
    'position=excluded.position,created_at=excluded.created_at'
  ).run(
    conversationId, articleId, text(payload.title) ?? '', nullableText(payload.link), text(payload.originalContent) ?? '',
    nullableText(payload.summary), numberValue(payload.position, 0), numberValue(payload.createdAt, Date.now())
  )
}
