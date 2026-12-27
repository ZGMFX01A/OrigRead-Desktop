import { grantMemberAuth } from './sync-member-grant-fixture'
import { DesktopOperationBuilder } from './sync-operation-builder'
import { readSnapshotInstallReady } from './sync-snapshot-install-journal'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DesktopDatabase } from '../database/database'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { LlmChatRepository } from '../llm/chat-repository'
import { MemorySecretStore } from '../security/secret-store'
import { RssHubSettingsRepository } from '../sources/rsshub/rsshub-settings-repository'
import { SyncLocalRecoverySnapshotRequiredError } from './desktop-snapshot-install-service'
import { SyncSnapshotBodies } from './sync-snapshot-bodies'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { DesktopAiHistoryApplier } from './desktop-ai-history-applier'
import { SyncApplyCoordinator } from './sync-apply-coordinator'
import { operationEnvelopeFromRecord } from './sync-operation-wire'
import { SyncVersionToken } from './sync-version-token'
import { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import { DesktopLlmSyncMutationCapture } from './llm-sync-mutation-capture'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { DesktopSyncAliasResolver } from './sync-alias-protocol'
import { sha256Hex } from './sync-operation-canonicalizer'
import { relationLocalId } from './sync-canonical-identity'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { SyncIdentityRepository } from './sync-identity-repository'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { DesktopSyncOutboxAllocator } from './sync-outbox-allocator'
import { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'
import { localRuntimeCoordinator } from './sync-runtime-fixture'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { snapshotInstallRuntime } from './sync-snapshot-install-runtime'
import { SyncStateRepository } from './sync-state-repository'

/** 两端使用独立真实库与附件目录，快照来源只共享已签名授权。 */
function device() {
  const userData = mkdtempSync(join(tmpdir(), 'chat-snapshot-'))
  const db = new DesktopDatabase(join(userData, 'reader.db'))
  onTestFinished(() => { db.close(); rmSync(userData, { recursive: true, force: true }) })
  const database = db.connection
  database.exec('DELETE FROM articles; DELETE FROM feeds')
  const runtime = new SyncRuntimeRepository(database)
  const identities = new SyncIdentityRepository(database)
  const state = new SyncStateRepository(database)
  const witness = new DesktopSyncRollbackWitnessStore(new MemorySecretStore(), userData)
  const coordinator = localRuntimeCoordinator(runtime, identities, witness)
  const blobRoot = join(userData, 'blobs')
  const blobs = new DesktopSyncLocalBlobStore(blobRoot)
  const store = new SyncPagedSnapshotStore(database)
  const keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const signer = new DesktopSyncOperationSigner(runtime, keys)
  const genesis = new DesktopGenesisSnapshotService({ runtime, coordinator, articleFilters: new ArticleFilterRepository(join(userData, 'filters.json'), database),
    signingKeys: keys, signer, operationBuilder: new DesktopOperationBuilder(runtime), localBlobStore: blobs,
    rssHubSettings: new RssHubSettingsRepository(database), pagedGenesis: { store } })
  const installer = snapshotInstallRuntime({ database, userData, blobRoot })
  const capture = new DesktopLlmSyncMutationCapture({
    database, runtime, coordinator, identities, state, allocator: new DesktopSyncOutboxAllocator(runtime, witness),
    blobs: new DesktopSyncBlobStateService(database), localBlobStore: blobs
  })
  const repository = new LlmChatRepository(database, capture, blobs)
  return { database, runtime, identities, state, coordinator, blobs, store, keys, genesis, installer, repository }
}

type Device = ReturnType<typeof device>

/** 首次附加文章，生成带有旧时间、旧正文和旧排序位置的真实关系。 */
function seedRelation(source: Device, alias = false) {
  source.database.exec(`
    INSERT INTO groups(id,account_id,name,sort_order,is_default) VALUES('group',1,'Tech',1,0);
    INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
      VALUES('feed',1,'group','Tech','https://example.org/feed','rss',100,100);
    INSERT INTO articles(id,account_id,feed_id,title,url,description,is_unread,is_starred,created_at,updated_at)
      VALUES('article',1,'feed','News','https://example.org/news','Content',1,0,100,100);
  `)
  if (alias) seedArticleAliases(source)
  source.genesis.run({ localAccountId: 1, syncSpaceId: 'space' })
  const conversation = source.repository.createConversation({ id: 'chat' })
  const record = { conversationId: conversation.id, articleId: 'article', title: 'Original', link: null,
    originalContent: 'Old body', summary: null, position: 1, createdAt: 100 }
  source.repository.replaceConversationArticles(conversation.id, [record])
  return record
}

/** 令附加文章 B 排在同代 A 之后。目标首次安装只需要创建 A 的物理行，关系本身仍为零代。 */
function seedArticleAliases(source: Device): void {
  source.database.exec(`INSERT INTO articles(id,account_id,feed_id,title,url,description,is_unread,is_starred,created_at,updated_at)
    VALUES('a',1,'feed','First','https://example.org/first','First',1,0,100,100)`)
  for (const [localId, syncId] of [['a', 'a'], ['article', 'b']] as const) {
    source.identities.insertMapping({ syncSpaceId: 'space', entityType: 'article', localId, syncId,
      canonicalKey: null, generation: 2, createdAt: 100, updatedAt: 100 })
  }
  new DesktopSyncAliasResolver(source.database, source.state).applyEdge('space', {
    targetEntityType: 'article', leftSyncId: 'a', leftGeneration: 2, rightSyncId: 'b', rightGeneration: 2
  })
}

/** 通过聊天仓库写入原文、提示快照和带文章定位器的证据，由正式 Genesis 导出并登记附件。 */
function seedContext(source: Device, alias = false) {
  const { conversationId, articleId } = seedRelation(source, alias)
  const message = source.repository.appendMessage(conversationId, { role: 'ASSISTANT', content: 'Answer' })
  const contentSnapshot = '\uFEFF原文'
  const promptContentSnapshot = '提示片段'
  const contentSha256 = sha256Hex(contentSnapshot)
  source.repository.replaceContextRefsForAssistant(message.id, [{
    id: 'context', conversationId, assistantMessageId: message.id, contextId: 'context', type: 'ARTICLE',
    title: 'Original', sourceId: null, articleId, sourceUrl: null, contentSnapshot, promptContentSnapshot,
    contentSha256, priority: 0, includedInPrompt: true, truncatedInPrompt: true, createdAt: 100
  }])
  source.repository.replaceEvidenceBlocks('context', [{
    id: 'evidence', contextRefId: 'context', stableLocatorKey: 'p:0', kind: 'PARAGRAPH', ordinal: 0,
    textSnapshot: contentSnapshot, normalizedSha256: contentSha256, schemaVersion: 1, createdAt: 100,
    locator: { version: 1, sourceKind: 'ARTICLE', articleId, normalizedHash: contentSha256 }
  }])
  stabilizeHistory(source)
  return { contentSnapshot, promptContentSnapshot, contentSha256 }
}

/** 将本机实际产生的 Outbox 构建、签名并纳入稳定前缀。 */
function stabilizeHistory(source: Device) {
  source.genesis.prepareInstallTail('space')
  // 聊天不可在临时授权下投影，源端必须先为真实签名历史发布稳定前缀。
  const signer = new DesktopSyncOperationSigner(source.runtime, source.keys)
  new DesktopAuthLedgerService(source.runtime, source.state).issueStabilityCheckpoint('space', signer)
}

/** 同一对端点重新附加，时间、顺序与正文均来自新代。 */
function reattach(source: Device, record: ReturnType<typeof seedRelation>) {
  source.repository.replaceConversationArticles(record.conversationId, [
    { ...record, title: 'Reattached', originalContent: 'New body', position: 0, createdAt: 200 }
  ])
}

/** 用实际会话写入构造同 ID 的删除和重建，保留原始删除见证。 */
function createRelation(source: Device, recreate: boolean) {
  const record = seedRelation(source)
  source.repository.replaceConversationArticles(record.conversationId, [])
  if (recreate) reattach(source, record)
  stabilizeHistory(source)
  const localId = relationLocalId('conversation_article', record.conversationId, record.articleId)
  return source.identities.findByLocalId('space', 'conversation_article', localId)!
}

/** 只传真实授权账本及现有附件，后续操作仍通过收件箱验签和应用。 */
function transferHistory(source: Device, target: Device, syncSpaceId: string) {
  new DesktopAuthLedgerService(target.runtime, target.state).append(syncSpaceId, source.runtime.listAuthObjects(syncSpaceId))
  for (const { hash } of source.database.prepare('SELECT hash FROM sync_blob_reference').all()) {
    target.blobs.putVerified(String(hash), source.blobs.readVerified(String(hash))!)
  }
}

/** 使用双方独立的安装入口接收签名快照；分页路径完整传输并发布每一页。 */
function prepareInstall(source: Device, target: Device, format: boolean | 'stream') {
  const paged = format === true
  const cut = paged ? source.genesis.runPaged({ localAccountId: 1, syncSpaceId: 'space' }) : source.genesis.run({ localAccountId: 1, syncSpaceId: 'space' })
  const { snapshotBundleId, syncSpaceId } = cut
  const deviceId = source.runtime.findDeviceIdentity()!.deviceId
  target.coordinator.prepareSpace(1, syncSpaceId)
  target.state.registerPeer({ syncSpaceId, deviceId, publicKeySpkiBase64: source.keys.publicKeySpkiBase64(deviceId),
    status: 'ACTIVE', authEpoch: 0, updatedAt: Date.now() })
  transferHistory(source, target, syncSpaceId)
  if (format === 'stream') {
    const stream = source.genesis.exportStreamManifest(snapshotBundleId)
    return () => target.installer.installStream(1, stream, { load: lane => source.genesis.exportStreamShard(snapshotBundleId, lane) })
  }
  if (!paged) {
    const bundle = source.genesis.exportWire(snapshotBundleId)
    return () => target.installer.install(1, bundle)
  }
  const manifest = source.genesis.exportPagedManifest({ snapshotBundleId })
  target.store.stageTransfer(manifest, deviceId, Date.now())
  for (const lane of manifest.lanes) {
    for (const pageIndex of lane.pageHashes.keys()) {
      target.store.receivePage(manifest, source.genesis.exportPagedPage({
        snapshotBundleId, lane: lane.replicationLaneId, pageIndex
      }))
    }
  }
  target.store.verifyAndPublish(manifest, Date.now())
  return () => target.installer.installPaged({ localAccountId: 1, manifest, store: target.store })
}

it.each([true, false, 'stream'] as const)('同代别名共享附件、上下文和证据定位，正文首字符不丢失：%s', format => {
  const source = device()
  const target = device()
  const { contentSnapshot, promptContentSnapshot } = seedContext(source, true)
  const result = prepareInstall(source, target, format)()
  if (format === true) {
    // 目标只需一行，但签名快照必须保留两条物理来源各自的标题和 URL，不能先到者覆盖另一方。
    const rows = source.store.records({ snapshotBundleId: result.snapshotBundleId,
      lane: 'ARTICLE_STATE', kind: 'ENTITY', entityType: 'article' })
    expect([...rows].map(row => row.value)).toMatchObject([
      { entitySyncId: 'a', generation: 2, fields: { title: 'First', url: 'https://example.org/first' } },
      { entitySyncId: 'b', generation: 2, fields: { title: 'News', url: 'https://example.org/news' } }
    ])
  }
  target.installer.activateAfterTail(1, readSnapshotInstallReady(target.database, result.syncSpaceId)!)
  const articleId = target.identities.findBySyncId('space', 'article', 'a')!.localId
  expect(target.identities.findBySyncId('space', 'article', 'b')).toBeNull()
  expect(target.database.prepare('SELECT article_id FROM llm_conversation_articles').get()).toEqual({ article_id: articleId })
  expect(target.database.prepare('SELECT article_id,content_snapshot,prompt_content_snapshot FROM llm_context_refs').get())
    .toEqual({ article_id: articleId, content_snapshot: contentSnapshot, prompt_content_snapshot: promptContentSnapshot })
  const evidence = target.database.prepare('SELECT locator_json,text_snapshot FROM llm_evidence_blocks').get()!
  expect(JSON.parse(String(evidence.locator_json)).articleId).toBe(articleId)
  expect(evidence.text_snapshot).toBe(contentSnapshot)
})

it('分页捕获保留没有独立映射的同代文章别名，装入空库后仍只有一个物理行', () => {
  const source = device()
  const target = device()
  const { articleId } = seedRelation(source)
  const direct = source.identities.findByLocalId('space', 'article', articleId)!
  const alias = 'unmapped-article'
  new DesktopSyncAliasResolver(source.database, source.state).applyEdge('space', {
    targetEntityType: 'article', leftSyncId: direct.syncId, leftGeneration: direct.generation,
    rightSyncId: alias, rightGeneration: direct.generation
  })
  expect(source.identities.findBySyncId('space', 'article', alias)).toBeNull()
  stabilizeHistory(source)
  const { snapshotBundleId } = prepareInstall(source, target, true)()
  const rows = source.store.records({ snapshotBundleId, lane: 'ARTICLE_STATE', kind: 'ENTITY', entityType: 'article' })
  expect([...rows].map(row => row.value.entitySyncId)).toEqual([direct.syncId, alias].sort())
  expect(target.database.prepare('SELECT title FROM articles').all()).toEqual([{ title: 'News' }])
  expect(target.database.prepare('SELECT original_content FROM llm_conversation_articles').get()).toEqual({ original_content: 'Old body' })
})

it.each([false, 'stream'] as const)('未预取原文时旧快照不能进入 STAGING，补齐后才可激活：%s', format => {
  const source = device()
  const target = device()
  const { contentSnapshot, contentSha256 } = seedContext(source)
  const install = prepareInstall(source, target, format)
  target.blobs.remove(contentSha256)
  expect(install).toThrow('BLOB_MISSING:' + contentSha256)
  expect(readSnapshotInstallReady(target.database, 'space')).toBeNull()
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('PAUSED')
  target.blobs.putVerified(contentSha256, source.blobs.readVerified(contentSha256)!)
  install()
  target.installer.activateAfterTail(1, readSnapshotInstallReady(target.database, 'space')!)
  expect(target.database.prepare('SELECT content_snapshot FROM llm_context_refs').get())
    .toEqual({ content_snapshot: contentSnapshot })
})

describe.each([true, false])('AI_HISTORY signed snapshot (paged=%s)', paged => {
  it('installs the recreated relation and its older deletion witness together', () => {
    const source = device()
    const target = device()
    const owner = createRelation(source, true)
    const install = prepareInstall(source, target, paged)
    const result = install()
    target.installer.activateAfterTail(1, readSnapshotInstallReady(target.database, result.syncSpaceId)!)
    expect(target.runtime.findBinding(1)?.lifecycleState).toBe('ACTIVE')
    expect(target.identities.findBySyncId('space', 'conversation_article', owner.syncId)?.generation).toBe(1)
    expect(target.database.prepare('SELECT title,original_content,created_at FROM llm_conversation_articles').all())
      .toEqual([{ title: 'Reattached', original_content: 'New body', created_at: 200 }])
    expect(target.database.prepare('SELECT generation FROM sync_entity_tombstone WHERE entity_sync_id=?').get(owner.syncId))
      .toEqual({ generation: 0 })
    expect(target.database.prepare('SELECT owner_entity_generation FROM sync_blob_reference WHERE owner_entity_sync_id=?')
      .all(owner.syncId)).toEqual([{ owner_entity_generation: 1 }])
  })

  it('requires recovery when only this device knows a higher generation', () => {
    const source = device()
    const target = device()
    const owner = createRelation(source, false)
    const install = prepareInstall(source, target, paged)
    target.identities.insertMapping({ ...owner, generation: 1 })
    expect(install).toThrow(SyncLocalRecoverySnapshotRequiredError)
    expect(target.identities.findBySyncId('space', 'conversation_article', owner.syncId)?.generation).toBe(1)
  })
})

it.each([true, false])('re-exports the winning attachment timestamp after replay (delete first=%s)', deleteFirst => {
  const source = device()
  const target = device()
  const original = seedRelation(source)
  stabilizeHistory(source)
  const baseline = prepareInstall(source, target, true)()
  target.installer.activateAfterTail(1, readSnapshotInstallReady(target.database, baseline.syncSpaceId)!)
  const conversation = target.repository.listConversations()[0]!
  expect(target.repository.getConversationArticles(conversation.id))
    .toMatchObject([{ title: 'Original', originalContent: 'Old body', position: 1, createdAt: 100 }])

  source.repository.replaceConversationArticles(original.conversationId, [])
  // 不同作者代可按任意次序到达；同一作者的序列号不能这样乱序应用。
  source.coordinator.rotateActor(1, 'recreated-relation')
  reattach(source, original)
  stabilizeHistory(source)
  transferHistory(source, target, 'space')
  const history = source.runtime.listPushableOperations('space', target.state.getCoverage('space').received)
  const remove = history.find(row => row.operationType === 'GLOBAL_DELETE')!
  const recreate = history.find(row => row.operationType === 'RELATION_SET' && row.entityGeneration === 1)!
  const applier = new DesktopAiHistoryApplier({
    database: target.database, runtime: target.runtime, state: target.state, identities: target.identities,
    blobs: new DesktopSyncBlobStateService(target.database)
  }, new SyncSnapshotBodies(target.database, target.blobs))
  const coordinator = new SyncApplyCoordinator(target.runtime, target.state, applier)
  for (const row of deleteFirst ? [remove, recreate] : [recreate, remove]) {
    const report = coordinator.ingest([operationEnvelopeFromRecord(row)], {
      resolvePeerKey: (space, id) => target.state.findPeer(space, id)
    })
    expect(report.rejected).toEqual([])
    expect(coordinator.applyPending('space').appliedOperationIds).toEqual([row.operationId])
  }
  const versionToken = SyncVersionToken.operation(recreate.actorIncarnationId, 'AI_HISTORY', recreate.sequence)
  expect(target.state.fields.find({
    syncSpaceId: 'space', entityType: 'conversation_article', entitySyncId: recreate.entitySyncId, fieldId: 'createdAt'
  }))
    .toMatchObject({ entityGeneration: 1, valueJson: '200', versionToken, sourceOperationId: recreate.operationId })
  expect(target.repository.getConversationArticles(conversation.id))
    .toMatchObject([{ title: 'Reattached', originalContent: 'New body', position: 0, createdAt: 200 }])

  // 仅收到来源设备的授权历史并不意味着接收端可以重新签发快照。
  expect(() => target.genesis.run({ localAccountId: 1, syncSpaceId: 'space' })).toThrow('AUTH_REVOKED')
  const memberDeviceId = target.runtime.findDeviceIdentity()!.deviceId
  grantMemberAuth(source, {
    syncSpaceId: 'space', memberDeviceId, memberPublicKeySpkiBase64: target.keys.publicKeySpkiBase64(memberDeviceId),
    now: Date.now()
  })
  transferHistory(source, target, 'space')

  // 再次导出的实体和版本令牌必须同时指向新代，不能因旧时间戳生成新的 Genesis 候选。
  const cut = target.genesis.run({ localAccountId: 1, syncSpaceId: 'space' })
  const shard = target.genesis.exportWire(cut.snapshotBundleId).shards.find(row => row.replicationLaneId === 'AI_HISTORY')!
  expect(JSON.parse(shard.entityStateJson).entities).toContainEqual(expect.objectContaining({
    entityType: 'conversation_article', entitySyncId: recreate.entitySyncId, generation: 1,
    fields: expect.objectContaining({ createdAt: 200 })
  }))
  const versions = JSON.parse(shard.fieldVersionStateJson) as Array<{ entitySyncId: string; fieldId: string }>
  expect(versions.filter(row => row.entitySyncId === recreate.entitySyncId && row.fieldId === 'createdAt'))
    .toMatchObject([{ entityGeneration: 1, valueJson: '200', versionToken }])
})

it('分页字段断点失败与胜者一起回滚，续装沿用实体主键再恢复正文与 AI 引用', () => {
  const source = device()
  const target = device()
  createRelation(source, true)
  const install = prepareInstall(source, target, true)
  const { database } = target
  database.exec(`CREATE TEMP TRIGGER interrupt_registers BEFORE INSERT ON sync_snapshot_batch_progress
    WHEN NEW.phase LIKE '%:registers:ARTICLE_STATE' BEGIN SELECT RAISE(ABORT,'stop-registers'); END`)
  expect(install).toThrow('stop-registers')
  const article = database.prepare("SELECT id FROM articles WHERE title='News'").get()
  expect(article).toBeDefined()
  expect(database.prepare("SELECT 1 FROM sync_field_version WHERE entity_type='article'").get()).toBeUndefined()
  expect(database.prepare("SELECT 1 FROM sync_field_candidate WHERE entity_type='article'").get()).toBeUndefined()
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('REBASE_PREPARE')
  database.exec('DROP TRIGGER interrupt_registers')
  const result = install()
  expect(database.prepare("SELECT id FROM articles WHERE title='News'").all()).toEqual([article])
  expect(database.prepare("SELECT value_json FROM sync_field_version WHERE entity_type='article' AND field_id='isUnread'").get())
    .toEqual({ value_json: 'true' })
  expect(database.prepare('SELECT article_id,original_content FROM llm_conversation_articles').get())
    .toEqual({ article_id: article!.id, original_content: 'New body' })
  target.installer.activateAfterTail(1, readSnapshotInstallReady(target.database, result.syncSpaceId)!)
  expect(install().materializedEntities).toBe(0)
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('ACTIVE')
})

it('单包写入完成回执失败时回滚业务行并隔离账户，同一签名输入重试后才能激活', () => {
  const source = device()
  const target = device()
  createRelation(source, true)
  const install = prepareInstall(source, target, false)
  const { database } = target
  database.exec(`CREATE TEMP TRIGGER interrupt_ready BEFORE INSERT ON sync_recovery_capsule
    WHEN NEW.reason='SNAPSHOT_INSTALL_READY' BEGIN SELECT RAISE(ABORT,'stop-ready'); END`)
  expect(install).toThrow('stop-ready')
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('PAUSED')
  expect(database.prepare('SELECT 1 FROM articles').get()).toBeUndefined()
  expect(database.prepare('SELECT 1 FROM llm_conversation_articles').get()).toBeUndefined()
  database.exec('DROP TRIGGER interrupt_ready')
  const result = install()
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('STAGING')
  target.installer.activateAfterTail(1, readSnapshotInstallReady(target.database, result.syncSpaceId)!)
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('ACTIVE')
  expect(database.prepare('SELECT original_content FROM llm_conversation_articles').all()).toEqual([{ original_content: 'New body' }])
})

it('前一会话的 READY 不能激活后续分页的 STARTED 或新根 STAGING', () => {
  const source = device()
  const target = device()
  createRelation(source, true)
  prepareInstall(source, target, false)()
  const prior = readSnapshotInstallReady(target.database, 'space')!
  const install = prepareInstall(source, target, true)
  target.database.exec(`CREATE TEMP TRIGGER stop_new_root BEFORE INSERT ON sync_snapshot_batch_progress
    WHEN NEW.phase LIKE '%:blob-clear:%' BEGIN SELECT RAISE(ABORT,'stop-before-baseline'); END`)
  expect(install).toThrow('stop-before-baseline')
  expect(target.database.prepare("SELECT 1 FROM sync_recovery_capsule WHERE reason='SNAPSHOT_INSTALL_STARTED'").get()).toBeDefined()
  expect(() => target.installer.activateAfterTail(1, prior)).toThrow('not ready for activation')
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('REBASE_PREPARE')
  target.database.exec('DROP TRIGGER stop_new_root')
  install()
  const current = readSnapshotInstallReady(target.database, 'space')!
  expect(current.snapshotBundleId).not.toEqual(prior.snapshotBundleId)
  expect(() => target.installer.activateAfterTail(1, prior)).toThrow('installed root')
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('STAGING')
  target.installer.activateAfterTail(1, current)
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('ACTIVE')
})

it('本机分页自装保持原始创世 cut 与导出目录，重装仍能定位同一签名根', () => {
  const local = device()
  const cut = local.genesis.runPaged({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'self-export' })
  const manifest = local.genesis.exportPagedManifest({ snapshotBundleId: cut.snapshotBundleId })
  const install = () => local.installer.installPaged({ localAccountId: 1, manifest, store: local.store })
  install()
  expect(install().materializedEntities).toBe(0)
  const exported = local.runtime.snapshots.findLatestExportableSnapshotBundle('space', 'WORKING')!
  expect(exported).toMatchObject({ snapshotBundleId: cut.snapshotBundleId, genesisSessionId: cut.genesisSessionId,
    genesisBaselineId: cut.genesisBaselineId, rootHash: manifest.rootHash })
  expect(local.runtime.snapshots.findGenesisSession(exported.genesisSessionId)?.crossDbCutId).toBe(cut.crossDbCutId)
  expect(local.genesis.exportPagedManifest({ snapshotBundleId: exported.snapshotBundleId })).toEqual(manifest)
})

/** 模拟升级前安装后断线：只有分页库保留了原始签名，没有可供回执直接读取的作者。 */
it('旧 STAGING 重验同根 VERIFIED 作者，传输成员或调用者不能替代被撤销的签名者', () => {
  const source = device()
  const target = device()
  createRelation(source, true)
  const { snapshotBundleId } = prepareInstall(source, target, true)()
  const ready = readSnapshotInstallReady(target.database, 'space')!
  const author = target.state.findPeer('space', ready.authorDeviceId!)!
  target.database.prepare(`UPDATE sync_recovery_capsule SET recovery_state_json=json_remove(recovery_state_json,'$.authorDeviceId')
    WHERE capsule_id='snapshot-install:space'`).run()
  const old = readSnapshotInstallReady(target.database, 'space')!
  expect(old.authorDeviceId).toBeUndefined()
  const activate = () => target.installer.activateAfterTail(1, old, { now: 201 })
  target.state.registerPeer({ ...author, status: 'REVOKED', updatedAt: 200 })
  expect(activate).toThrow('AUTH_REVOKED')
  expect(() => target.installer.activateAfterTail(1, { ...old, authorDeviceId: 'transport' })).toThrow('activation author changed')
  target.state.registerPeer({ ...author, status: 'ACTIVE', updatedAt: 201 })
  const original = target.store.find(snapshotBundleId)!.manifestJson
  const update = target.database.prepare('UPDATE sync_paged_snapshot SET manifest_json=? WHERE snapshot_bundle_id=?')
  update.run(JSON.stringify({ ...JSON.parse(original), rootHash: 'other' }), snapshotBundleId)
  expect(activate).toThrow('installed root')
  update.run(JSON.stringify({ ...JSON.parse(original), authorSignature: '' }), snapshotBundleId)
  expect(activate).toThrow('signature mismatch')
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('STAGING')
  update.run(original, snapshotBundleId)
  activate()
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('ACTIVE')
  // 旧 ACTIVE 是幂等确认；安装输入已清理也不能退回 STAGING 或再次写绑定。
  target.database.prepare("UPDATE sync_paged_snapshot SET state='RETIRING' WHERE snapshot_bundle_id=?").run(snapshotBundleId)
  target.installer.activateAfterTail(1, old, { now: 202 })
  expect(target.runtime.findBinding(1)?.updatedAt).toBe(201)
})
