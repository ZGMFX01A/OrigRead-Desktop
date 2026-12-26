import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DesktopDatabase } from '../database/database'
import { LlmChatRepository } from '../llm/chat-repository'
import { MemorySecretStore } from '../security/secret-store'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { SyncIdentityRepository } from './sync-identity-repository'
import { DesktopLlmSyncMutationCapture } from './llm-sync-mutation-capture'
import { DesktopSyncOutboxAllocator } from './sync-outbox-allocator'
import { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'
import { DesktopSyncRuntimeCoordinator } from './sync-runtime-coordinator'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { relationLocalId } from './sync-canonical-identity'

/** 每个用例独立维护 SQLite 和回滚见证，避免共享 Actor。 */
function fixture() {
  const database = new DesktopDatabase(':memory:')
  const runtime = new SyncRuntimeRepository(database.connection)
  const identity = new SyncIdentityRepository(database.connection)
  const witness = new DesktopSyncRollbackWitnessStore(new MemorySecretStore(), 'test-profile')
  const coordinator = new DesktopSyncRuntimeCoordinator(runtime, identity, witness)
  const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
  return { database, runtime, identity, witness, coordinator, allocator }
}

/** 测试使用进程临时目录中的独立 Blob 库，只清理本次创建的目录。 */
function blobFixture(): { store: DesktopSyncLocalBlobStore; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'desktop-ai-history-'))
  return { store: new DesktopSyncLocalBlobStore(root), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

describe('R10 SYNC-1 runtime foundation', () => {
  it('captures mutations while the installed baseline is STAGING', () => {
    const { database, runtime, coordinator, allocator } = fixture()
    try {
      coordinator.prepareSpace(1, 'staging-space', 100)
      runtime.upsertBinding({ ...runtime.findBinding(1)!, lifecycleState: 'STAGING' })
      const context = coordinator.currentWritableContext(1)
      expect(context).not.toBeNull()
      runtime.transaction(() => allocator.allocate(context!, 'ARTICLE_STATE', {
        entityType: 'article', entitySyncId: 'article', mutationType: 'FIELD_SET', payloadJson: '{}'
      }))
      expect(runtime.outbox.listPendingOutbox('staging-space')).toHaveLength(1)
    } finally { database.close() }
  })

  it('freezes remote applied coverage at mutation time rather than builder time', () => {
    const { database, runtime, coordinator, allocator } = fixture()
    try {
      coordinator.prepareSpace(1, 'space-causal', 100)
      const context = coordinator.beginGenesisCapture(1, 'genesis-causal', 101)
      const state = new SyncStateRepository(database.connection)
      const remote = { space: 'space-causal', lane: 'ARTICLE_STATE', actor: 'remote' }
      state.upsertCoverage(remote, { receivedPrefix: 9, appliedPrefix: 4 }, 102)
      const draft = { entityType: 'article', entitySyncId: 'article', mutationType: 'FIELD_SET' as const, payloadJson: '{"field":"isStarred","value":false}' }
      const first = runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', draft))
      state.upsertCoverage(remote, { appliedPrefix: 9 }, 103)
      const second = runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', draft))
      const observed = (raw: string) => JSON.parse(raw).lanes.find((lane: { replicationLaneId: string }) => lane.replicationLaneId === 'ARTICLE_STATE').actors.find((actor: { actorIncarnationId: string }) => actor.actorIncarnationId === 'remote').prefix
      expect(observed(first.causalContextJson)).toBe(4)
      expect(observed(second.causalContextJson)).toBe(9)
    } finally { database.close() }
  })

  it('reuses one Sync Space, clears the Genesis session on ACTIVE, and keeps one writable actor', () => {
    const { database, runtime, coordinator } = fixture()
    try {
      const prepared = coordinator.prepareSpace(1, undefined, 100)
      const preparedAgain = coordinator.prepareSpace(1, undefined, 101)
      expect(preparedAgain.syncSpaceId).toBe(prepared.syncSpaceId)
      expect(preparedAgain.actorIncarnationId).toBe(prepared.actorIncarnationId)

      const capturing = coordinator.beginGenesisCapture(1, 'genesis-1', 102)
      expect(capturing.actorIncarnationId).toBe(prepared.actorIncarnationId)
      expect(runtime.findBinding(1)).toMatchObject({
        lifecycleState: 'GENESIS_CAPTURING',
        genesisSessionId: 'genesis-1'
      })

      const active = coordinator.markActive(1, 103)
      expect(active.actorIncarnationId).toBe(prepared.actorIncarnationId)
      expect(runtime.findBinding(1)).toMatchObject({ lifecycleState: 'ACTIVE', genesisSessionId: null })
    } finally {
      database.close()
    }
  })

  it('allocates contiguous lane Dots, freezes causal context, and rotates after a rolled-back reservation', () => {
    const { database, runtime, coordinator, allocator } = fixture()
    try {
      coordinator.prepareSpace(1, 'space-runtime', 100)
      const context = coordinator.beginGenesisCapture(1, 'genesis-runtime', 101)
      const draft = {
        entityType: 'article',
        entitySyncId: 'sync-article-1',
        mutationType: 'FIELD_SET' as const,
        payloadJson: JSON.stringify({ field: 'isUnread', value: false })
      }

      const first = runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', { ...draft, now: 110 }))
      const second = runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', { ...draft, now: 111 }))
      expect([first.sequence, second.sequence]).toEqual([1, 2])
      expect(JSON.parse(first.causalContextJson)).toEqual({ schemaVersion: 1, lanes: [] })
      expect(JSON.parse(second.causalContextJson)).toEqual({
        schemaVersion: 1,
        lanes: [{
          replicationLaneId: 'ARTICLE_STATE',
          actors: [{ actorIncarnationId: context.actorIncarnationId, prefix: 1 }]
        }]
      })

      expect(() => runtime.transaction(() => {
        allocator.allocate(context, 'ARTICLE_STATE', { ...draft, now: 112 })
        throw new Error('simulate business rollback')
      })).toThrow('simulate business rollback')

      expect(runtime.outbox.listPendingOutbox('space-runtime').map((row) => row.sequence)).toEqual([1, 2])
      const rotated = coordinator.currentWritableContext(1, 113)
      expect(rotated?.actorIncarnationId).not.toBe(context.actorIncarnationId)
      const afterRotation = runtime.transaction(() => allocator.allocate(rotated!, 'ARTICLE_STATE', { ...draft, now: 114 }))
      expect(afterRotation.sequence).toBe(1)
    } finally {
      database.close()
    }
  })

  it('captures only stable AI history and supports capture inside an existing chat transaction', () => {
    const { database, runtime, coordinator, allocator, witness } = fixture()
    try {
      coordinator.prepareSpace(1, 'space-ai', 100)
      coordinator.beginGenesisCapture(1, 'genesis-ai', 101)
      const capture = new DesktopLlmSyncMutationCapture(database.connection, runtime, coordinator, allocator)
      const repository = new LlmChatRepository(database.connection, capture)

      const conversation = repository.createConversation({ id: 'conversation-ai', now: 110 })
      const streaming = repository.appendMessage(conversation.id, {
        id: 'assistant-ai', role: 'ASSISTANT', status: 'STREAMING', content: '', now: 120
      })
      expect(runtime.outbox.listPendingOutbox('space-ai').map((row) => row.entityType)).toEqual(['conversation'])

      repository.updateMessage({ ...streaming, status: 'COMPLETE', content: 'done', updatedAt: 130 })
      repository.setMessagesHistoryActive([streaming.id], false, 140)
      const pending = runtime.outbox.listPendingOutbox('space-ai')
      expect(pending.map((row) => [row.replicationLaneId, row.entityType, row.mutationType])).toEqual([
        ['AI_HISTORY', 'conversation', 'UPSERT'],
        ['AI_HISTORY', 'message', 'UPSERT'],
        ['AI_HISTORY', 'message', 'FIELD_SET']
      ])
      expect(pending.map((row) => row.sequence)).toEqual([1, 2, 3])

      // Keep the witness referenced in this test: it must advance with the same actor/lane sequence.
      expect(witness.highWater(pending[0]!.actorIncarnationId, 'AI_HISTORY')).toBe(3)
    } finally {
      database.close()
    }
  })

  it('captures regenerated branch deactivation, then publishes terminal answers across cancel and restart', () => {
    const { database, runtime, coordinator, allocator, identity } = fixture()
    const blobs = blobFixture()
    try {
      coordinator.prepareSpace(1, 'space-ai-branches', 100)
      coordinator.beginGenesisCapture(1, 'genesis-ai-branches', 101)
      const capture = new DesktopLlmSyncMutationCapture(database.connection, runtime, coordinator, allocator, blobs.store)
      const repository = new LlmChatRepository(database.connection, capture, blobs.store)
      const conversation = repository.createConversation({ id: 'conversation-branches', now: 110 })
      const original = repository.appendMessage(conversation.id, {
        id: 'assistant-original', role: 'ASSISTANT', content: 'Original', now: 120
      })

      const completed = repository.appendRegeneratedAssistant({
        conversationId: conversation.id, previousAssistantMessageId: original.id, requestTask: 'CHAT', now: 130
      }).assistant
      expect(identity.findByLocalId('space-ai-branches', 'message', completed.id)).toBeNull()
      expect(runtime.outbox.listPendingOutbox('space-ai-branches').at(-1)).toMatchObject({
        entityType: 'message', mutationType: 'FIELD_SET', entitySyncId: identity.findByLocalId('space-ai-branches', 'message', original.id)?.syncId
      })
      repository.updateMessage({ ...completed, status: 'COMPLETE', content: 'Completed answer', updatedAt: 140 })
      expect(identity.findByLocalId('space-ai-branches', 'message', completed.id)).not.toBeNull()

      const cancelled = repository.appendRegeneratedAssistant({
        conversationId: conversation.id, previousAssistantMessageId: completed.id, requestTask: 'CHAT', now: 150
      }).assistant
      repository.updateMessage({ ...cancelled, status: 'STOPPED', finishReason: 'CANCELLED', updatedAt: 160 })
      expect(identity.findByLocalId('space-ai-branches', 'message', cancelled.id)).not.toBeNull()
      const interrupted = repository.appendRegeneratedAssistant({
        conversationId: conversation.id, previousAssistantMessageId: cancelled.id, requestTask: 'CHAT', now: 170
      }).assistant
      expect(identity.findByLocalId('space-ai-branches', 'message', interrupted.id)).toBeNull()

      const restartedRepository = new LlmChatRepository(database.connection, capture, blobs.store)
      expect(restartedRepository.recoverInterruptedState(180).messages).toBe(1)
      expect(restartedRepository.getMessage(interrupted.id)).toMatchObject({ status: 'STOPPED', historyActive: true })
      expect(restartedRepository.getMessages(conversation.id, true).map((message) => message.id)).toEqual([interrupted.id])
      const messages = runtime.outbox.listPendingOutbox('space-ai-branches').filter((row) => row.entityType === 'message')
      expect(messages.map((row) => [row.mutationType, JSON.parse(row.payloadJson).status ?? JSON.parse(row.payloadJson).value]))
        .toEqual([
          ['UPSERT', 'COMPLETE'], ['FIELD_SET', false], ['UPSERT', 'COMPLETE'], ['FIELD_SET', false],
          ['UPSERT', 'STOPPED'], ['FIELD_SET', false], ['UPSERT', 'STOPPED']
        ])
    } finally {
      blobs.cleanup()
      database.close()
    }
  })

  it.each([true, false])('rolls back the full regenerated branch when deactivation fails (bound=%s)', (bound) => {
    const { database, runtime, coordinator, allocator } = fixture()
    try {
      const space = 'space-ai-rollback'
      if (bound) {
        coordinator.prepareSpace(1, space, 100)
        coordinator.beginGenesisCapture(1, 'genesis-ai-rollback', 101)
      }
      const capture = new DesktopLlmSyncMutationCapture(database.connection, runtime, coordinator, allocator)
      const repository = new LlmChatRepository(database.connection, capture)
      const conversation = repository.createConversation({ id: 'branch-rollback', now: 110 })
      const original = repository.appendMessage(conversation.id, { role: 'ASSISTANT', content: 'Original', now: 120 })
      const pending = runtime.outbox.listPendingOutbox(space)
      // 在写入新占位及可能的 Outbox 之后触发真实 SQLite 失败，检查整个业务事务回滚。
      database.connection.exec(`CREATE TRIGGER reject_deactivation BEFORE UPDATE OF history_active ON llm_messages
        BEGIN SELECT RAISE(ABORT, 'deactivation failed'); END`)
      expect(() => repository.appendRegeneratedAssistant({
        conversationId: conversation.id, previousAssistantMessageId: original.id, now: 130
      })).toThrow('deactivation failed')
      expect(repository.getMessages(conversation.id)).toEqual([original])
      expect(repository.getConversation(conversation.id)?.updatedAt).toBe(original.updatedAt)
      expect(runtime.outbox.listPendingOutbox(space)).toEqual(pending)
    } finally {
      database.close()
    }
  })

  it.each([false, true])('advances only a re-created relation generation (legacy Outbox only=%s)', (legacy) => {
    const { database, runtime, identity, coordinator, allocator } = fixture()
    const blobs = blobFixture()
    try {
      coordinator.prepareSpace(1, 'space-ai-relations', 100)
      coordinator.beginGenesisCapture(1, 'genesis-ai-relations', 101)
      const capture = new DesktopLlmSyncMutationCapture(database.connection, runtime, coordinator, allocator, blobs.store)
      const repository = new LlmChatRepository(database.connection, capture, blobs.store)
      const conversation = repository.createConversation({ id: 'conversation-relations', now: 110 })
      identity.insertMapping({
        syncSpaceId: 'space-ai-relations', entityType: 'article', localId: 'article-local', syncId: 'article-sync',
        canonicalKey: null, generation: 0, createdAt: 100, updatedAt: 100
      })
      const relation = {
        conversationId: conversation.id, articleId: 'article-local', title: 'Attached article', link: null,
        originalContent: 'Saved body', summary: null, position: 0, createdAt: 120
      }
      repository.replaceConversationArticles(conversation.id, [relation])
      const localRelationId = relationLocalId('conversation_article', conversation.id, relation.articleId)
      const relationMapping = identity.findByLocalId('space-ai-relations', 'conversation_article', localRelationId)!
      expect(relationMapping.generation).toBe(0)

      repository.replaceConversationArticles(conversation.id, [])
      const tombstone = database.connection.prepare(`
        SELECT generation FROM sync_entity_tombstone
        WHERE sync_space_id=? AND entity_type='conversation_article' AND entity_sync_id=?
      `).get('space-ai-relations', relationMapping.syncId) as { generation: number }
      expect(tombstone.generation).toBe(0)
      // 旧版离线删除只保存 Outbox，还没有生成本地墓碑。
      if (legacy) database.connection.prepare(`
        DELETE FROM sync_entity_tombstone WHERE sync_space_id=? AND entity_type='conversation_article' AND entity_sync_id=?
      `).run('space-ai-relations', relationMapping.syncId)

      repository.replaceConversationArticles(conversation.id, [relation])
      repository.replaceConversationArticles(conversation.id, [{ ...relation, title: 'Updated title' }])
      expect(identity.findByLocalId('space-ai-relations', 'conversation_article', relationMapping.localId)?.generation).toBe(1)
      expect(runtime.outbox.listPendingOutbox('space-ai-relations').filter((row) => row.entityType === 'conversation_article')
        .map((row) => [row.mutationType, row.entityGeneration])).toEqual([
          ['RELATION_SET', 0], ['GLOBAL_DELETE', 0], ['RELATION_SET', 1], ['RELATION_SET', 1]
        ])
      expect(database.connection.prepare(`
        SELECT generation FROM sync_entity_tombstone
        WHERE sync_space_id=? AND entity_type='conversation_article' AND entity_sync_id=?
      `).get('space-ai-relations', relationMapping.syncId)).toEqual(legacy ? undefined : { generation: 0 })
    } finally {
      blobs.cleanup()
      database.close()
    }
  })
})
