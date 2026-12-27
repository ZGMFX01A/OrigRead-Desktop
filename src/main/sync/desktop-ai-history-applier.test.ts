import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { utf8TextBlobRef } from './sync-blob-payload'
import { DesktopDatabase } from '../database/database'
import { LlmChatRepository } from '../llm/chat-repository'
import { DesktopSyncAliasResolver } from './sync-alias-protocol'
import { SyncSnapshotBodies } from './sync-snapshot-bodies'
import { DesktopAiHistoryApplier } from './desktop-ai-history-applier'
import { MemorySecretStore } from '../security/secret-store'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { makeAuth } from './server/server-auth-fixture'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { SyncApplyCoordinator, SyncApplyDeferredError } from './sync-apply-coordinator'
import { SyncIdentityRepository } from './sync-identity-repository'
import {
  canonicalJson, operationId as buildOperationId, operationSigningDigest, operationSigningMaterial, sha256Hex
} from './sync-operation-canonicalizer'
import { toSyncOperationEnvelope } from '../../shared/sync-protocol'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { SyncVersionToken } from './sync-version-token'
import type { SyncEntityType } from '../../shared/sync-identity'
import type { SyncOperationRecord, SyncOutboxRecord } from '../../shared/sync-runtime'
import type { LlmContextRefRecord } from '../../shared/llm-chat'

/** 同空间的无关历史持续存在时，字段合并仍只读目标实体与代次。 */
const UNRELATED_RECORD_COUNT = 64

/** 构造与同一作者、域、序列对应的操作 ID。 */
function operation(overrides: Partial<SyncOperationRecord> = {}): SyncOperationRecord {
  const syncSpaceId = overrides.syncSpaceId ?? 'space'
  const actorIncarnationId = overrides.actorIncarnationId ?? 'actor'
  const replicationLaneId = overrides.replicationLaneId ?? 'AI_HISTORY'
  const sequence = overrides.sequence ?? 1
  return {
    syncSpaceId,
    authorDeviceId: 'device-remote',
    actorIncarnationId,
    replicationLaneId,
    sequence,
    logicalClock: sequence,
    causalContextJson: '{}',
    dependencyDotsJson: '[]',
    entityType: 'conversation',
    entitySyncId: 'conversation-sync',
    entityGeneration: 0,
    operationType: 'UPSERT',
    payloadSchemaVersion: 1,
    payloadJson: '{}',
    schemaVersion: 1,
    authGrantId: null,
    authEpoch: null,
    createdWallClock: sequence,
    payloadHash: '',
    signingDigest: '',
    authorSignature: null,
    buildStatus: 'SIGNED',
    createdAt: sequence,
    updatedAt: sequence,
    ...overrides,
    operationId: overrides.operationId ?? buildOperationId({ syncSpaceId, actorIncarnationId, replicationLaneId, sequence })
  }
}

/** 生成尚未纳入 Genesis 的本地候选。 */
function outbox(overrides: Partial<SyncOutboxRecord> = {}): SyncOutboxRecord {
  const actorIncarnationId = overrides.actorIncarnationId ?? 'local-actor'
  const sequence = overrides.sequence ?? 1
  return {
    outboxId: `${actorIncarnationId}:AI_HISTORY:${sequence}`,
    syncSpaceId: 'space',
    actorIncarnationId,
    replicationLaneId: 'AI_HISTORY',
    sequence,
    entityType: 'conversation',
    entitySyncId: 'conversation-sync',
    entityGeneration: 0,
    mutationType: 'UPSERT',
    payloadSchemaVersion: 1,
    payloadJson: '{}',
    causalContextJson: '{}',
    observedEntityVersionJson: null,
    status: 'PENDING_BUILD',
    createdAt: sequence,
    updatedAt: sequence,
    genesisIncludedAt: null,
    ...overrides
  }
}

/** 所有用例使用独立内存库，在同一个空间内验证关联约束。 */
function mapping(entityType: SyncEntityType, localId: string, syncId: string) {
  return { syncSpaceId: 'space', entityType, localId, syncId, canonicalKey: null, generation: 0, createdAt: 1, updatedAt: 1 }
}

/** 字段修改已经观察到创建操作；即使网络先交付修改，因果顺序也不依赖作者名排序。 */
function afterCreation(actorIncarnationId: string) {
  return JSON.stringify({ schemaVersion: 1, lanes: [
    { replicationLaneId: 'AI_HISTORY', actors: [{ actorIncarnationId, prefix: 1 }] }
  ] })
}

/** 每条投影路径使用真实 SQLite 约束和同库事务，引用正文场景另接入真实文件库。 */
function projectionFixture(blobs?: DesktopSyncLocalBlobStore) {
  const database = new DesktopDatabase(':memory:')
  const runtime = new SyncRuntimeRepository(database.connection)
  const state = new SyncStateRepository(database.connection)
  const identities = new SyncIdentityRepository(database.connection)
  const repository = new LlmChatRepository(database.connection)
  const applier = new DesktopAiHistoryApplier({
    database: database.connection, state, runtime, identities, blobs: new DesktopSyncBlobStateService(database.connection)
  }, new SyncSnapshotBodies(database.connection, blobs))
  return { database, runtime, state, identities, repository, applier }
}

/** 用真实的稳定前缀覆盖三位作者，让旧附件场景经过正常授权判断。 */
function stableAuthors(runtime: SyncRuntimeRepository, state: SyncStateRepository) {
  const keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const owner = { syncSpaceId: 'space', authEpoch: 0, authorDeviceId: 'owner', ownerDeviceId: 'owner' }
  state.registerPeer({ syncSpaceId: 'space', deviceId: 'owner', status: 'ACTIVE',
    publicKeySpkiBase64: keys.publicKeySpkiBase64('owner'), authEpoch: 0, updatedAt: 1 })
  const root = makeAuth(keys, { ...owner, objectType: 'SPACE_ROOT', payload: {} })
  const grants = ['new', 'delete', 'old'].map((actor, index) => makeAuth(keys, {
    ...owner, objectType: 'MEMBER_GRANT', targetDeviceId: 'device-' + actor, authSequence: index + 1,
    payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('device-' + actor) }
  }))
  const proof = makeAuth(keys, { ...owner, objectType: 'AUTH_STABILITY_CHECKPOINT', authSequence: grants.length + 1,
    payload: { acceptedPrefixByActorLane: { AI_HISTORY: { new: 1, delete: 1, old: 2 } } } })
  new DesktopAuthLedgerService(runtime, state).append('space', [root, ...grants, proof])
  return keys
}

/** 让每个操作携带该作者的真实签名及 grant，通过和网络收件一致的入口。 */
function signedHistory(row: SyncOperationRecord, runtime: SyncRuntimeRepository, keys: DesktopSyncDeviceSigningKeyStore) {
  const authorDeviceId = 'device-' + row.actorIncarnationId
  const { authEpoch, authGrantId } = runtime.findActiveGrant(row.syncSpaceId, authorDeviceId)!
  const payloadJson = canonicalJson(row.payloadJson)
  const record = { ...row, authorDeviceId, authEpoch, authGrantId, payloadJson, payloadHash: sha256Hex(payloadJson) }
  const signed = { ...record, signingDigest: operationSigningDigest(record) }
  return toSyncOperationEnvelope(signed, keys.signBase64(authorDeviceId, operationSigningMaterial(signed)))
}

/** 引用依赖会话、回答和上下文；证据块与引用正文由用例分别交付。 */
function prepareCitationContext(repository: LlmChatRepository, identities: SyncIdentityRepository): void {
  const conversation = repository.createConversation({ id: 'citation-conversation', now: 10 })
  const assistant = repository.appendMessage(conversation.id, {
    id: 'citation-assistant', role: 'ASSISTANT', content: 'Supported answer', now: 20
  })
  const context: LlmContextRefRecord = {
    id: 'citation-context', conversationId: conversation.id, assistantMessageId: assistant.id,
    contextId: 'article-context', type: 'MANUAL', title: null, sourceId: null, articleId: null,
    sourceUrl: null, contentSnapshot: 'Saved context', promptContentSnapshot: null, contentSha256: '',
    priority: 0, includedInPrompt: false, truncatedInPrompt: false, createdAt: 30
  }
  repository.replaceContextRefsForAssistant(assistant.id, [context])
  identities.insertMapping(mapping('conversation', conversation.id, 'citation-conversation-sync'))
  identities.insertMapping(mapping('message', assistant.id, 'citation-message-sync'))
  identities.insertMapping(mapping('context_ref', context.id, 'citation-context-sync'))
}

describe('Desktop AI history projection', () => {
  it('defers a mapped message update until its row exists and preserves same-value updates', () => {
    const { database, runtime, state, identities, repository, applier } = projectionFixture()
    const conversation = repository.createConversation({ id: 'conversation-local', now: 10 })
    identities.insertMapping(mapping('conversation', 'conversation-pending-local', 'pending-conversation-sync'))
    identities.insertMapping(mapping('conversation', conversation.id, 'conversation-sync'))
    identities.insertMapping(mapping('message', 'message-local', 'message-sync'))
    const conversationFieldSet = operation({
      entityType: 'conversation', entitySyncId: 'pending-conversation-sync', operationType: 'FIELD_SET',
      causalContextJson: afterCreation('conversation-upsert-actor'),
      payloadJson: JSON.stringify({ field: 'title', value: 'Renamed after arrival' })
    })
    const fieldSet = operation({
      entityType: 'message', entitySyncId: 'message-sync', operationType: 'FIELD_SET',
      actorIncarnationId: 'message-editor', causalContextJson: afterCreation('upsert-actor'),
      payloadJson: JSON.stringify({ field: 'historyActive', value: false })
    })
    try {
      expect(() => runtime.transaction(() => applier.apply(conversationFieldSet))).toThrow(SyncApplyDeferredError)
      runtime.transaction(() => applier.apply(operation({
        actorIncarnationId: 'conversation-upsert-actor', entityType: 'conversation',
        entitySyncId: 'pending-conversation-sync', operationType: 'UPSERT', payloadJson: '{"title":"Original"}'
      })))
      runtime.transaction(() => applier.apply(conversationFieldSet))
      runtime.transaction(() => applier.apply(conversationFieldSet))
      expect(repository.getConversation('conversation-pending-local')?.title).toBe('Renamed after arrival')

      expect(() => runtime.transaction(() => applier.apply(fieldSet))).toThrow(SyncApplyDeferredError)
      expect(state.fields.find({
        syncSpaceId: 'space', entityType: 'message', entitySyncId: 'message-sync', fieldId: 'historyActive'
      })).toBeNull()

      runtime.transaction(() => applier.apply(operation({
        actorIncarnationId: 'upsert-actor', entityType: 'message', entitySyncId: 'message-sync', operationType: 'UPSERT',
        payloadJson: JSON.stringify({ conversationSyncId: 'conversation-sync', role: 'ASSISTANT', content: 'Answer', historyActive: true })
      })))
      runtime.transaction(() => applier.apply(fieldSet))
      expect(repository.getMessage('message-local')?.historyActive).toBe(false)
      expect(() => runtime.transaction(() => applier.apply(fieldSet))).not.toThrow()

      repository.deleteConversation(conversation.id)
      expect(() => runtime.transaction(() => applier.apply(fieldSet))).toThrow(SyncApplyDeferredError)
    } finally {
      database.close()
    }
  })

  it('defers an evidence citation until the required evidence row arrives', () => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-citation-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const { database, runtime, identities, repository, applier } = projectionFixture(new DesktopSyncLocalBlobStore(root))
    prepareCitationContext(repository, identities)
    const quote = utf8TextBlobRef('Saved context', {
      field: 'quoteSnapshot', referenceKind: 'citation_quote', durability: 'SYNC_DURABLE'
    })
    const citation = operation({
      entityType: 'citation_ref', entitySyncId: 'citation-sync', operationType: 'UPSERT',
      payloadJson: JSON.stringify({
        conversationSyncId: 'citation-conversation-sync', assistantMessageSyncId: 'citation-message-sync',
        contextRefSyncId: 'citation-context-sync', evidenceBlockSyncId: 'not-yet-arrived',
        targetKind: 'EVIDENCE_BLOCK', protocolId: 'E1', blobRefs: [quote]
      })
    })
    try {
      expect(() => runtime.transaction(() => applier.apply(citation))).toThrow(SyncApplyDeferredError)
      expect(identities.findBySyncId('space', 'citation_ref', 'citation-sync')).toBeNull()
      expect(database.connection.prepare('SELECT id FROM llm_citation_refs').all()).toEqual([])

      identities.insertMapping(mapping('evidence_block', 'evidence-local', 'not-yet-arrived'))
      expect(() => runtime.transaction(() => applier.apply(citation))).toThrow(SyncApplyDeferredError)
      runtime.transaction(() => applier.apply(operation({
        actorIncarnationId: 'evidence-actor', entityType: 'evidence_block', entitySyncId: 'not-yet-arrived',
        payloadJson: JSON.stringify({
          contextRefSyncId: 'citation-context-sync', stableLocatorKey: 'paragraph:0', kind: 'PARAGRAPH',
          ordinal: 0, textSnapshot: 'Saved context', normalizedSha256: quote.manifest.hash, locator: {}
        })
      })))
      runtime.transaction(() => applier.apply(citation))
      runtime.transaction(() => applier.apply(citation))
      expect(database.connection.prepare('SELECT target_kind,evidence_block_id,quote_snapshot FROM llm_citation_refs').get())
        .toEqual({ target_kind: 'EVIDENCE_BLOCK', evidence_block_id: 'evidence-local', quote_snapshot: '' })
      // 元数据先到并不意味着正文已就绪；由正式附件到达回调补齐引用。
      applier.bodies.persistFetchedBlob({ space: 'space', type: 'citation_ref', id: 'citation-sync',
        generation: 0, kind: 'citation_quote', hash: quote.manifest.hash }, Buffer.from('Saved context'))
      expect(database.connection.prepare('SELECT quote_snapshot FROM llm_citation_refs').get())
        .toEqual({ quote_snapshot: 'Saved context' })

    } finally {
      database.close()
    }
  })

  it.each([
    ['conversation', 'citation-conversation-sync'], ['message', 'citation-message-sync'],
    ['context_ref', 'citation-context-sync'], ['evidence_block', 'evidence']
  ])('删除 %s 时按外键级联释放证据与引文，不能遗留已无持有者的正文义务', (entityType, entitySyncId) => {
    const { database, runtime, identities, repository, applier } = projectionFixture()
    try {
      prepareCitationContext(repository, identities)
      const evidence = utf8TextBlobRef('source', {
        field: 'textSnapshot', referenceKind: 'evidence_text', durability: 'SYNC_DURABLE'
      })
      const quote = utf8TextBlobRef('quote', {
        field: 'quoteSnapshot', referenceKind: 'citation_quote', durability: 'SYNC_DURABLE'
      })
      runtime.transaction(() => applier.apply(operation({
        entityType: 'evidence_block', entitySyncId: 'evidence',
        payloadJson: JSON.stringify({ contextRefSyncId: 'citation-context-sync', blobRefs: [evidence] })
      })))
      runtime.transaction(() => applier.apply(operation({
        actorIncarnationId: 'citations', entityType: 'citation_ref', entitySyncId: 'citation',
        payloadJson: JSON.stringify({ conversationSyncId: 'citation-conversation-sync',
          assistantMessageSyncId: 'citation-message-sync', contextRefSyncId: 'citation-context-sync',
          targetKind: 'EVIDENCE_BLOCK', evidenceBlockSyncId: 'evidence', blobRefs: [quote] })
      })))
      const references = database.connection.prepare('SELECT hash FROM sync_blob_reference')
      expect(references.all()).toHaveLength(2)
      runtime.transaction(() => applier.apply(operation({
        actorIncarnationId: 'delete', operationType: 'GLOBAL_DELETE', entityType, entitySyncId
      })))
      expect(database.connection.prepare('SELECT id FROM llm_citation_refs').all()).toEqual([])
      expect(references.all()).toEqual([])
      applier.bodies.requireComplete('space', 'after-cascade')
    } finally { database.close() }
  })

  it.each([0, 2])('收到一代删除时仅清理被覆盖业务行持有的附件，当前代次：%s', entityGeneration => {
    const { database, runtime, identities, repository, applier } = projectionFixture()
    try {
      prepareCitationContext(repository, identities)
      const owner = { entityType: 'evidence_block', entitySyncId: 'evidence' }
      const evidence = utf8TextBlobRef('source', {
        field: 'textSnapshot', referenceKind: 'evidence_text', durability: 'SYNC_DURABLE'
      })
      runtime.transaction(() => applier.apply(operation({
        ...owner, entityGeneration, payloadJson: JSON.stringify({ contextRefSyncId: 'citation-context-sync', blobRefs: [evidence] })
      })))
      const refs = database.connection.prepare('SELECT owner_entity_generation FROM sync_blob_reference')
      const before = [{ owner_entity_generation: entityGeneration }]
      expect(refs.all()).toEqual(before)
      runtime.transaction(() => applier.apply(operation({
        ...owner, actorIncarnationId: 'delete', operationType: 'GLOBAL_DELETE', entityGeneration: 1
      })))
      expect(refs.all()).toEqual(entityGeneration === 0 ? [] : before)
      expect(database.connection.prepare('SELECT id FROM llm_evidence_blocks').all()).toHaveLength(entityGeneration === 0 ? 0 : 1)
      if (entityGeneration === 0) applier.bodies.requireComplete('space', 'after-delete')
    } finally { database.close() }
  })

  it('历史文章引用不能借用其他代次或其他账户的别名行', () => {
    const { database, runtime, identities, repository, state, applier } = projectionFixture()
    try {
      const db = database.connection
      const conversation = repository.createConversation({ id: 'chat' })
      identities.insertMapping(mapping('conversation', conversation.id, 'conversation-sync'))
      identities.insertMapping({ ...mapping('article', 'local', 'a'), generation: 2 })
      db.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
        VALUES('reader-feed',1,'1$origread_app_default_group','Feed','https://example.org/feed','rss',1,1);
        INSERT INTO articles(id,account_id,feed_id,title,created_at,updated_at) VALUES('local',1,'reader-feed','Title',1,1)`)
      const aliases = new DesktopSyncAliasResolver(db, state)
      aliases.applyEdge('space', { targetEntityType: 'article', leftSyncId: 'a', leftGeneration: 2,
        rightSyncId: 'b', rightGeneration: 2 })
      const link = operation({ entityType: 'conversation_article', entitySyncId: 'relation', operationType: 'RELATION_SET',
        payloadJson: JSON.stringify({ conversationSyncId: 'conversation-sync', articleSyncId: 'b' }) })
      const attach = () => runtime.transaction(() => applier.apply(link))
      // 真实文章的账户尚未加入该空间，即使同代也不能借用。
      expect(attach).toThrow('Missing article mapping b')
      runtime.upsertBinding({ localAccountId: 1, syncSpaceId: 'space', lifecycleState: 'ACTIVE',
        genesisSessionId: null, createdAt: 1, updatedAt: 1 })
      const direct = identities.findBySyncId('space', 'article', 'a')!
      identities.updateMappings([{ ...direct, generation: 3 }])
      expect(attach).toThrow('Missing article mapping b')
      identities.updateMappings([direct])
      attach()
      expect(db.prepare('SELECT article_id FROM llm_conversation_articles').get()).toEqual({ article_id: 'local' })
    } finally { database.close() }
  })

  it.each(['context_snapshot', 'context_prompt_snapshot'])('拒绝 %s 跨列回填，正确配对可分别写入正文与提示', kind => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-context-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const files = new DesktopSyncLocalBlobStore(root)
    const { database, runtime, identities, repository, applier } = projectionFixture(files)
    try {
      prepareCitationContext(repository, identities)
      const content = utf8TextBlobRef('original', {
        field: 'contentSnapshot', referenceKind: 'context_snapshot', durability: 'SYNC_DURABLE'
      })
      const prompt = utf8TextBlobRef('shortened', {
        field: 'promptContentSnapshot', referenceKind: 'context_prompt_snapshot', durability: 'SYNC_DURABLE'
      })
      files.putUtf8Text(content, 'original')
      files.putUtf8Text(prompt, 'shortened')
      const owner = { entityType: 'context_ref', entitySyncId: 'citation-context-sync' }
      const target = { conversationSyncId: 'citation-conversation-sync', assistantMessageSyncId: 'citation-message-sync' }
      const bad = kind === content.referenceKind ? { ...content, field: prompt.field } : { ...prompt, field: content.field }
      const fields = { ...target, blobRefs: [bad] }
      const invalid = operation({ ...owner, payloadJson: JSON.stringify(fields) })
      expect(() => runtime.transaction(() => applier.apply(invalid))).toThrow('AI_HISTORY_BLOB_FIELD_MISMATCH')
      expect(() => runtime.transaction(() => applier.materializeSnapshotEntity('space', { ...owner, fields })))
        .toThrow('AI_HISTORY_BLOB_FIELD_MISMATCH')
      const wrapped = operation({ ...owner, payloadJson: JSON.stringify({ fields, blobRefs: [content, prompt] }) })
      expect(() => runtime.transaction(() => applier.apply(wrapped))).toThrow('AI_HISTORY_BLOB_FIELD_MISMATCH')
      expect(database.connection.prepare('SELECT hash FROM sync_blob_reference').all()).toEqual([])
      // 旧版入组载荷外层为传输索引，内层才是作者承诺的字段，必须能原样合并。
      const values = { ...target, blobRefs: [content, prompt] }
      const payloadJson = JSON.stringify(kind === content.referenceKind ? { fields: values, blobRefs: values.blobRefs } : values)
      runtime.transaction(() => applier.apply(operation({ ...owner, payloadJson })))
      expect(database.connection.prepare('SELECT content_snapshot,prompt_content_snapshot FROM llm_context_refs').get())
        .toEqual({ content_snapshot: 'original', prompt_content_snapshot: 'shortened' })
    } finally { database.close() }
  })

  it('allows a context citation without an evidence block', () => {
    const { database, runtime, identities, repository, applier } = projectionFixture()
    try {
      prepareCitationContext(repository, identities)
      runtime.transaction(() => applier.apply(operation({
        actorIncarnationId: 'context-citation-actor',
        entityType: 'citation_ref', entitySyncId: 'context-citation-sync', operationType: 'UPSERT',
        payloadJson: JSON.stringify({
          conversationSyncId: 'citation-conversation-sync', assistantMessageSyncId: 'citation-message-sync',
          contextRefSyncId: 'citation-context-sync', targetKind: 'CONTEXT_REF', protocolId: 'E2',
          quoteSnapshot: 'Saved context'
        })
      })))
      expect(database.connection.prepare(`
        SELECT target_kind,evidence_block_id FROM llm_citation_refs WHERE protocol_id='E2'
      `).get())
        .toEqual({ target_kind: 'CONTEXT_REF', evidence_block_id: null })
    } finally {
      database.close()
    }
  })

  it('merges scoped retained and Genesis candidates without loading unrelated AI history', () => {
    const { database, runtime, state, identities, repository, applier } = projectionFixture()
    const conversation = repository.createConversation({ id: 'scoped-conversation', now: 10 })
    identities.insertMapping(mapping('conversation', conversation.id, 'conversation-sync'))
    const scope = {
      syncSpaceId: 'space', entityType: 'conversation', entitySyncId: 'conversation-sync', entityGeneration: 0
    }
    const retained = operation({
      actorIncarnationId: 'peer-history', entityType: 'conversation', entitySyncId: 'conversation-sync',
      payloadJson: JSON.stringify({ title: 'Retained title' })
    })
    const genesis = outbox({
      actorIncarnationId: 'local-history', entityType: 'conversation', entitySyncId: 'conversation-sync',
      payloadJson: JSON.stringify({ title: 'Genesis title' })
    })
    try {
      runtime.insertOperationIgnore(retained)
      runtime.outbox.insertOutbox(genesis)
      for (let index = 0; index < UNRELATED_RECORD_COUNT; index += 1) {
        runtime.insertOperationIgnore(operation({
          actorIncarnationId: `unrelated-${index}`, entityType: 'message', entitySyncId: `message-${index}`
        }))
        runtime.outbox.insertOutbox(outbox({
          actorIncarnationId: `unrelated-local-${index}`, entityType: 'message', entitySyncId: `message-${index}`
        }))
        state.fields.retain({
          ...scope, entityType: 'message', entitySyncId: `message-${index}`, fieldId: 'historyActive',
          versionToken: `OPERATION_V1|unrelated-${index}|AI_HISTORY|1`, sourceOperationId: null,
          valueJson: 'false', updatedAt: index
        })
      }
      expect(runtime.listVisibleEntityOperations(scope).map((row) => row.operationId)).toEqual([retained.operationId])
      expect(runtime.outbox.listGenesisCandidatesForEntity(scope).map((row) => row.outboxId)).toEqual([genesis.outboxId])

      const latest = operation({
        actorIncarnationId: 'peer-history', sequence: 2, entityType: 'conversation', entitySyncId: 'conversation-sync',
        operationType: 'FIELD_SET', payloadJson: JSON.stringify({ field: 'title', value: 'Current title' }),
        causalContextJson: JSON.stringify({ schemaVersion: 1, lanes: [{ replicationLaneId: 'AI_HISTORY', actors: [
          { actorIncarnationId: 'local-history', prefix: 1 }, { actorIncarnationId: 'peer-history', prefix: 1 }
        ] }] })
      })
      runtime.transaction(() => applier.apply(latest))
      expect(repository.getConversation(conversation.id)?.title).toBe('Current title')
      expect(state.fields.find({
        syncSpaceId: 'space', entityType: 'conversation', entitySyncId: 'conversation-sync', fieldId: 'title'
      })?.versionToken)
        .toBe(SyncVersionToken.operation('peer-history', 'AI_HISTORY', 2))
    } finally {
      database.close()
    }
  })

  it('replays retained winners and preserves both revocable sources and GC-cleared metadata', () => {
    const { database, runtime, state, identities, repository, applier } = projectionFixture()
    const creation = operation({ payloadJson: JSON.stringify({ title: 'Original', model: 'Old model' }) })
    const title = operation({
      actorIncarnationId: 'editor', operationType: 'FIELD_SET', causalContextJson: afterCreation('actor'),
      payloadJson: JSON.stringify({ field: 'title', value: 'Edited' })
    })
    const clear = operation({
      actorIncarnationId: 'editor', sequence: 2, operationType: 'FIELD_SET', causalContextJson: afterCreation('actor'),
      payloadJson: JSON.stringify({ field: 'model', value: null })
    })
    try {
      // 稳定 GC 会清除来源 ID，但保留令牌和因果向量；尚可撤销的其它字段必须保留各自的来源 ID。
      state.fields.retain({
        syncSpaceId: 'space', entityType: 'conversation', entitySyncId: 'conversation-sync', entityGeneration: 0,
        fieldId: 'providerId', versionToken: SyncVersionToken.operation('stable', 'AI_HISTORY', 1),
        sourceOperationId: null, valueJson: '"preserved"', causalContextJson: afterCreation('actor'),
        logicalClock: 1, updatedAt: 1
      })
      for (const record of [creation, title, clear, creation]) runtime.transaction(() => applier.apply(record))
      const localId = identities.findBySyncId('space', 'conversation', 'conversation-sync')!.localId
      expect(repository.getConversation(localId)).toMatchObject({ title: 'Edited', model: null, providerId: 'preserved' })
      expect(state.fields.find({
        syncSpaceId: 'space', entityType: 'conversation', entitySyncId: 'conversation-sync', fieldId: 'providerId'
      })).toMatchObject({
        sourceOperationId: null, causalContextJson: afterCreation('actor'), logicalClock: 1
      })
      expect(state.fields.bySources('space', [title.operationId])).toMatchObject([{
        fieldId: 'title', valueJson: '"Edited"', causalContextJson: title.causalContextJson, logicalClock: title.logicalClock
      }])
      expect(state.fields.bySources('space', [clear.operationId])).toMatchObject([{
        fieldId: 'model', valueJson: 'null', causalContextJson: clear.causalContextJson, logicalClock: clear.logicalClock
      }])
    } finally {
      database.close()
    }
  })

  it('excludes pending, revoked, rejected and other-generation operations in the entity query', () => {
    const database = new DesktopDatabase(':memory:')
    const runtime = new SyncRuntimeRepository(database.connection)
    const state = new SyncStateRepository(database.connection)
    const pending = operation({ actorIncarnationId: 'pending' })
    const applied = operation({ actorIncarnationId: 'applied' })
    const local = operation({ actorIncarnationId: 'local' })
    const rejected = operation({ actorIncarnationId: 'rejected', buildStatus: 'REJECTED' })
    const stale = operation({ actorIncarnationId: 'stale', entityGeneration: 1 })
    try {
      for (const row of [pending, applied, local, rejected, stale]) runtime.insertOperationIgnore(row)
      for (const row of [pending, applied]) state.insertInbox(row, JSON.stringify(row))
      state.markApplied(applied.operationId)
      expect(runtime.listVisibleEntityOperations(local).map(row => row.operationId))
        .toEqual([applied.operationId, local.operationId])
      state.markRevoked(applied.operationId)
      expect(runtime.listVisibleEntityOperations(local).map(row => row.operationId)).toEqual([local.operationId])
    } finally {
      database.close()
    }
  })

  it('keeps a removed relation tombstoned while a newer generation survives replay', () => {
    const { database, runtime, identities, repository, applier } = projectionFixture()
    const conversation = repository.createConversation({ id: 'relation-conversation', now: 10 })
    identities.insertMapping(mapping('conversation', conversation.id, 'conversation-sync'))
    identities.insertMapping(mapping('article', 'article-local', 'article-sync'))
    const old = operation({
      entityType: 'conversation_article', entitySyncId: 'relation-sync', entityGeneration: 0,
      operationType: 'RELATION_SET', payloadJson: JSON.stringify({
        conversationSyncId: 'conversation-sync', articleSyncId: 'article-sync', title: 'Old', originalContent: 'Old body'
      })
    })
    const deletion = operation({
      entityType: 'conversation_article', entitySyncId: 'relation-sync', sequence: 2,
      operationType: 'GLOBAL_DELETE', payloadJson: '{"deleted":true}'
    })
    const recreated = operation({
      actorIncarnationId: 'new-relation-actor', entityType: 'conversation_article', entitySyncId: 'relation-sync',
      entityGeneration: 1, operationType: 'RELATION_SET', payloadJson: JSON.stringify({
        conversationSyncId: 'conversation-sync', articleSyncId: 'article-sync', title: 'New', originalContent: 'New body'
      })
    })
    try {
      runtime.transaction(() => applier.apply(old))
      expect(repository.getConversationArticles(conversation.id)).toMatchObject([{ title: 'Old' }])
      runtime.transaction(() => applier.apply(deletion))
      runtime.transaction(() => applier.apply(old))
      expect(repository.getConversationArticles(conversation.id)).toEqual([])

      for (const op of [recreated, deletion, old, recreated]) runtime.transaction(() => applier.apply(op))
      expect(identities.findBySyncId('space', 'conversation_article', 'relation-sync')?.generation).toBe(1)
      expect(database.connection.prepare('SELECT title,original_content FROM llm_conversation_articles').get())
        .toEqual({ title: 'New', original_content: 'New body' })
      expect(database.connection.prepare(`
        SELECT generation FROM sync_entity_tombstone
        WHERE sync_space_id=? AND entity_type='conversation_article' AND entity_sync_id=?
      `).get('space', 'relation-sync')).toEqual({ generation: 0 })
    } finally {
      database.close()
    }
  })

  it.each([true, false])('rebuilds an annotation link with its winning ordinal (delete first=%s)', deleteFirst => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-annotation-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const blobs = new DesktopSyncLocalBlobStore(root)
    const { database, runtime, state, identities, repository, applier } = projectionFixture(blobs)
    const parent = { conversationSyncId: 'citation-conversation-sync', assistantMessageSyncId: 'citation-message-sync' }
    const endpoints = { annotationSyncId: 'annotation-id', citationRefSyncId: 'citation-id' }
    const link = { entityType: 'citation_annotation_ref', entitySyncId: 'link' }
    const old = operation({ ...link, actorIncarnationId: 'old', operationType: 'RELATION_SET',
      payloadJson: JSON.stringify({ ...endpoints, refOrdinal: 3 }) })
    const remove = operation({ ...link, actorIncarnationId: 'old', sequence: 2, operationType: 'GLOBAL_DELETE' })
    const recreated = operation({ ...link, actorIncarnationId: 'new', entityGeneration: 1, operationType: 'RELATION_SET',
      payloadJson: JSON.stringify({ ...endpoints, refOrdinal: 0 }) })
    try {
      prepareCitationContext(repository, identities)
      runtime.transaction(() => applier.apply(operation({
        actorIncarnationId: 'citation', entityType: 'citation_ref', entitySyncId: endpoints.citationRefSyncId,
        payloadJson: JSON.stringify({ ...parent, contextRefSyncId: 'citation-context-sync', targetKind: 'CONTEXT_REF' })
      })))
      runtime.transaction(() => applier.apply(operation({
        actorIncarnationId: 'annotation', entityType: 'citation_annotation', entitySyncId: endpoints.annotationSyncId,
        payloadJson: JSON.stringify(parent)
      })))
      runtime.transaction(() => applier.apply(old))
      expect(repository.getCitationAnnotationRefsForAssistant('citation-assistant')).toMatchObject([{ refOrdinal: 3 }])
      for (const row of deleteFirst ? [remove, recreated] : [recreated, remove]) {
        runtime.transaction(() => applier.apply(row))
      }
      expect(repository.getCitationAnnotationRefsForAssistant('citation-assistant')).toMatchObject([{ refOrdinal: 0 }])
      expect(state.fields.find({
        syncSpaceId: 'space', entityType: link.entityType, entitySyncId: link.entitySyncId, fieldId: 'refOrdinal'
      }))
        .toMatchObject({ entityGeneration: 1, valueJson: '0', sourceOperationId: recreated.operationId })
      const seed = [...repository.iterateGenesisPayloads(blobs)].find(item => item.entityType === link.entityType)!
      expect(JSON.parse(seed.payloadJson).refOrdinal).toBe(0)
    } finally { database.close() }
  })

  it('uses signed history over legacy causal gaps on the first and repeated merge, rejecting token collisions', () => {
    const { database, runtime, state, repository, applier } = projectionFixture()
    const early = operation({ actorIncarnationId: 'A', sequence: 10, payloadJson: '{"title":"A"}' })
    const later = operation({
      actorIncarnationId: 'B', payloadJson: '{"title":"B"}',
      causalContextJson: JSON.stringify({ lanes: [{ replicationLaneId: 'AI_HISTORY', actors: [
        { actorIncarnationId: 'A', prefix: 10 }
      ] }] })
    })
    try {
      runtime.insertOperationIgnore(later)
      state.fields.retain({
        syncSpaceId: 'space', entityType: 'conversation', entitySyncId: 'conversation-sync', entityGeneration: 0,
        fieldId: 'title', versionToken: SyncVersionToken.operation('B', 'AI_HISTORY', 1),
        valueJson: '"B"', sourceOperationId: null, causalContextJson: null, logicalClock: null, updatedAt: 1
      })
      for (const replay of [early, early]) {
        runtime.transaction(() => applier.apply(replay))
        expect(repository.listConversations()).toMatchObject([{ title: 'B' }])
        expect(state.fields.find({
          syncSpaceId: 'space', entityType: 'conversation', entitySyncId: 'conversation-sync', fieldId: 'title'
        })).toMatchObject({
          sourceOperationId: later.operationId, causalContextJson: later.causalContextJson, logicalClock: later.logicalClock
        })
      }
      expect(() => runtime.transaction(() => applier.apply({ ...later, payloadJson: '{"title":"collision"}' })))
        .toThrow('GENESIS_VERSION_COLLISION')
    } finally { database.close() }
  })

  it.each([true, false])('drains stale data without fetching old attachments (delete first=%s)', deleteFirst => {
    const { database, runtime, state, identities, repository, applier } = projectionFixture()
    const keys = stableAuthors(runtime, state)
    const coordinator = new SyncApplyCoordinator(runtime, state, applier)
    const conversation = repository.createConversation({ id: 'conversation' })
    identities.insertMapping(mapping('conversation', conversation.id, 'conversation-sync'))
    identities.insertMapping(mapping('article', 'article', 'article-sync'))
    const relation = { entityType: 'conversation_article', entitySyncId: 'relation' }
    const body = utf8TextBlobRef('missing', {
      field: 'originalContent', referenceKind: 'conversation_article_original', durability: 'SYNC_DURABLE'
    })
    const payload = { conversationSyncId: 'conversation-sync', articleSyncId: 'article-sync', title: 'Recreated' }
    const recreated = operation({ ...relation, actorIncarnationId: 'new', entityGeneration: 1,
      operationType: 'RELATION_SET', payloadJson: JSON.stringify(payload) })
    const remove = operation({ ...relation, actorIncarnationId: 'delete', operationType: 'GLOBAL_DELETE' })
    const obsolete = operation({ ...relation, actorIncarnationId: 'old', operationType: 'RELATION_SET',
      payloadJson: JSON.stringify({ ...payload, title: 'Old', blobRefs: [body] }) })
    const tail = operation({ entityType: 'message', entitySyncId: 'message', actorIncarnationId: 'old', sequence: 2,
      payloadJson: JSON.stringify({ conversationSyncId: 'conversation-sync', role: 'USER', content: 'Tail' }) })
    // 逐次交付以固定跨作者顺序，不依赖 SQL 的排序。
    const deliver = (row: SyncOperationRecord) => {
      const envelope = signedHistory(row, runtime, keys)
      const report = coordinator.ingest([envelope], { resolvePeerKey: state.findPeer.bind(state) })
      expect(report.acceptedOperationIds).toEqual([row.operationId])
      expect(coordinator.applyPending('space').appliedOperationIds).toEqual([row.operationId])
    }
    try {
      deliver(recreated)
      const blobs = new DesktopSyncBlobStateService(database.connection)
      blobs.registerManifest(body.manifest, 'BLOB_MISSING')
      for (const generation of [0, 1]) blobs.addReference('space', {
        replicationLaneId: 'AI_HISTORY', ownerEntityType: relation.entityType, ownerEntitySyncId: relation.entitySyncId,
        ownerEntityGeneration: generation, referenceKind: body.referenceKind, hash: body.manifest.hash
      })
      if (!deleteFirst) deliver(obsolete)
      deliver(remove)
      expect(database.connection.prepare('SELECT generation,source_operation_id FROM sync_entity_tombstone').all())
        .toEqual([{ generation: 0, source_operation_id: remove.operationId }])
      expect(database.connection.prepare('SELECT owner_entity_generation FROM sync_blob_reference').all())
        .toEqual([{ owner_entity_generation: 1 }])
      if (deleteFirst) deliver(obsolete)
      deliver(tail)
      expect(state.getCoverage('space').applied.AI_HISTORY?.old).toBe(2)
      expect(repository.getConversationArticles(conversation.id)).toMatchObject([{ title: 'Recreated' }])
      expect(repository.getMessages(conversation.id)).toMatchObject([{ content: 'Tail' }])
    } finally { database.close() }
  })
})
