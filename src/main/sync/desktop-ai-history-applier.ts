import { randomUUID } from 'node:crypto'
import { SyncSnapshotBodies } from './sync-snapshot-bodies'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncEntityType, SyncIdentityMappingRecord } from '../../shared/sync-identity'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { relationLocalId } from './sync-canonical-identity'
import { syncPayloadBlobRefs } from './sync-blob-payload'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import { SyncIdentityRepository } from './sync-identity-repository'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { SyncStateRepository } from './sync-state-repository'
import { SyncVersionToken } from './sync-version-token'
import { canonicalJson, canonicalJsonValue, sha256Hex, operationId } from './sync-operation-canonicalizer'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { mergePayloadVersions } from './sync-payload-merge'
import { resolveLlmSyncPayloadReferences } from './llm-sync-mutation-capture'

type HistoryProjection = (operation: SyncOperationRecord, payload: Record<string, unknown>) => void

/** 协议允许小字段更新的会话列，SQL 列名只来自这份映射。 */
const CONVERSATION_COLUMNS = new Map([
  ['title', 'title'], ['providerId', 'provider_id'], ['model', 'model'], ['skillId', 'skill_id']
])

/** 必需的 AI 历史外键实体表；article 不在此列，因为会话文章保留独立内容快照。 */
const REQUIRED_AI_ENTITY_TABLES: Partial<Record<SyncEntityType, string>> = {
  conversation: 'llm_conversations',
  message: 'llm_messages',
  tool_call: 'llm_tool_calls',
  context_ref: 'llm_context_refs',
  evidence_block: 'llm_evidence_blocks',
  citation_ref: 'llm_citation_refs',
  citation_annotation: 'llm_citation_annotations'
}

export class DesktopAiHistoryApplier {
  /** 实体归属与写入入口共用同一张表，删除和普通更新不能各自维护一份支持清单。 */
  private readonly projections = new Map<SyncEntityType, HistoryProjection>([
    ['conversation', this.applyConversation],
    ['conversation_article', this.applyConversationArticle],
    ['message', this.applyMessage],
    ['tool_call', this.applyToolCall],
    ['context_ref', this.applyContextRef],
    ['evidence_block', this.applyEvidenceBlock],
    ['citation_ref', this.applyCitationRef],
    ['citation_annotation', this.applyCitationAnnotation],
    ['citation_annotation_ref', this.applyCitationAnnotationRef]
  ])
  private readonly runtime: SyncRuntimeRepository
  private readonly identities: SyncIdentityRepository
  private readonly blobs: DesktopSyncBlobStateService
  private readonly snapshotBodies: SyncSnapshotBodies

  constructor(
    private readonly database: DatabaseSync,
    private readonly state: SyncStateRepository,
    private readonly localBlobs?: DesktopSyncLocalBlobStore
  ) {
    this.runtime = new SyncRuntimeRepository(database)
    this.identities = new SyncIdentityRepository(database)
    this.blobs = new DesktopSyncBlobStateService(database)
    this.snapshotBodies = new SyncSnapshotBodies(database, localBlobs)
  }

  /** metadata-first 安装只有真实正文验收通过才允许进入 READY。 */
  requireSnapshotBodies(space: string, bundle: string): void { this.snapshotBodies.requireComplete(space, bundle) }

  /** baseline 写入前预约真实正文缺口。 */
  reserveSnapshotBodies(input: { manifest: SyncPagedSnapshotManifest; store: SyncPagedSnapshotStore }): void { this.snapshotBodies.reserve(input) }

  owns(entityType: string): boolean {
    return this.projections.has(entityType as SyncEntityType)
  }

  canApplyWithoutBlob(entityType: string, referenceKind: string): boolean {
    return isMetadataFirstAttachment(entityType, referenceKind)
  }

  persistFetchedBlob(
    syncSpaceId: string,
    entityType: string,
    entitySyncId: string,
    entityGeneration: number,
    referenceKind: string,
    hash: string,
    bytes: Uint8Array
  ): void {
    this.localBlobs?.putVerified(hash, bytes)
    if (!isMetadataFirstAttachment(entityType, referenceKind)) return
    // 到达回调不直接更新正文：当前 winner、政策和代次必须在落库事务重新核对。
    this.snapshotBodies.arrived({ space: syncSpaceId, type: entityType, id: entitySyncId,
      generation: entityGeneration, kind: referenceKind, hash })
  }

  materializeSnapshotEntity(
    syncSpaceId: string,
    entity: {
      entityType: string
      entitySyncId: string
      generation?: number
      fields: Record<string, unknown>
    },
    now = Date.now()
  ): void {
    if (!this.owns(entity.entityType)) throw new SyncApplyDeferredError('Unsupported AI_HISTORY Snapshot entity')
    const payloadJson = canonicalJson(JSON.stringify(entity.fields))
    const payloadHash = sha256Hex(payloadJson)
    const operationType =
      entity.entityType === 'conversation_article' || entity.entityType === 'citation_annotation_ref'
        ? 'RELATION_SET'
        : 'UPSERT'
    this.apply({
      operationId: 'snapshot-materialize:' + sha256Hex(
        [syncSpaceId, entity.entityType, entity.entitySyncId, String(entity.generation ?? 0)].join('\n')
      ),
      syncSpaceId,
      authorDeviceId: 'snapshot',
      actorIncarnationId: 'snapshot',
      replicationLaneId: 'AI_HISTORY',
      sequence: 1,
      logicalClock: 1,
      causalContextJson: '{}',
      dependencyDotsJson: '[]',
      entityType: entity.entityType,
      entitySyncId: entity.entitySyncId,
      entityGeneration: entity.generation ?? 0,
      operationType,
      payloadSchemaVersion: 1,
      payloadJson,
      schemaVersion: 1,
      authGrantId: null,
      authEpoch: null,
      createdWallClock: now,
      payloadHash,
      signingDigest: payloadHash,
      authorSignature: null,
      buildStatus: 'SIGNED',
      createdAt: now,
      updatedAt: now
    })
  }

  /** 快照在写入实体前检查本机独有的新代，防止安装旧视图造成回退。 */
  isSnapshotEntityGenerationStale(syncSpaceId: string, entity: {
    entityType: string; entitySyncId: string; generation: number
  }): boolean {
    const mapping = this.identities.findBySyncId(syncSpaceId, entity.entityType as SyncEntityType, entity.entitySyncId)
    return Boolean(mapping && entity.generation < mapping.generation)
  }

  /** 先处理删除与已失效代次。已被重建取代的旧数据无需读取附件，也不能写入字段历史。 */
  apply(operation: SyncOperationRecord): void {
    const project = this.projections.get(operation.entityType as SyncEntityType)
    if (!project) throw new SyncApplyDeferredError('Unsupported AI_HISTORY entity')
    if (operation.operationType === 'GLOBAL_DELETE') {
      this.applyDelete(operation)
      return
    }
    if (this.isObsoleteGeneration(operation)) return
    const merged = operation.actorIncarnationId === 'snapshot' ? operation : this.mergeOperationPayload(operation)
    project.call(this, operation, this.materializePayload(merged))
  }

  /** 单字段修改依赖已有会话行；只有 UPSERT 能创建会话。 */
  private applyConversation(operation: SyncOperationRecord, payload: Record<string, unknown>): void {
    const mapping = this.ensureOwnerMapping(operation)
    if (operation.operationType === 'FIELD_SET') {
      const field = text(payload.field)
      const column = field && CONVERSATION_COLUMNS.get(field)
      if (!column) throw new SyncApplyDeferredError('Unsupported Conversation FIELD_SET')
      const value = field === 'title' ? (text(payload.value) ?? 'New chat') : nullableText(payload.value)
      const result = this.database.prepare(`UPDATE llm_conversations SET ${column}=?,updated_at=? WHERE id=?`)
        .run(value, Date.now(), mapping.localId)
      if (!result.changes) throw new SyncApplyDeferredError('Missing conversation entity ' + operation.entitySyncId)
      return
    }
    if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('Conversation only supports UPSERT/FIELD_SET/delete')
    const articleId = this.optionalLocalId(operation.syncSpaceId, 'article', text(payload.articleSyncId))
    const conflict = ' ON CONFLICT(id) DO UPDATE SET title=excluded.title,provider_id=excluded.provider_id,model=excluded.model,' +
        'skill_id=excluded.skill_id,article_id=excluded.article_id,article_title=excluded.article_title,' +
        'article_link=excluded.article_link,updated_at=excluded.updated_at'
    this.database.prepare(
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
  private applyMessage(operation: SyncOperationRecord, payload: Record<string, unknown>): void {
    const mapping = this.ensureOwnerMapping(operation)
    if (operation.operationType === 'FIELD_SET') {
      if (payload.field !== 'historyActive') throw new SyncApplyDeferredError('Unsupported Message FIELD_SET')
      const result = this.database.prepare('UPDATE llm_messages SET history_active=?,updated_at=? WHERE id=?')
        .run(Number(payload.value === true), Date.now(), mapping.localId)
      if (!result.changes) throw new SyncApplyDeferredError('Missing message entity ' + operation.entitySyncId)
      return
    }
    if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('Message only supports UPSERT/FIELD_SET/delete')
    const conversationId = this.requireLocalId(operation.syncSpaceId, 'conversation', text(payload.conversationSyncId))
    this.database.prepare(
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
      payload.historyActive === false ? 0 : 1, nullableText(payload.webSearchStatus), nullableText(payload.webSearchQuery),
      nullableText(payload.webSearchProviderName), nullableNumber(payload.webSearchResultCount), nullableText(payload.webSearchErrorMessage),
      nullableNumber(payload.promptTokens), nullableNumber(payload.completionTokens), nullableNumber(payload.durationMs),
      payload.tokenUsageEstimated === true ? 1 : 0, nullableText(payload.finishReason),
      numberValue(payload.createdAt, Date.now()), numberValue(payload.updatedAt, Date.now())
    )
  }

  private applyToolCall(operation: SyncOperationRecord, payload: Record<string, unknown>): void {
    if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('ToolCall only supports UPSERT/delete')
    const mapping = this.ensureOwnerMapping(operation)
    const conversationId = this.requireLocalId(operation.syncSpaceId, 'conversation', text(payload.conversationSyncId))
    const assistantId = this.requireLocalId(operation.syncSpaceId, 'message', text(payload.assistantMessageSyncId))
    this.database.prepare(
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

  private applyContextRef(operation: SyncOperationRecord, payload: Record<string, unknown>): void {
    if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('ContextRef only supports UPSERT/delete')
    const mapping = this.ensureOwnerMapping(operation)
    const conversationId = this.requireLocalId(operation.syncSpaceId, 'conversation', text(payload.conversationSyncId))
    const assistantId = this.requireLocalId(operation.syncSpaceId, 'message', text(payload.assistantMessageSyncId))
    const articleId = this.optionalLocalId(operation.syncSpaceId, 'article', text(payload.articleSyncId))
    this.database.prepare(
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
      text(payload.contentSha256) ?? '', numberValue(payload.priority, 0), payload.includedInPrompt === true ? 1 : 0,
      payload.truncatedInPrompt === true ? 1 : 0, numberValue(payload.createdAt, Date.now())
    )
  }

  private applyEvidenceBlock(operation: SyncOperationRecord, payload: Record<string, unknown>): void {
    if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('EvidenceBlock only supports UPSERT/delete')
    const mapping = this.ensureOwnerMapping(operation)
    const contextId = this.requireLocalId(operation.syncSpaceId, 'context_ref', text(payload.contextRefSyncId))
    this.database.prepare(
      'INSERT INTO llm_evidence_blocks(id,context_ref_id,stable_locator_key,kind,ordinal,text_snapshot,normalized_sha256,' +
      'locator_json,schema_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
      'text_snapshot=excluded.text_snapshot,normalized_sha256=excluded.normalized_sha256,locator_json=excluded.locator_json'
    ).run(
      mapping.localId, contextId, text(payload.stableLocatorKey) ?? mapping.localId, text(payload.kind) ?? 'PARAGRAPH',
      numberValue(payload.ordinal, 0), text(payload.textSnapshot) ?? '', text(payload.normalizedSha256) ?? '',
      JSON.stringify(this.materializeLocator(operation.syncSpaceId, objectValue(payload.locator))),
      numberValue(payload.schemaVersion, 1), numberValue(payload.createdAt, Date.now())
    )
  }

  /** 证据引用必须先有目标行，引用正文可由附件阶段稍后补齐。 */
  private applyCitationRef(operation: SyncOperationRecord, payload: Record<string, unknown>): void {
    if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('CitationRef only supports UPSERT/delete')
    const mapping = this.ensureOwnerMapping(operation)
    const conversationId = this.requireLocalId(operation.syncSpaceId, 'conversation', text(payload.conversationSyncId))
    const assistantId = this.requireLocalId(operation.syncSpaceId, 'message', text(payload.assistantMessageSyncId))
    const contextId = this.requireLocalId(operation.syncSpaceId, 'context_ref', text(payload.contextRefSyncId))
    // 旧版本未声明目标类型时引用上下文；不能把未知实体类型重定向到上下文。
    const targetKind = payload.targetKind ?? 'CONTEXT_REF'
    if (targetKind !== 'CONTEXT_REF' && targetKind !== 'EVIDENCE_BLOCK') {
      throw new SyncApplyDeferredError('Unsupported citation target: ' + String(targetKind))
    }
    const evidenceId = targetKind === 'EVIDENCE_BLOCK'
      ? this.requireLocalId(operation.syncSpaceId, 'evidence_block', text(payload.evidenceBlockSyncId))
      : null
    this.database.prepare(
      'INSERT INTO llm_citation_refs(id,conversation_id,assistant_message_id,context_ref_id,evidence_block_id,target_kind,' +
      'protocol_id,display_order,quote_snapshot,source_url,locator_json,schema_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
      'ON CONFLICT(id) DO UPDATE SET protocol_id=excluded.protocol_id,display_order=excluded.display_order,' +
      'quote_snapshot=excluded.quote_snapshot,source_url=excluded.source_url,locator_json=excluded.locator_json'
    ).run(
      mapping.localId, conversationId, assistantId, contextId, evidenceId, targetKind,
      text(payload.protocolId) ?? mapping.localId, nullableNumber(payload.displayOrder), text(payload.quoteSnapshot) ?? '',
      nullableText(payload.sourceUrl),
      payload.locator == null ? null : JSON.stringify(this.materializeLocator(operation.syncSpaceId, objectValue(payload.locator))),
      numberValue(payload.schemaVersion, 1), numberValue(payload.createdAt, Date.now())
    )
  }

  private applyCitationAnnotation(operation: SyncOperationRecord, payload: Record<string, unknown>): void {
    if (operation.operationType !== 'UPSERT') throw new SyncApplyDeferredError('CitationAnnotation only supports UPSERT/delete')
    const mapping = this.ensureOwnerMapping(operation)
    const conversationId = this.requireLocalId(operation.syncSpaceId, 'conversation', text(payload.conversationSyncId))
    const assistantId = this.requireLocalId(operation.syncSpaceId, 'message', text(payload.assistantMessageSyncId))
    this.database.prepare(
      'INSERT INTO llm_citation_annotations(id,conversation_id,assistant_message_id,canonical_insertion_offset,occurrence_ordinal,' +
      'schema_version,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
      'canonical_insertion_offset=excluded.canonical_insertion_offset,occurrence_ordinal=excluded.occurrence_ordinal'
    ).run(
      mapping.localId, conversationId, assistantId, numberValue(payload.canonicalInsertionOffset, 0),
      numberValue(payload.occurrenceOrdinal, 0), numberValue(payload.schemaVersion, 1),
      numberValue(payload.createdAt, Date.now())
    )
  }

  /** 两端点不随重建变化；创建时间与位置共同决定排序，必须写回本代的字段胜者。 */
  private applyConversationArticle(operation: SyncOperationRecord, payload: Record<string, unknown>): void {
    if (operation.operationType !== 'RELATION_SET') throw new SyncApplyDeferredError('ConversationArticle requires RELATION_SET')
    const conversationId = this.requireLocalId(operation.syncSpaceId, 'conversation', text(payload.conversationSyncId))
    const articleId = this.requireLocalId(operation.syncSpaceId, 'article', text(payload.articleSyncId))
    const localRelationId = relationLocalId('conversation_article', conversationId, articleId)
    this.ensureOwnerMapping(operation, localRelationId)
    this.database.prepare(
      'INSERT INTO llm_conversation_articles(conversation_id,article_id,title,link,original_content,summary,position,created_at) ' +
      'VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(conversation_id,article_id) DO UPDATE SET ' +
      'title=excluded.title,link=excluded.link,original_content=excluded.original_content,summary=excluded.summary,' +
      'position=excluded.position,created_at=excluded.created_at'
    ).run(
      conversationId, articleId, text(payload.title) ?? '', nullableText(payload.link), text(payload.originalContent) ?? '',
      nullableText(payload.summary), numberValue(payload.position, 0), numberValue(payload.createdAt, Date.now())
    )
  }

  /** 引用关系以两个端点为主键，重建时唯一需要更新的业务字段是引用顺序。 */
  private applyCitationAnnotationRef(operation: SyncOperationRecord, payload: Record<string, unknown>): void {
    if (operation.operationType !== 'RELATION_SET') throw new SyncApplyDeferredError('CitationAnnotationRef requires RELATION_SET')
    const annotationId = this.requireLocalId(operation.syncSpaceId, 'citation_annotation', text(payload.annotationSyncId))
    const citationId = this.requireLocalId(operation.syncSpaceId, 'citation_ref', text(payload.citationRefSyncId))
    const localRelationId = relationLocalId('citation_annotation_ref', annotationId, citationId)
    this.ensureOwnerMapping(operation, localRelationId)
    this.database.prepare(
      'INSERT INTO llm_citation_annotation_refs(annotation_id,citation_ref_id,ref_ordinal) VALUES(?,?,?) ' +
      'ON CONFLICT(annotation_id,citation_ref_id) DO UPDATE SET ref_ordinal=excluded.ref_ordinal'
    ).run(annotationId, citationId, numberValue(payload.refOrdinal, 0))
  }

  /** 即使更高代先到，也保留删除来源并释放被删代次的附件引用。 */
  private applyDelete(operation: SyncOperationRecord): void {
    const { syncSpaceId, entityType, entitySyncId, entityGeneration: generation } = operation
    const token = SyncVersionToken.operation(operation.actorIncarnationId, operation.replicationLaneId, operation.sequence)
    this.state.recordTombstone({
      syncSpaceId, entityType, entitySyncId, generation, versionToken: token,
      sourceOperationId: operation.operationId
    })
    this.materializeTombstone({ syncSpaceId, entityType, entitySyncId, generation })
  }

  /** 先释放精确代次的附件，再按当前身份判断业务行及级联引用是否属于本次删除。 */
  materializeTombstone(input: { syncSpaceId: string; entityType: string; entitySyncId: string; generation: number }): void {
    const { syncSpaceId, entitySyncId, generation } = input
    const entityType = input.entityType as SyncEntityType
    this.blobs.removeOwnerReferences(syncSpaceId, 'AI_HISTORY', entityType, entitySyncId, generation)
    const mapping = this.identities.findBySyncId(syncSpaceId, entityType, entitySyncId)
    if (!mapping || mapping.generation > generation) return
    if (entityType === 'conversation_article') return this.deleteConversationArticleByRelationMapping(mapping.localId)
    if (entityType === 'citation_annotation_ref') return this.deleteAnnotationRefByRelationMapping(mapping.localId)
    const table = REQUIRED_AI_ENTITY_TABLES[entityType]
    if (!table) throw new SyncApplyDeferredError('Unsupported AI_HISTORY deletion: ' + entityType)
    if (entityType === 'conversation') this.removeCascadeBlobReferences(syncSpaceId, mapping.localId)
    if (entityType === 'message') this.removeMessageBlobReferences(syncSpaceId, mapping.localId)
    this.database.prepare(`DELETE FROM ${table} WHERE id=?`).run(mapping.localId)
  }

  /** 只合并当前实体同代可见历史；候选、胜者和业务行由外层应用事务一起提交。 */
  private mergeOperationPayload(operation: SyncOperationRecord): SyncOperationRecord {
    const { syncSpaceId, entityType, entitySyncId, entityGeneration } = operation
    const stored = this.state.iterateEntityFieldCandidates({
      syncSpaceId, entityType, entitySyncId, generation: entityGeneration
    })
    const { winners, pending } = mergePayloadVersions(this.mergeInputsForEntity(operation), stored)
    for (const candidate of pending) this.state.retainFieldCandidate(candidate)
    for (const winner of winners.values()) this.state.upsertFieldVersion(winner)

    // 小字段只投影本次指定的列，完整 UPSERT 则必须重放其它字段先前胜出的值。
    if (operation.operationType === 'FIELD_SET') {
      const payload = JSON.parse(operation.payloadJson) as Record<string, unknown>
      const value = JSON.parse(winners.get(String(payload.field))!.valueJson)
      return { ...operation, payloadJson: canonicalJsonValue({ ...payload, value }) }
    }
    const merged = Object.fromEntries([...winners].map(([field, winner]) => [field, JSON.parse(winner.valueJson)]))
    return { ...operation, payloadJson: canonicalJsonValue(merged) }
  }

  /** 远端操作只读取已应用历史；尚未纳入 Genesis 的本地修改按冻结的因果上下文参与合并。 */
  private mergeInputsForEntity(operation: SyncOperationRecord): SyncOperationRecord[] {
    const retained = this.runtime.listVisibleEntityOperations(operation)
    const local = this.runtime.listGenesisCandidatesForEntity(operation).map((row) => ({
      ...operation,
      operationId: operationId(operation.syncSpaceId, row.actorIncarnationId, row.replicationLaneId, row.sequence),
      actorIncarnationId: row.actorIncarnationId,
      replicationLaneId: row.replicationLaneId,
      sequence: row.sequence,
      logicalClock: row.sequence,
      operationType: row.mutationType,
      causalContextJson: row.causalContextJson,
      payloadJson: resolveLlmSyncPayloadReferences(this.identities, operation.syncSpaceId, row.payloadJson)
    }))
    return [...local, ...retained, operation]
  }

  private materializePayload(operation: SyncOperationRecord): Record<string, unknown> {
    const payload = JSON.parse(operation.payloadJson) as Record<string, unknown>
    const refs = syncPayloadBlobRefs(operation.payloadJson)
    for (const ref of refs) {
      // 快照及尾部由独立义务阶段读文件，业务写事务仅保存 metadata 与引用。
      const deferred = operation.operationId.startsWith('snapshot-materialize:') && isMetadataFirstAttachment(operation.entityType, ref.referenceKind)
      const bytes = deferred ? null : this.localBlobs?.readVerified(ref.manifest.hash) ?? null
      this.blobs.registerManifest(ref.manifest, bytes ? 'READY' : 'BLOB_MISSING')
      this.blobs.replaceOwnerReference(
        operation.syncSpaceId,
        operation.replicationLaneId,
        operation.entityType,
        operation.entitySyncId,
        operation.entityGeneration,
        ref.referenceKind,
        ref.manifest.hash
      )
      if (!bytes || bytes.byteLength !== ref.manifest.totalBytes) {
        this.blobs.markMissing(ref.manifest.hash)
        if (isMetadataFirstAttachment(operation.entityType, ref.referenceKind)) continue
        throw new SyncApplyDeferredError('BLOB_MISSING:' + ref.manifest.hash)
      }
      this.blobs.markReadyVerified(ref.manifest.hash, bytes.byteLength)
      payload[ref.field] = Buffer.from(bytes).toString('utf8')
    }
    return payload
  }

  private metadataFirstAttachment(entityType: string, referenceKind: string): boolean {
    return isMetadataFirstAttachment(entityType, referenceKind)
  }

  private ensureOwnerMapping(operation: SyncOperationRecord, preferredLocalId?: string): SyncIdentityMappingRecord {
    const entityType = operation.entityType as SyncEntityType
    const existing = this.identities.findBySyncId(operation.syncSpaceId, entityType, operation.entitySyncId)
    if (existing) {
      if (operation.entityGeneration < existing.generation) {
        throw new SyncApplyDeferredError('Stale ' + operation.entityType + ' generation')
      }
      if (operation.entityGeneration > existing.generation) {
        const updated = { ...existing, generation: operation.entityGeneration, updatedAt: Date.now() }
        this.identities.updateMappings([updated])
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
    this.identities.insertMapping(mapping)
    return mapping
  }

  /** 解析必需引用，映射或业务行尚未到达时交由 Inbox 延后应用。 */
  private requireLocalId(syncSpaceId: string, entityType: SyncEntityType, syncId: string | null): string {
    if (!syncId) throw new SyncApplyDeferredError('Missing ' + entityType + ' Sync ID dependency')
    const mapping = this.identities.findBySyncId(syncSpaceId, entityType, syncId)
    if (!mapping) throw new SyncApplyDeferredError('Missing ' + entityType + ' mapping ' + syncId)
    this.requireAiEntityRow(entityType, mapping.localId, syncId)
    return mapping.localId
  }

  /** 外键依赖必须指向真实业务行，不能只凭同步身份映射放行。 */
  private requireAiEntityRow(entityType: SyncEntityType, localId: string, syncId: string): void {
    const table = REQUIRED_AI_ENTITY_TABLES[entityType]
    if (table && !this.database.prepare(`SELECT 1 FROM ${table} WHERE id=? LIMIT 1`).get(localId)) {
      throw new SyncApplyDeferredError('Missing ' + entityType + ' entity ' + syncId)
    }
  }

  private optionalLocalId(syncSpaceId: string, entityType: SyncEntityType, syncId: string | null): string | null {
    if (!syncId) return null
    return this.identities.findBySyncId(syncSpaceId, entityType, syncId)?.localId ?? null
  }

  /** 跨作者允许重建先于删除到达。墓碑封住同代及以前，存活映射只排除严格更早的代次。 */
  private isObsoleteGeneration(operation: SyncOperationRecord): boolean {
    const { syncSpaceId, entityType, entitySyncId, entityGeneration } = operation
    return Boolean(this.database.prepare(`
      SELECT 1 FROM sync_entity_tombstone
      WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND generation>=?
      UNION ALL
      SELECT 1 FROM sync_identity_mapping
      WHERE sync_space_id=? AND entity_type=? AND sync_id=? AND generation>?
      LIMIT 1
    `).get(syncSpaceId, entityType, entitySyncId, entityGeneration, syncSpaceId, entityType, entitySyncId, entityGeneration))
  }

  private materializeLocator(syncSpaceId: string, locator: Record<string, unknown>): Record<string, unknown> {
    const result = { ...locator }
    const articleSyncId = text(result.articleSyncId)
    const toolCallSyncId = text(result.toolCallSyncId)
    delete result.articleSyncId
    delete result.toolCallSyncId
    if (articleSyncId) result.articleId = this.optionalLocalId(syncSpaceId, 'article', articleSyncId)
    if (toolCallSyncId) result.toolCallId = this.optionalLocalId(syncSpaceId, 'tool_call', toolCallSyncId)
    return result
  }

  private removeCascadeBlobReferences(syncSpaceId: string, conversationId: string): void {
    const messages = this.database.prepare('SELECT id FROM llm_messages WHERE conversation_id=?').all(conversationId) as unknown as Array<{ id: string }>
    for (const message of messages) this.removeMessageBlobReferences(syncSpaceId, message.id)
    const relations = this.database.prepare(
      'SELECT conversation_id,article_id FROM llm_conversation_articles WHERE conversation_id=?'
    ).all(conversationId) as unknown as Array<{ conversation_id: string; article_id: string }>
    for (const relation of relations) {
      this.removeMappedOwnerBlobReferences(
        syncSpaceId,
        'conversation_article',
        relationLocalId('conversation_article', relation.conversation_id, relation.article_id)
      )
    }
  }

  private removeMessageBlobReferences(syncSpaceId: string, messageId: string): void {
    const toolCalls = this.database.prepare('SELECT id FROM llm_tool_calls WHERE assistant_message_id=?').all(messageId) as unknown as Array<{ id: string }>
    for (const row of toolCalls) this.removeMappedOwnerBlobReferences(syncSpaceId, 'tool_call', row.id)
    const contexts = this.database.prepare('SELECT id FROM llm_context_refs WHERE assistant_message_id=?').all(messageId) as unknown as Array<{ id: string }>
    for (const row of contexts) {
      this.removeMappedOwnerBlobReferences(syncSpaceId, 'context_ref', row.id)
      const evidence = this.database.prepare('SELECT id FROM llm_evidence_blocks WHERE context_ref_id=?').all(row.id) as unknown as Array<{ id: string }>
      for (const item of evidence) this.removeMappedOwnerBlobReferences(syncSpaceId, 'evidence_block', item.id)
    }
  }

  private removeMappedOwnerBlobReferences(syncSpaceId: string, entityType: SyncEntityType, localId: string): void {
    const mapping = this.identities.findByLocalId(syncSpaceId, entityType, localId)
    if (!mapping) return
    this.blobs.removeOwnerReferences(syncSpaceId, 'AI_HISTORY', entityType, mapping.syncId, mapping.generation)
  }

  private deleteConversationArticleByRelationMapping(relationLocalIdValue: string): void {
    const rows = this.database.prepare('SELECT conversation_id,article_id FROM llm_conversation_articles').all() as unknown as Array<{
      conversation_id: string
      article_id: string
    }>
    for (const row of rows) {
      if (relationLocalId('conversation_article', row.conversation_id, row.article_id) === relationLocalIdValue) {
        this.database.prepare('DELETE FROM llm_conversation_articles WHERE conversation_id=? AND article_id=?')
          .run(row.conversation_id, row.article_id)
        return
      }
    }
  }

  private deleteAnnotationRefByRelationMapping(relationLocalIdValue: string): void {
    const rows = this.database.prepare('SELECT annotation_id,citation_ref_id FROM llm_citation_annotation_refs').all() as unknown as Array<{
      annotation_id: string
      citation_ref_id: string
    }>
    for (const row of rows) {
      if (relationLocalId('citation_annotation_ref', row.annotation_id, row.citation_ref_id) === relationLocalIdValue) {
        this.database.prepare('DELETE FROM llm_citation_annotation_refs WHERE annotation_id=? AND citation_ref_id=?')
          .run(row.annotation_id, row.citation_ref_id)
        return
      }
    }
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function nullableText(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function isMetadataFirstAttachment(entityType: string, referenceKind: string): boolean {
  switch (entityType) {
    case 'context_ref':
      return referenceKind === 'context_snapshot' || referenceKind === 'context_prompt_snapshot'
    case 'evidence_block':
      return referenceKind === 'evidence_text'
    case 'citation_ref':
      return referenceKind === 'citation_quote'
    default:
      return false
  }
}

function numberValue(value: unknown, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function nullableNumber(value: unknown): number | null {
  if (value == null) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}
