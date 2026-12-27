import { SyncLocalRecoverySnapshotRequiredError } from './sync-snapshot-install-model'
import { mergeLegacyFields } from './sync-legacy-merge-fields'
import { preparePagedTail, replayPagedTail } from './sync-paged-snapshot-tail'
import { withSnapshotCancellation } from './sync-snapshot-execution'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncSnapshotBundleWire, SyncSnapshotShardWire } from '../../shared/sync-protocol'
import type { LegacyEntity } from './sync-legacy-alias-fields'
import { snapshotRootHash, snapshotShardContentHash, snapshotSigningMaterial, snapshotStreamManifestFromBundle } from './sync-snapshot-wire'
import { readSnapshotInstallReady } from './sync-snapshot-install-journal'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { canonicalJsonValue, operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'
import { makeAuth } from './server/server-auth-fixture'
import { SyncVersionToken } from './sync-version-token'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopDatabase } from '../database/database'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { MemorySecretStore } from '../security/secret-store'
import { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import { createSnapshotInstaller } from './sync-snapshot-install-runtime'
import { restoreInstallCoverage } from './sync-snapshot-install-coverage'
import { DesktopSyncBusinessApplier } from './desktop-sync-business-applier'
import { SyncIdentityRepository } from './sync-identity-repository'
import { DesktopSyncAliasResolver, DesktopSyncLocalEvictionService } from './sync-alias-protocol'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { DesktopSyncOutboxAllocator } from './sync-outbox-allocator'
import { DesktopOperationBuilder } from './sync-operation-builder'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'
import { localRuntimeCoordinator } from './sync-runtime-fixture'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { DesktopSyncBlobTransferCoordinator } from './sync-blob-transfer-coordinator'
import { DesktopSyncStableGcCoordinator } from './sync-stable-gc-coordinator'
import { articleFullContentBlobRef, utf8TextBlobRef } from './sync-blob-payload'
import { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { SessionMaintenance } from './sync-session-maintenance'
import { LegacySessionSnapshots } from './sync-session-legacy-snapshots'
import { SyncRawSnapshotFreeze } from './sync-raw-snapshot-freeze'
import { freezeObservations } from './sync-genesis-observations'
import { SessionFactory } from './sync-session-factory'
import { SessionScope, negotiate } from './sync-session-scope'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { SyncApplyCoordinator } from './sync-apply-coordinator'
import { DesktopAiHistoryApplier } from './desktop-ai-history-applier'
import { SyncSnapshotBodies } from './sync-snapshot-bodies'
import { SyncServerHttp } from './server/sync-server-http'
import { initialize, volume } from './server/server-volume'
import { backup } from './server/server-recovery'
import { operationBlobRefs } from './sync-history-attachments'
import { SyncHttpEndpointSession } from './sync-http-session'
import type { SyncEndpointSession } from '../../shared/sync-protocol'
import { SyncMemoryHub } from './sync-memory-session'
import { SyncSessionCoordinator } from './sync-session-coordinator'
import { SyncLocalLanePolicy } from './sync-local-lane-policy'
import { toSyncOperationEnvelope } from '../../shared/sync-protocol'

/** 每例单独持有其数据库和文件夹，重开场景只复用本例密钥和目录。 */
const cleanup: Array<() => void> = []

afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release()
})

/** 重开沿用同一设备见证和数据库，保留真实断线后的持久状态。 */
function profile() {
  const dir = mkdtempSync(join(tmpdir(), 'origread-session-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const secrets = new MemorySecretStore()
  const keys = new DesktopSyncDeviceSigningKeyStore(secrets)
  const witness = new DesktopSyncRollbackWitnessStore(secrets, 'session')
  return () => {
    const db = new DesktopDatabase(join(dir, 'reader.db'))
    cleanup.push(() => db.close())
    const sql = db.connection
    const runtime = new SyncRuntimeRepository(sql)
    const state = new SyncStateRepository(sql)
    const identity = new SyncIdentityRepository(sql)
    const control = localRuntimeCoordinator(runtime, identity, witness)
    const blobs = new DesktopSyncLocalBlobStore(join(dir, 'blobs'))
    const blobState = new DesktopSyncBlobStateService(sql)
    const builder = new DesktopOperationBuilder(runtime)
    const signer = new DesktopSyncOperationSigner(runtime, keys)
    const installer = createSnapshotInstaller({ database: sql, runtime, state })
    const genesis = new DesktopGenesisSnapshotService({ runtime, coordinator: control,
      articleFilters: new ArticleFilterRepository(join(dir, 'filters.json')), operationBuilder: builder,
      signingKeys: keys, signer, localBlobStore: blobs, pagedGenesis: { store: new SyncPagedSnapshotStore(sql) } })
    const gc = new DesktopSyncStableGcCoordinator({ runtime, state, blobs, blobState, genesis, installer })
    const maintenance = new SessionMaintenance({ runtime, gc, genesis })
    return { db, sql, state, runtime, control, identity, builder, signer, blobs, blobState, genesis, maintenance, witness, keys, dir }
  }
}

type Local = ReturnType<ReturnType<typeof profile>>

/** 一条真实签名日志，因果上下文引用序号为零的首次 Genesis。 */
function signedTail(local: Local) {
  const { control, runtime, builder, signer, genesis, witness } = local
  genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'initial', now: 1 })
  const context = control.currentWritableContext(1, 2)!
  const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
  runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', { now: 3,
    entityType: 'article', entitySyncId: 'article', mutationType: 'FIELD_SET', payloadJson: '{"field":"isStarred","value":true}'
  }))
  builder.buildPending('space', 1, 4)
  signer.signPending('space', 1, 5)
  return runtime.listSignedOperations('space')[0]!
}

/** 正式导出并晋升，故意不向网络交付；离线 GC 只能凭本机实际恢复证据压缩。 */
function promote(local: Local) {
  const operation = signedTail(local)
  const { runtime, state, signer, genesis, blobState, blobs } = local
  const ref = utf8TextBlobRef('证据正文', {
    field: 'textSnapshot', referenceKind: 'evidence_text', durability: 'SYNC_DURABLE'
  })
  blobs.putUtf8Text(ref, '证据正文')
  blobState.registerManifest(ref.manifest, 'READY')
  blobState.addReference('space', {
    replicationLaneId: 'AI_HISTORY', ownerEntityType: 'evidence_block', ownerEntitySyncId: 'evidence',
    ownerEntityGeneration: 0, referenceKind: ref.referenceKind, hash: ref.manifest.hash
  })
  const checkpoint = new DesktopAuthLedgerService(runtime, state).issueStabilityCheckpoint('space', signer, { now: 6 })!
  const cut = genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'second', now: 7 })
  const bundle = genesis.promoteLegacy({ snapshotBundleId: cut.snapshotBundleId, checkpointId: checkpoint.authObjectId,
    snapshotClass: 'GC_BASELINE', now: 8 })
  return { operation, bundle, ref }
}

/** 阶段测试与完整会话共用正式业务投影及持久传输器。 */
function sessionSources(local: Local) {
  const { runtime, state, sql, blobs, blobState, builder, signer } = local
  const ai = new DesktopAiHistoryApplier({ runtime, state, database: sql, identities: local.identity, blobs: blobState },
    new SyncSnapshotBodies(sql, blobs))
  const applier = new DesktopSyncBusinessApplier(sql, state, { files: blobs, ai })
  return { runtime, state, builder, signer, apply: new SyncApplyCoordinator(runtime, state, applier),
    blobs: { store: blobs, business: applier.blobs, transfer: new DesktopSyncBlobTransferCoordinator(blobState) } }
}

/** 每个测试都走真实协商与正文管线，不依赖重放操作来物化首装正文。 */
async function exchange(local: Local, remote?: SyncEndpointSession) {
  const { runtime, signer } = local
  const factory = new SessionFactory(sessionSources(local))
  const hub = new SyncMemoryHub()
  const device = runtime.findDeviceIdentity()!.deviceId
  hub.registerMember('space', device, signer.publicKeySpkiBase64(device))
  const session = remote ?? hub.session('space', device)
  const options = { resolvePeerKey: () => null }
  const contract = await negotiate(session, options, { space: 'space', deviceId: () => device, policy: {} })
  const connection = { session, now: 10, contract, options }
  const scope = await SessionScope.read(session, contract)
  const preflight = factory.preflight(connection)
  return { session, scope, ...factory.exchange(connection, scope, preflight) }
}

/** 文件由多篇文章共享，保留主动清理和旧代两类不允许恢复正文的 owner。 */
async function articles(local: Local) {
  const { sql, identity, blobState, control } = local
  control.prepareSpace(1, 'space', 1)
  control.markActive(1, 2)
  const text = '同一份正文'
  const ref = articleFullContentBlobRef(text)
  blobState.registerManifest(ref.manifest, 'BLOB_MISSING')
  sql.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
    VALUES('feed',1,'1$origread_app_default_group','Feed','https://example.com/rss','rss',1,1)`)
  for (const id of ['a', 'b', 'evicted', 'old']) {
    sql.prepare(`INSERT INTO articles(id,account_id,feed_id,title,description,full_content_html,is_unread,is_starred,created_at,updated_at)
      VALUES(?,1,'feed',?, 'intro',?,1,0,1,1)`).run(id, id, id === 'a' ? '旧正文' : null)
    identity.insertMapping({ syncSpaceId: 'space', entityType: 'article', localId: id, syncId: id, canonicalKey: null,
      generation: id === 'old' ? 1 : 0, createdAt: 1, updatedAt: 1 })
    blobState.addReference('space', {
      replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article', ownerEntitySyncId: id,
      ownerEntityGeneration: 0, referenceKind: ref.referenceKind, hash: ref.manifest.hash
    })
  }
  new DesktopSyncLocalEvictionService(sql).markEvicted({
    syncSpaceId: 'space', entityType: 'article', syncId: 'evicted', generation: 0
  }, ref.referenceKind)
  const { session, blobs } = await exchange(local)
  const { hash, totalBytes } = ref.manifest
  await session.pushBlob!({ hash, totalBytes, offset: 0, bytes: Buffer.from(text), isFinal: true })
  const index = { replicationLaneId: 'ARTICLE_STATE', blobManifestIndexJson: JSON.stringify([ref.manifest]),
    blobReferenceIndexJson: JSON.stringify([blobState.articleOwners('space', hash)[0]]) }
  const receive = () => blobs.snapshot('materialize', 'space', index)
  const bodies = () => sql.prepare('SELECT full_content_html FROM articles ORDER BY id').all().map(row => row.full_content_html)
  return { text, ref, session, receive, bodies }
}

/** 独立服务和新设备使用同一份已签根与成员授权，网络请求仍须经过真实 HTTP 验签。 */
function authorizeMember(local: Local, server: SyncServerHttp) {
  const { runtime, control, keys, state } = local
  const { deviceId } = control.prepareSpace(1, 'space')
  control.markActive(1)
  const owner = { syncSpaceId: 'space', authorDeviceId: 'owner', ownerDeviceId: 'owner', authEpoch: 0 }
  const root = makeAuth(keys, { ...owner, objectType: 'SPACE_ROOT', payload: {} })
  const grant = makeAuth(keys, { ...owner, objectType: 'MEMBER_GRANT', targetDeviceId: deviceId,
    payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64(deviceId) } })
  state.registerPeer({ syncSpaceId: 'space', deviceId: 'owner', publicKeySpkiBase64: keys.publicKeySpkiBase64('owner'),
    status: 'ACTIVE', authEpoch: 0, updatedAt: 1 })
  new DesktopAuthLedgerService(runtime, state).append('space', [root, grant])
  server.store.initializeSpace(root)
  server.store.appendAuthObjects('space', [grant])
  return { deviceId, owner }
}

/** 成员使用正式授权、Outbox 和设备签名提交可延期的 Chat 正文，云端独立验证上传和日志。 */
async function memberBody(local: Local, server: SyncServerHttp) {
  const { runtime, control, keys, witness, blobs, blobState } = local
  const { deviceId } = authorizeMember(local, server)
  const ref = utf8TextBlobRef('原始正文', {
    field: 'contentSnapshot', referenceKind: 'context_snapshot', durability: 'SYNC_DURABLE'
  })
  blobs.putUtf8Text(ref, '原始正文')
  blobState.registerManifest(ref.manifest, 'READY')
  const actor = control.currentWritableContext(1)!
  new DesktopSyncOutboxAllocator(runtime, witness).allocate(actor, 'AI_HISTORY', {
    entityType: 'context_ref', entitySyncId: 'context', mutationType: 'UPSERT',
    payloadJson: JSON.stringify({ conversationSyncId: 'chat', assistantMessageSyncId: 'answer', blobRefs: [ref] })
  })
  const { port } = await server.listen()
  const session = new SyncHttpEndpointSession({ baseUrl: 'http://127.0.0.1:' + port, syncSpaceId: 'space', deviceId,
    signer: material => keys.signBase64(deviceId, material) })
  return { session, actor, ref }
}

/** 真实上下文行持有同一摘要，旧代引用仍在库中时不能越代填入。 */
function missingContexts(local: Local) {
  const { sql, control, identity, blobState } = local
  control.prepareSpace(1, 'space')
  control.markActive(1)
  const text = '共用正文'
  const ref = utf8TextBlobRef(text, {
    field: 'contentSnapshot', referenceKind: 'context_snapshot', durability: 'SYNC_DURABLE'
  })
  const { hash, totalBytes } = ref.manifest
  blobState.registerManifest(ref.manifest, 'BLOB_MISSING')
  sql.exec(`INSERT INTO llm_conversations(id,title,created_at,updated_at) VALUES('chat','Chat',1,1);
    INSERT INTO llm_messages(id,conversation_id,role,created_at,updated_at) VALUES('reply','chat','ASSISTANT',1,1)`)
  for (const id of ['A', 'B', 'old']) {
    sql.prepare(`INSERT INTO llm_context_refs(id,conversation_id,assistant_message_id,context_id,type,
      content_snapshot,content_sha256,priority,included_in_prompt,truncated_in_prompt,created_at)
      VALUES(?,'chat','reply',?,'MANUAL','',?,0,1,0,1)`).run(id, id, hash)
    identity.insertMapping({ syncSpaceId: 'space', entityType: 'context_ref', localId: id, syncId: id,
      canonicalKey: null, generation: id === 'old' ? 1 : 0, createdAt: 1, updatedAt: 1 })
    blobState.addReference('space', {
      replicationLaneId: 'AI_HISTORY', ownerEntityType: 'context_ref', ownerEntitySyncId: id,
      ownerEntityGeneration: 0, referenceKind: ref.referenceKind, hash
    })
  }
  const chunk = { hash, totalBytes, bytes: Buffer.from(text), offset: 0, isFinal: true }
  return { text, ref, chunk }
}

/** 同一原作者签署缺件、其后无附件的操作及另一域的独立日志。 */
function ownerRecord(local: Local, dot: { lane: 'AI_HISTORY' | 'LIBRARY'; sequence: number; entity?: string },
  data: Record<string, unknown>) {
  const { lane, sequence } = dot
  const payloadJson = canonicalJsonValue(data)
  const log: SyncOperationRecord = {
    operationId: operationId({ syncSpaceId: 'space', actorIncarnationId: 'writer', replicationLaneId: lane, sequence }),
    syncSpaceId: 'space', authorDeviceId: 'owner',
    actorIncarnationId: 'writer', replicationLaneId: lane, sequence, logicalClock: sequence,
    causalContextJson: dot.entity ? canonicalJsonValue({ schemaVersion: 1, lanes: sequence === 1 ? [] : [
      { replicationLaneId: lane, actors: [{ actorIncarnationId: 'writer', prefix: sequence - 1 }] }
    ] }) : '{}',
    dependencyDotsJson: '[]', entityType: dot.entity ?? (lane === 'AI_HISTORY' ? 'context_ref' : 'group'),
    entitySyncId: dot.entity ?? (lane === 'AI_HISTORY' ? String(data.contextId) : 'new-group'),
    entityGeneration: 0, operationType: 'UPSERT',
    payloadSchemaVersion: 1, payloadJson, schemaVersion: 1, authEpoch: 0,
    authGrantId: local.runtime.findActiveGrant('space', 'owner')!.authGrantId, createdWallClock: 1,
    payloadHash: sha256Hex(payloadJson), signingDigest: '', authorSignature: null,
    buildStatus: 'SIGNED', createdAt: 1, updatedAt: 1
  }
  return toSyncOperationEnvelope({ ...log, signingDigest: operationSigningDigest(log),
    authorSignature: local.keys.signBase64('owner', operationSigningMaterial(log)) })
}

/** 先通过真实收件箱物化无正文历史，再让云端交付尚未收到的分组。 */
async function relayContext(local: Local, session: SyncHttpEndpointSession, apply: SyncApplyCoordinator) {
  const { ref, chunk, text } = missingContexts(local)
  for (const [entityType, id] of [['conversation', 'chat'], ['message', 'reply']] as const) {
    local.identity.insertMapping({ syncSpaceId: 'space', entityType, localId: id, syncId: id,
      canonicalKey: null, generation: 0, createdAt: 1, updatedAt: 1 })
  }
  const proof = makeAuth(local.keys, { syncSpaceId: 'space', authorDeviceId: 'owner', ownerDeviceId: 'owner',
    authEpoch: 0, authSequence: 2, objectType: 'AUTH_STABILITY_CHECKPOINT',
    payload: { acceptedPrefixByActorLane: { AI_HISTORY: { writer: 2 }, LIBRARY: { writer: 1 } } } })
  new DesktopAuthLedgerService(local.runtime, local.state).append('space', [proof])
  const parent = { conversationSyncId: 'chat', assistantMessageSyncId: 'reply' }
  const context = ownerRecord(local, { lane: 'AI_HISTORY', sequence: 1 }, { ...parent, contextId: 'A', blobRefs: [ref] })
  const tail = ownerRecord(local, { lane: 'AI_HISTORY', sequence: 2 }, { ...parent, contextId: 'C', contentSnapshot: 'Tail' })
  const ids = [context.operationId, tail.operationId]
  expect(apply.ingest([context, tail], { resolvePeerKey: local.state.findPeer.bind(local.state) }).acceptedOperationIds)
    .toEqual(ids)
  expect(apply.applyPending('space').appliedOperationIds).toEqual(ids)
  expect(local.blobs.readVerified(chunk.hash)).toBeNull()
  const group = ownerRecord(local, { lane: 'LIBRARY', sequence: 1 }, { name: 'From cloud' })
  expect((await session.pushOperations([group])).acceptedOperationIds).toEqual([group.operationId])
  return { ids, chunk, text, group }
}

/** 还原旧分配器的实体键顺序和 fields 包装。两种即时原件与四种允许后到的正文均使用真实 UTF-8 摘要。 */
function oldHistory(local: Local) {
  const bodies = [
    ['contentSnapshot', 'context_snapshot'], ['promptContentSnapshot', 'context_prompt_snapshot'],
    ['textSnapshot', 'evidence_text'], ['quoteSnapshot', 'citation_quote'],
    ['originalContent', 'conversation_article_original'], ['resultContent', 'tool_result']
  ].map(([field, kind]) => {
    const text = '正文😀:' + kind
    return { text, ref: utf8TextBlobRef(text, { field: field!, referenceKind: kind!, durability: 'SYNC_DURABLE' }) }
  })
  const [content, prompt, evidence, quote, article, tool] = bodies.map(body => body.ref)
  const parent = { conversationSyncId: 'conversation', assistantMessageSyncId: 'message' }
  const entities = [
    ['citation_ref', { ...parent, contextRefSyncId: 'context_ref', targetKind: 'EVIDENCE_BLOCK',
      evidenceBlockSyncId: 'evidence_block', blobRefs: [quote] }],
    ['context_ref', { ...parent, blobRefs: [content, prompt] }],
    ['conversation', { title: '会话' }],
    ['conversation_article', { conversationSyncId: 'conversation', articleSyncId: 'article', blobRefs: [article] }],
    ['evidence_block', { contextRefSyncId: 'context_ref', blobRefs: [evidence] }],
    ['message', { conversationSyncId: 'conversation', content: '回答' }],
    ['tool_call', { ...parent, blobRefs: [tool] }]
  ] as const
  const rows = entities.map(([entity, fields], index) =>
    ownerRecord(local, { lane: 'AI_HISTORY', sequence: index + 1, entity }, { fields }))
  return { bodies, rows }
}

describe('旧入组附件', () => {
  it('只有合法旧包装可取内层索引，重复合并，冲突和错列拒绝', () => {
    const local = profile()()
    const server = new SyncServerHttp({ databasePath: join(local.dir, 'schema.db') })
    try {
      authorizeMember(local, server)
      const source = { lane: 'AI_HISTORY', sequence: 1, entity: 'tool_call' } as const
      const ref = utf8TextBlobRef('原文', {
        field: 'resultContent', referenceKind: 'tool_result', durability: 'SYNC_DURABLE'
      })
      const other = utf8TextBlobRef('另一个版本', {
        field: 'resultContent', referenceKind: 'tool_result', durability: 'SYNC_DURABLE'
      })
      const fields = { blobRefs: [ref] }
      const valid = ownerRecord(local, source, { fields, blobRefs: [ref] })
      expect(operationBlobRefs(valid)).toEqual([ref])
      const conflict = ownerRecord(local, source, { fields, blobRefs: [other] })
      expect(() => operationBlobRefs(conflict)).toThrow('AI_HISTORY_BLOB_CONFLICT')
      const wrong = ownerRecord(local, source, { fields: { blobRefs: [{ ...ref, field: 'argumentsJson' }] } })
      expect(() => operationBlobRefs(wrong)).toThrow('AI_HISTORY_BLOB_FIELD_MISMATCH')
      const invalidType = ownerRecord(local, { ...source, entity: 'message' }, { fields })
      expect(() => operationBlobRefs(invalidType)).toThrow('AI_HISTORY_BLOB_FIELD_MISMATCH')
      expect(operationBlobRefs(ownerRecord(local, { ...source, lane: 'LIBRARY' }, { fields }))).toEqual([])
      expect(operationBlobRefs(ownerRecord(local, source, { fields, other: true }))).toEqual([])
    } finally { server.store.close() }
  })

  it('服务端不能把缺少旧入组原件的同步卷标记为可恢复备份', () => {
    const local = profile()()
    const live = volume(join(local.dir, 'history-live'), 'history')
    mkdirSync(live.root)
    initialize(live)
    const server = new SyncServerHttp(live)
    try {
      authorizeMember(local, server)
      const { rows } = oldHistory(local)
      expect(server.store.putOperations('space', rows).acceptedOperationIds).toEqual(rows.map(row => row.operationId))
    } finally { server.store.close() }
    expect(() => backup(live, join(local.dir, 'archive'))).toThrow('Missing durable reference')
  })

  it('签名成员上传旧包装日志前先取得六类原件的真实持久回执', async () => {
    const local = profile()()
    const server = new SyncServerHttp({ databasePath: join(local.dir, 'upload.db'), port: 0, blobDirectory: join(local.dir, 'cloud') })
    const { deviceId } = authorizeMember(local, server)
    const { port } = await server.listen()
    const session = new SyncHttpEndpointSession({ baseUrl: 'http://127.0.0.1:' + port, syncSpaceId: 'space', deviceId,
      signer: material => local.keys.signBase64(deviceId, material) })
    try {
      const { bodies, rows } = oldHistory(local)
      for (const { text, ref } of bodies) local.blobs.putUtf8Text(ref, text)
      const { blobs } = await exchange(local, session)
      await blobs.operations('send', rows)
      for (const { ref } of bodies) {
        const hash = ref.manifest.hash
        expect(await session.getBlobStatus(hash)).toMatchObject({ complete: true, receivedPrefixSha256: hash })
        expect(local.sql.prepare('SELECT hash FROM sync_blob_persisted_ack WHERE hash=?').get(hash)).toEqual({ hash })
      }
      expect((await session.pushOperations(rows)).acceptedOperationIds).toEqual(rows.map(row => row.operationId))
    } finally { await session.close(); await server.close() }
  })

  it('收到签名日志后断开，重开文件库从后续待办页取回必需原件和延迟正文', async () => {
    const open = profile()
    const local = open()
    const server = new SyncServerHttp({ databasePath: join(local.dir, 'reconnect.db'), port: 0, blobDirectory: join(local.dir, 'cloud') })
    const { deviceId, owner } = authorizeMember(local, server)
    const { port } = await server.listen()
    const connect = () => new SyncHttpEndpointSession({ baseUrl: 'http://127.0.0.1:' + port, syncSpaceId: 'space', deviceId,
      signer: material => local.keys.signBase64(deviceId, material) })
    let session = connect()
    try {
      const { bodies, rows } = oldHistory(local)
      local.identity.insertMapping({ syncSpaceId: 'space', entityType: 'article', localId: 'article', syncId: 'article',
        generation: 0, canonicalKey: null, createdAt: 1, updatedAt: 1 })
      for (const { text, ref } of bodies) {
        const { hash, totalBytes } = ref.manifest
        await session.pushBlob({ hash, totalBytes, bytes: Buffer.from(text), offset: 0, isFinal: true })
      }
      const ids = rows.map(row => row.operationId)
      expect((await session.pushOperations(rows)).acceptedOperationIds).toEqual(ids)
      const proof = makeAuth(local.keys, { ...owner, authSequence: 2, objectType: 'AUTH_STABILITY_CHECKPOINT',
        payload: { acceptedPrefixByActorLane: { AI_HISTORY: { writer: rows.length } } } })
      server.store.appendAuthObjects('space', [proof])
      const page = await session.requestOperations([{ replicationLaneId: 'AI_HISTORY', actorIncarnationId: 'writer',
        fromSequence: 1, toSequence: rows.length }])
      const { apply } = sessionSources(local)
      expect(apply.ingest(page.operations, { resolvePeerKey: local.state.findPeer.bind(local.state) }).acceptedOperationIds).toEqual(ids)
      await session.acknowledgeReceived(apply.getCoverage('space').received)
      await session.close()
      local.db.close()
      const next = open()
      session = connect()
      const result = await new SyncSessionCoordinator(sessionSources(next)).run('space', session, {
        resolvePeerKey: next.state.findPeer.bind(next.state), maxOperations: 1
      })
      expect(result.pulledOperationIds).toEqual([])
      expect(result.appliedOperationIds).toEqual(ids)
      expect(next.state.getCoverage('space').applied.AI_HISTORY?.writer).toBe(rows.length)
      verifyHistoryBodies(next)
    } finally { await session.close(); await server.close() }
  })
})

/** 接收和物化是两种不同的完成事实，直接核对各自的业务列。 */
function verifyHistoryBodies({ sql }: Local): void {
  expect(sql.prepare('SELECT content_snapshot,prompt_content_snapshot FROM llm_context_refs').get())
    .toEqual({ content_snapshot: '正文😀:context_snapshot', prompt_content_snapshot: '正文😀:context_prompt_snapshot' })
  expect(sql.prepare('SELECT text_snapshot FROM llm_evidence_blocks').get()?.text_snapshot).toBe('正文😀:evidence_text')
  expect(sql.prepare('SELECT quote_snapshot FROM llm_citation_refs').get()?.quote_snapshot).toBe('正文😀:citation_quote')
  expect(sql.prepare('SELECT original_content FROM llm_conversation_articles').get()?.original_content).toBe('正文😀:conversation_article_original')
  expect(sql.prepare('SELECT result_content FROM llm_tool_calls').get()?.result_content).toBe('正文😀:tool_result')
}

describe('会话的持久边界', () => {
  it.each([true, false])('中继缺件不阻塞其他域入站与正文补取，云端有副本：%s', async available => {
    const local = profile()()
    const server = new SyncServerHttp({ databasePath: join(local.dir, 'relay.db'), port: 0 })
    const { session, ref } = await memberBody(local, server)
    try {
      const sources = sessionSources(local)
      const { ids, chunk, text, group } = await relayContext(local, session, sources.apply)
      if (available) await session.pushBlob(chunk)
      const transfer = vi.spyOn(session, 'fetchBlob')
      const coordinator = new SyncSessionCoordinator(sources)
      const options = { resolvePeerKey: local.state.findPeer.bind(local.state) }
      const firstRun = coordinator.run('space', session, options)
      if (available) {
        const first = await firstRun
        expect(first.status).toBe('MORE_WORK')
        expect(first.appliedOperationIds).toContain(group.operationId)
        expect(first.pushedOperationIds).toHaveLength(1)
        for (const id of ids) expect(first.pushedOperationIds).not.toContain(id)
      } else {
        // 双方都缺件不能触发调度器每秒重跑；本轮入站记录和真实远端向量仍须正确。
        await expect(firstRun).rejects.toThrow('Relay body still unavailable after refill')
      }
      expect(transfer).toHaveBeenCalledWith(chunk.hash, expect.anything())
      expect(local.sql.prepare("SELECT name FROM groups WHERE name='From cloud'").get()).toBeDefined()
      expect((await session.getRemoteStateVector()).coverage.received.AI_HISTORY?.writer).toBeUndefined()
      expect((await session.getBlobStatus(ref.manifest.hash))?.complete).toBe(true)
      expect(local.sql.prepare("SELECT content_snapshot FROM llm_context_refs WHERE id='A'").get()?.content_snapshot)
        .toBe(available ? text : '')
      const ack = local.sql.prepare('SELECT hash FROM sync_blob_persisted_ack WHERE hash=?')
      expect(ack.get(chunk.hash)).toBeUndefined()

      // 云端也缺件时以另一端提供的真实字节补齐；下一轮按原始 Received 重选整个尾段。
      if (!available) {
        const other = await exchange(local)
        await other.session.pushBlob!(chunk)
        await other.io.refill(1)
      }
      expect(local.sql.prepare("SELECT content_snapshot FROM llm_context_refs WHERE id='A'").get()?.content_snapshot).toBe(text)
      const post = session.pushOperations.bind(session)
      vi.spyOn(session, 'pushOperations').mockImplementationOnce(async batch => {
        expect(ack.get(chunk.hash)).toBeDefined()
        expect((await session.getBlobStatus(chunk.hash))?.complete).toBe(true)
        return post(batch)
      })
      const second = await coordinator.run('space', session, options)
      expect(second.pushedOperationIds).toEqual(ids)
      expect((await session.getRemoteStateVector()).coverage.received.AI_HISTORY?.writer).toBe(2)
    } finally { await session.close(); await server.close() }
  })
  it('成员 POST 成功但丢失回执时云端已持有正文，重连无需重推日志', async () => {
    const local = profile()()
    const server = new SyncServerHttp({ databasePath: join(local.dir, 'server.db'), port: 0 })
    const { session, actor, ref } = await memberBody(local, server)
    try {
      const post = session.pushOperations.bind(session)
      const sent = vi.spyOn(session, 'pushOperations').mockImplementationOnce(async batch => {
        await post(batch)
        throw new Error('connection lost after POST')
      })
      const first = await exchange(local, session)
      await expect(first.push.send()).rejects.toThrow('connection lost after POST')
      expect((await session.getRemoteStateVector()).coverage.received.AI_HISTORY?.[actor.actorIncarnationId]).toBe(1)
      expect(await session.getBlobStatus(ref.manifest.hash)).toMatchObject({ complete: true, receivedPrefixSha256: ref.manifest.hash })
      await (await exchange(local, session)).push.send()
      expect(sent).toHaveBeenCalledTimes(1)
    } finally { await session.close(); await server.close() }
  })

  it('只有冷启动重领 FETCHING，正常会话重建不干扰在途下载', async () => {
    const open = profile()
    const first = open()
    const { chunk, text } = missingContexts(first)
    first.blobState.markFetching(chunk.hash)
    await exchange(first)
    expect(new DesktopSyncBlobStateService(first.sql).listRetryableReferencedBlobs('space')).toEqual([])
    first.db.close()
    const next = open()
    next.blobState.recoverInterruptedDownloads()
    expect(next.blobState.listRetryableReferencedBlobs('space')).toHaveLength(1)
    const { io, session } = await exchange(next)
    await session.pushBlob!(chunk)
    await io.refill(1)
    expect(next.sql.prepare('SELECT content_snapshot FROM llm_context_refs ORDER BY id').all()
      .map(row => row.content_snapshot)).toEqual([text, text, ''])
    expect(next.blobState.listRetryableReferencedBlobs('space')).toEqual([])
  })

  it('本批只传 B 的正文时，之前缺件的 A 同时回填，旧代保留空值', async () => {
    const local = profile()()
    const { text, ref, chunk } = missingContexts(local)
    const { session, io } = await exchange(local)
    await session.pushBlob!(chunk)
    const owner = local.blobState.referencesForHash('space', chunk.hash).find(row => row.ownerEntitySyncId === 'B')!
    await io.fetch({ manifest: ref.manifest, references: [owner] }, true, 'body unavailable')
    expect(local.sql.prepare('SELECT content_snapshot FROM llm_context_refs ORDER BY id').all()
      .map(row => row.content_snapshot)).toEqual([text, text, ''])
    expect(local.blobState.listRetryableReferencedBlobs('space')).toEqual([])
  })
  it.each([true, false])('无尾日志首装物化所有有效正文，文件此前已存在：%s', async existing => {
    const local = profile()()
    const { ref, text, session, bodies, receive } = await articles(local)
    if (existing) local.blobs.putUtf8Text(ref, text)
    const fetch = vi.spyOn(session, 'fetchBlob')
    await receive()
    expect(bodies()).toEqual([text, text, null, null])
    expect(fetch).toHaveBeenCalledTimes(existing ? 0 : 1)
    expect(local.blobState.listRetryableReferencedBlobs('space')).toEqual([])
  })

  it('一个 owner 写入失败会回滚整组，文件命中也不能把失败标成 READY', async () => {
    const local = profile()()
    const { bodies, receive, ref, text } = await articles(local)
    local.blobs.putUtf8Text(ref, text)
    local.sql.exec(`CREATE TRIGGER fail_body BEFORE UPDATE OF full_content_html ON articles WHEN NEW.id='b'
      BEGIN SELECT RAISE(ABORT, 'body write failed'); END`)
    await expect(receive()).rejects.toThrow('body write failed')
    expect(bodies()).toEqual(['旧正文', null, null, null])
    expect(local.blobState.listRetryableReferencedBlobs('space')).toHaveLength(1)
  })

  it('下载期间暂停正文域时不回填，即使同一 hash 仍有其他域的引用', async () => {
    const local = profile()()
    const { bodies, receive, session, ref } = await articles(local)
    local.blobState.addReference('space', {
      replicationLaneId: 'AI_HISTORY', ownerEntityType: 'context_ref', ownerEntitySyncId: 'ctx',
      ownerEntityGeneration: 0, referenceKind: 'context_snapshot', hash: ref.manifest.hash
    })
    const fetch = session.fetchBlob.bind(session)
    vi.spyOn(session, 'fetchBlob').mockImplementation(async (hash, range) => {
      const response = await fetch(hash, range)
      new SyncLocalLanePolicy(local.sql).set('space', 'ARTICLE_STATE', 'PAUSED')
      return response
    })
    await expect(receive()).rejects.toThrow('LANE_POLICY_BLOCKED')
    expect(bodies()).toEqual(['旧正文', null, null, null])
  })

  it('同一历史只推一次，明确回退后按对端真实覆盖恢复', async () => {
    const local = profile()()
    signedTail(local)
    const { push, session, scope } = await exchange(local)
    const send = vi.spyOn(session, 'pushOperations')
    await push.send()
    await push.send()
    expect(send).toHaveBeenCalledTimes(1)
    const state = await session.getRemoteStateVector()
    state.coverage.received = {}
    vi.spyOn(session, 'getRemoteStateVector').mockResolvedValue(state)
    await scope.refresh(true)
    await push.send()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('新收到的日志须等待未观察的 Genesis；持久 Received 不意味着已投影', async () => {
    const source = profile()()
    const operation = signedTail(source)
    const { runtime, state, control, signer, builder } = profile()()
    const target = control.prepareSpace(1, 'space', 1)
    const publicKeySpkiBase64 = source.signer.publicKeySpkiBase64(operation.authorDeviceId)
    state.registerPeer({ syncSpaceId: 'space', deviceId: operation.authorDeviceId,
      publicKeySpkiBase64, status: 'ACTIVE', authEpoch: 0, updatedAt: 1 })
    new DesktopAuthLedgerService(runtime, state).append('space', source.runtime.listAuthObjects('space'), 2)
    const hub = new SyncMemoryHub()
    hub.registerMember('space', operation.authorDeviceId, publicKeySpkiBase64)
    const session = hub.session('space', target.deviceId)
    await session.pushOperations([toSyncOperationEnvelope(operation)])
    const business = vi.fn()
    const apply = new SyncApplyCoordinator(runtime, state, { apply: business, canApplyProvisionally: () => true })
    const result = await new SyncSessionCoordinator({ runtime, state, signer, builder, apply }).run('space', session,
      { maxBatches: 1, resolvePeerKey: () => ({ publicKeySpkiBase64, status: 'ACTIVE', authEpoch: 0 }) })
    expect(result.status).toBe('MORE_WORK')
    expect(state.getCoverage('space').received.ARTICLE_STATE).toEqual({ [operation.actorIncarnationId]: 1 })
    expect(state.getCoverage('space').applied).toEqual({})
    expect(business).not.toHaveBeenCalled()
  })

  it.each(['shard', 'body', 'complete'])('未交付即重启，离线维护校验可恢复性：%s', scenario => {
    const open = profile()
    const initial = open()
    const { operation, bundle, ref } = promote(initial)
    initial.db.close()
    const local = open()
    if (scenario === 'shard') local.sql.prepare(`UPDATE sync_snapshot_shard SET entity_state_json='[{}]'
      WHERE snapshot_bundle_id=? AND replication_lane_id='ARTICLE_STATE'`).run(bundle)
    if (scenario === 'body') local.blobs.remove(ref.manifest.hash)
    const compact = () => local.maintenance.local('space', 9)
    if (scenario !== 'complete') {
      expect(compact).toThrow(/SNAPSHOT_(BODY_)?CORRUPTED/)
      expect(local.runtime.findOperation(operation.operationId)).not.toBeNull()
      expect(local.state.getCoverage('space').stableGc).toEqual({})
      return
    }
    compact()
    expect(local.runtime.findOperation(operation.operationId)).toBeNull()
    expect(local.state.getCoverage('space').stableGc.ARTICLE_STATE).toEqual({ [operation.actorIncarnationId]: 1 })
    expect(local.sql.prepare('SELECT COUNT(*) AS n FROM sync_blob_persisted_ack').get()?.n).toBe(0)
  })
})

/** 使用正式签名、序号和作者因果向量，C 只观察 A，使本来败选的 B 再次胜出。 */
function signedBody(keys: DesktopSyncDeviceSigningKeyStore, grant: string, actor: 'A' | 'B' | 'C') {
  const ref = articleFullContentBlobRef(actor)
  const payloadJson = canonicalJsonValue({ field: ref.field, value: ref.manifest.hash, blobRefs: [ref] })
  const lanes = actor === 'C' ? [{ replicationLaneId: 'ARTICLE_STATE', actors: [{ actorIncarnationId: 'A', prefix: 1 }] }] : []
  const op: SyncOperationRecord = {
    operationId: operationId({ syncSpaceId: 'space', actorIncarnationId: actor, replicationLaneId: 'ARTICLE_STATE', sequence: 1 }),
    syncSpaceId: 'space', authorDeviceId: 'author',
    actorIncarnationId: actor, replicationLaneId: 'ARTICLE_STATE', sequence: 1, logicalClock: { A: 10, B: 9, C: 1 }[actor],
    causalContextJson: canonicalJsonValue({ lanes, schemaVersion: 1 }), dependencyDotsJson: '[]', entityType: 'article',
    entitySyncId: 'article', entityGeneration: 0, operationType: 'FIELD_SET', payloadSchemaVersion: 1, payloadJson,
    schemaVersion: 1, authGrantId: grant, authEpoch: 0, createdWallClock: 1, payloadHash: sha256Hex(payloadJson),
    signingDigest: '', authorSignature: null, buildStatus: 'SIGNED', createdAt: 1, updatedAt: 1
  }
  return toSyncOperationEnvelope({ ...op, signingDigest: operationSigningDigest(op),
    authorSignature: keys.signBase64('author', operationSigningMaterial(op)) })
}

/** 创建一个有完整检查点的远端作者，按真实接收顺序应用前两篇正文。 */
function pendingWinner(local: Local) {
  const { runtime, state, sql, control, identity, keys, blobs } = local
  control.prepareSpace(1, 'space', 1)
  control.markActive(1, 2)
  sql.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
    VALUES('feed',1,'1$origread_app_default_group','Feed','https://example.com/rss','rss',1,1);
    INSERT INTO articles(id,account_id,feed_id,title,created_at,updated_at) VALUES('article',1,'feed','Title',1,1)`)
  identity.insertMapping({ syncSpaceId: 'space', entityType: 'article', localId: 'article',
    syncId: 'article', canonicalKey: null, generation: 0, createdAt: 1, updatedAt: 1 })
  const profile = { syncSpaceId: 'space', authEpoch: 0, authorDeviceId: 'author', ownerDeviceId: 'author' }
  state.registerPeer({ syncSpaceId: 'space', deviceId: 'author', publicKeySpkiBase64: keys.publicKeySpkiBase64('author'),
    status: 'ACTIVE', authEpoch: 0, updatedAt: 1 })
  const root = makeAuth(keys, { ...profile, objectType: 'SPACE_ROOT', payload: {} })
  const checkpoint = makeAuth(keys, { ...profile, authSequence: 1, objectType: 'AUTH_STABILITY_CHECKPOINT',
    payload: { acceptedPrefixByActorLane: { ARTICLE_STATE: { A: 1, B: 1, C: 1 } } } })
  new DesktopAuthLedgerService(runtime, state).append('space', [root, checkpoint])
  const apply = new SyncApplyCoordinator(runtime, state, new DesktopSyncBusinessApplier(sql, state, { files: blobs }))
  for (const actor of ['A', 'B', 'C'] as const) {
    const envelope = signedBody(keys, root.authObjectId, actor)
    blobs.putUtf8Text(articleFullContentBlobRef(actor), actor)
    expect(apply.ingest([envelope], { resolvePeerKey: (space, id) => state.findPeer(space, id) }).rejected).toEqual([])
    if (actor !== 'C') expect(apply.applyPending('space').appliedOperationIds).toEqual([envelope.operationId])
  }
  return apply
}

it('正文历史胜者缺件时不确认应用，重开文件库后按真实胜者拉取并重放', async () => {
  const open = profile()
  const first = open()
  const apply = pendingWinner(first)
  const c = operationId({ syncSpaceId: 'space', actorIncarnationId: 'C', replicationLaneId: 'ARTICLE_STATE', sequence: 1 })
  const { hash, totalBytes } = articleFullContentBlobRef('B').manifest
  first.blobs.remove(hash)
  expect(apply.applyPending('space').deferredOperationIds).toEqual([c])
  expect(first.sql.prepare("SELECT full_content_html FROM articles WHERE id='article'").get()?.full_content_html).toBeNull()
  expect(first.state.getCoverage('space').applied.ARTICLE_STATE?.C ?? 0).toBe(0)
  first.db.close()
  const next = open()
  expect(next.state.findInbox(c)).toMatchObject({ state: 'PENDING', lastError: 'BLOB_MISSING:' + hash })
  const { session, pull } = await exchange(next)
  await session.pushBlob!({ hash, totalBytes, offset: 0, bytes: Buffer.from('B'), isFinal: true })
  const fetch = vi.spyOn(session, 'fetchBlob')
  await pull.prepare()
  expect(fetch.mock.calls.map(call => call[0])).toEqual([hash])
  expect(next.sql.prepare("SELECT full_content_html FROM articles WHERE id='article'").get()?.full_content_html).toBe('B')
  expect(next.sql.prepare("SELECT hash FROM sync_blob_reference WHERE owner_entity_type='article'").all()).toEqual([{ hash }])
  expect(next.state.findInbox(c)?.state).toBe('APPLIED')
  expect(next.state.getCoverage('space').applied.ARTICLE_STATE?.C).toBe(1)
})

/** 使用正式分页捕获及签名，不把共享物理行的临时收藏固化为另一个身份的永久 Genesis。 */
function aliasCapture(local: Local) {
  const { sql, runtime, control, dir, keys, blobs, state, builder } = local
  const store = new SyncPagedSnapshotStore(sql)
  const genesis = new DesktopGenesisSnapshotService({ runtime, coordinator: control,
    articleFilters: new ArticleFilterRepository(join(dir, 'filters.json'), sql), operationBuilder: builder,
    signingKeys: keys, signer: local.signer, localBlobStore: blobs, pagedGenesis: { store } })
  const cut = genesis.runPaged({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'alias-capture', now: 10 })
  return { store, snapshotBundleId: cut.snapshotBundleId }
}

/** 给同一物理文章准备两个独立的零代 Genesis 寄存器和一个尚未稳定的真实签名字段。 */
function provisionalStar(local: Local, aliasAuthor = false) {
  const { runtime, state, sql, identity, keys, blobs } = local
  sql.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
    VALUES('feed',1,'1$origread_app_default_group','Feed','https://example.com/rss','rss',1,1);
    INSERT INTO articles(id,account_id,feed_id,title,is_starred,created_at,updated_at) VALUES('article',1,'feed','Title',0,1,1)`)
  const first = local.genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'initial-alias', now: 1 })
  const id = identity.findByLocalId('space', 'article', 'article')!.syncId
  const alias = 'alias-article'
  new DesktopSyncAliasResolver(sql, state).applyEdge('space', { targetEntityType: 'article',
    leftSyncId: id, leftGeneration: 0, rightSyncId: alias, rightGeneration: 0 })
  for (const entitySyncId of [id, alias]) {
    const versionToken = SyncVersionToken.genesis(first.genesisBaselineId, { lane: 'ARTICLE_STATE', entitySyncId, fieldId: 'isStarred' })
    state.fields.upsert({ syncSpaceId: 'space', entityType: 'article', entitySyncId, entityGeneration: 0,
      fieldId: 'isStarred', valueJson: 'false', versionToken, sourceOperationId: null, updatedAt: 1 })
  }
  const owner = runtime.findDeviceIdentity()!.deviceId
  const grant = makeAuth(keys, { syncSpaceId: 'space', authEpoch: 0, authSequence: 1,
    objectType: 'MEMBER_GRANT', authorDeviceId: owner, ownerDeviceId: owner, targetDeviceId: 'author',
    payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('author') } })
  new DesktopAuthLedgerService(runtime, state).append('space', [grant])
  const payloadJson = '{"field":"isStarred","value":true}'
  const op: SyncOperationRecord = {
    operationId: operationId({ syncSpaceId: 'space', actorIncarnationId: 'peer', replicationLaneId: 'ARTICLE_STATE', sequence: 1 }),
    syncSpaceId: 'space', authorDeviceId: 'author',
    actorIncarnationId: 'peer', replicationLaneId: 'ARTICLE_STATE', sequence: 1, logicalClock: 1,
    causalContextJson: '{"lanes":[],"schemaVersion":1}', dependencyDotsJson: '[]', entityType: 'article',
    entitySyncId: aliasAuthor ? alias : id, entityGeneration: 0, operationType: 'FIELD_SET', payloadSchemaVersion: 1, payloadJson,
    schemaVersion: 1, authGrantId: grant.authObjectId, authEpoch: 0, createdWallClock: 1, payloadHash: sha256Hex(payloadJson),
    signingDigest: '', authorSignature: null, buildStatus: 'SIGNED', createdAt: 1, updatedAt: 1
  }
  const envelope = toSyncOperationEnvelope({ ...op, signingDigest: operationSigningDigest(op),
    authorSignature: keys.signBase64('author', operationSigningMaterial(op)) })
  const apply = new SyncApplyCoordinator(runtime, state, new DesktopSyncBusinessApplier(sql, state, { files: blobs }))
  expect(apply.ingest([envelope], { resolvePeerKey: (space, device) => state.findPeer(space, device) }).rejected).toEqual([])
  expect(apply.applyPending('space').appliedOperationIds).toEqual([op.operationId])
  expect(state.findInbox(op.operationId)?.authorizationState).toBe('PROVISIONAL_AUTHORIZED')
  return { alias, id, apply, envelope }
}

it('WORKING 捕获保留同代各身份原始寄存器，不把临时收藏变成兄弟身份的 Genesis', () => {
  const local = profile()()
  const { alias, id, apply } = provisionalStar(local)
  const starred = () => local.sql.prepare("SELECT is_starred FROM articles WHERE id='article'").get()?.is_starred
  expect(starred()).toBe(1)
  const { store, snapshotBundleId } = aliasCapture(local)
  const scope = { snapshotBundleId, lane: 'ARTICLE_STATE', entityType: 'article', generation: 0 }
  const values = (entitySyncId: string) => [...store.records({ ...scope, entitySyncId, kind: 'FIELD_VERSION', fieldId: 'isStarred' })]
    .map(record => record.value.valueJson)
  expect(values(alias)).toEqual(['false'])
  expect(values(id)).toContain('true')
  apply.applyRevocationRollback('space', { deviceId: 'author', coverage: {} })
  expect(starred()).toBe(0)
})

// WORKING 安装仅选择本例真实存在的阅读库及两个必需的核心域。
const READER_LANES = new Set(['CORE_META', 'AUTH', 'LIBRARY', 'ARTICLE_STATE'])

it('旧 raw 只恢复切点时同根实际安装过的域，不借当前回执扩域', () => {
  const source = profile()()
  const remote = source.genesis.run({ localAccountId: 1, syncSpaceId: 'space' })
  const target = legacyReader(source)
  const bundle = source.genesis.exportWire(remote.snapshotBundleId)
  target.installer.install(1, bundle, { selectedLanes: READER_LANES })
  target.control.beginGenesisCapture(1, 'old')
  const cut = target.control.captureGenesisCut(1)
  const previous = new SyncRawSnapshotFreeze(target.sql)
  previous.capture(cut.crossDbCutId)
  target.sql.exec(`UPDATE sync_recovery_capsule SET recovery_state_json=json_set(recovery_state_json,'$.installedLanes',json('["CONFIG"]'))
    WHERE capsule_id='snapshot-install:space'`)
  const store = target.genesis.pagedSnapshotStore
  const bundleId = 'snapshot:' + cut.genesisBaselineId
  target.runtime.writeTransaction(() => freezeObservations(target, store, { previous, account: 1, cut, bundleId, now: 12 }))
  const ids = (lane: string) => [...store.records({ snapshotBundleId: bundleId, lane, kind: 'GENESIS' })].map(row => row.value.genesisBaselineId)
  expect(ids('AUTH')).toEqual([remote.genesisBaselineId])
  expect(ids('CONFIG')).toEqual([])
})

it('旧端安装因更高本机代次拒绝后，空前缀的远端订阅也必须合并到反向发布', async () => {
  const local = profile()()
  const { genesis, runtime, identity, sql, state, signer } = local
  sql.exec(`INSERT INTO groups(id,account_id,name,sort_order,is_default) VALUES('revive',1,'Revived',1,0);
    INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
    VALUES('remote',1,'1$origread_app_default_group','Remote','https://example.org/feed','rss',1,1)`)
  const first = genesis.run({ localAccountId: 1, syncSpaceId: 'space', now: 1 })
  const lanes = new Set(['CORE_META', 'AUTH', 'LIBRARY'] as const)
  const older = genesis.exportWire(first.snapshotBundleId, lanes)
  expect(older.coverage).toEqual({})
  const id = identity.findByLocalId('space', 'feed', 'remote')!.syncId
  sql.prepare('DELETE FROM feeds WHERE id=?').run('remote')
  const group = identity.findByLocalId('space', 'group', 'revive')!
  identity.updateMappings([{ ...group, generation: 1 }])
  const { session, blobs, scope, push } = await exchange(local)
  await session.pushSnapshot!(older)
  const installer = createSnapshotInstaller({ database: sql, runtime, state })
  const snapshots = new LegacySessionSnapshots({ runtime, genesis, installer, blobs, session, peer: 'cloud',
    report: async () => { await scope.refresh() } }, { space: 'space', now: 10, streaming: false, acceptsRecovery: true })
  await snapshots.restore({ lanes, localAccountId: 1, pushOperations: () => push.send(),
    retained: async () => { await scope.refresh(); return scope.coverage.retained },
    accept: async bundle => new DesktopAuthLedgerService(runtime, state).issueStabilityCheckpoint('space', signer,
      { now: 10, acceptedSnapshotBundleId: bundle })! })
  const published = await session.getLatestSnapshot({ lanes: [...lanes] })
  expect(published?.snapshotBundleId).toContain(':merge:')
  const library = published!.shards.find(shard => shard.replicationLaneId === 'LIBRARY')!
  expect(JSON.parse(library.entityStateJson).entities).toContainEqual(expect.objectContaining({ entitySyncId: id }))
})

it('订阅删除与对端新增正文并发，复活订阅不能继承旧代文章、字段和 Blob', () => {
  const { sql, identity, genesis, state } = profile()()
  const input = { localAccountId: 1, syncSpaceId: 'space' }
  sql.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
    VALUES('parent',1,'1$origread_app_default_group','Parent','https://example.org/feed','rss',1,1);
    INSERT INTO articles(id,account_id,feed_id,title,full_content_html,created_at,updated_at)
    VALUES('child',1,'parent','New article','article body',1,1)`)
  const first = genesis.run({ ...input, now: 1 })
  const selectedLanes = new Set(['CORE_META','AUTH','LIBRARY','ARTICLE_STATE'] as const)
  const remote = genesis.exportWire(first.snapshotBundleId, selectedLanes)
  const feed = identity.findByLocalId('space', 'feed', 'parent')!
  const article = identity.findByLocalId('space', 'article', 'child')!
  const versionToken = SyncVersionToken.operation('writer', 'LIBRARY', 1)
  state.recordTombstone({
    syncSpaceId: 'space', entityType: 'feed', entitySyncId: feed.syncId, generation: 0, versionToken,
    deletedAt: 2
  })
  identity.updateMappings([{ ...feed, generation: 1 }])
  sql.prepare('DELETE FROM articles WHERE id=?').run('child')
  const local = genesis.run({ ...input, now: 3 })
  const merged = genesis.mergeRecoverySnapshot({ localSnapshotBundleId: local.snapshotBundleId, selectedLanes, now: 4,
    target: { manifest: remote, load: lane => remote.shards.find(shard => shard.replicationLaneId === lane)! } })
  const shard = genesis.exportStreamShard(merged, 'ARTICLE_STATE')
  expect(JSON.parse(shard.entityStateJson).entities).toEqual([])
  expect(JSON.parse(shard.fieldVersionStateJson)).toEqual([])
  expect(JSON.parse(shard.blobReferenceIndexJson!)).toEqual([])
  expect(JSON.parse(shard.blobManifestIndexJson!)).toEqual([])
  expect(JSON.parse(shard.deletionSummaryJson!)).toContainEqual({
    entityType: 'article', entitySyncId: article.syncId, generation: 0, versionToken, deletedAt: 2
  })
})

/** 新库按签名历史建立信任；安装和撤销均使用正式 apply，快照签名本身不代替原操作。 */
function legacyReader(source: Local) {
  const target = profile()()
  target.control.prepareSpace(1, 'space', 11)
  const deviceId = source.runtime.findDeviceIdentity()!.deviceId
  target.state.registerPeer({ syncSpaceId: 'space', deviceId, publicKeySpkiBase64: source.keys.publicKeySpkiBase64(deviceId),
    status: 'ACTIVE', authEpoch: 0, updatedAt: 11 })
  const business = new DesktopSyncBusinessApplier(target.sql, target.state, { files: target.blobs })
  const apply = new SyncApplyCoordinator(target.runtime, target.state, business)
  const ledger = new DesktopAuthLedgerService(target.runtime, target.state, apply)
  ledger.append('space', source.runtime.listAuthObjects('space'), 11)
  const installer = createSnapshotInstaller({ database: target.sql, runtime: target.runtime, state: target.state,
    businessApplier: business, apply })
  return { ...target, apply, ledger, installer, deviceId }
}

/** 旧格式不能伪造缺失的原作者。正常增量补齐后，尚在 PENDING 的操作可随真实前任一起原子安装。 */
function receiveStar(target: ReturnType<typeof legacyReader>, envelope: ReturnType<typeof provisionalStar>['envelope']) {
  const result = target.apply.ingest([envelope], { resolvePeerKey: (space, device) => target.state.findPeer(space, device) })
  expect(result.rejected).toEqual([])
  expect(target.state.findInbox(envelope.operationId)?.state).toBe('PENDING')
}

/** 终态拒绝仍已收到并处理，但不能作为已应用或可转发的日志。 */
function expectRevokedCoverage(state: SyncStateRepository): void {
  const coverage = state.getCoverage('space')
  expect(coverage.applied.ARTICLE_STATE?.peer ?? 0).toBe(0)
  expect(coverage.retained.ARTICLE_STATE?.peer ?? 0).toBe(0)
  expect(coverage.received.ARTICLE_STATE?.peer).toBe(1)
  expect(state.processedPrefix('space', 'ARTICLE_STATE', 'peer')).toBe(1)
}

it.each(['stable', 'bundle', 'stream'])('单包与流式按已验来源恢复临时收藏，目标端可撤销：%s', mode => {
  const source = profile()()
  const stable = mode === 'stable'
  const { id, alias, envelope } = provisionalStar(source, stable)
  if (stable) {
    new DesktopAuthLedgerService(source.runtime, source.state).issueStabilityCheckpoint('space', source.signer, { now: 5 })
    expect(source.state.findInbox(envelope.operationId)?.authorizationState).toBe('STABLE_AUTHORIZED')
  }
  const cut = source.genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'legacy-alias', now: 10 })
  const bundle = source.genesis.exportWire(cut.snapshotBundleId)
  const shard = bundle.shards.find(item => item.replicationLaneId === 'ARTICLE_STATE')!
  const versions = JSON.parse(shard.fieldVersionStateJson) as Array<Record<string, unknown>>
  const positives = versions.filter(item => item.fieldId === 'isStarred' && item.valueJson === 'true')
  expect(positives).toMatchObject([{ entitySyncId: stable ? alias : id, versionToken: SyncVersionToken.operation('peer', 'ARTICLE_STATE', 1) }])
  const target = legacyReader(source)
  const install = () => mode === 'stream'
    ? target.installer.installStream(1, source.genesis.exportStreamManifest(cut.snapshotBundleId),
      { load: lane => source.genesis.exportStreamShard(cut.snapshotBundleId, lane), now: 12, selectedLanes: READER_LANES })
    : target.installer.install(1, bundle, { now: 12, selectedLanes: READER_LANES })
  if (!stable) {
    expect(install).toThrow('lacks original signed operation')
    expect(target.state.getCoverage('space').applied.ARTICLE_STATE?.peer ?? 0).toBe(0)
    expect(target.sql.prepare('SELECT 1 FROM articles').get()).toBeUndefined()
    receiveStar(target, envelope)
  }
  install()
  expect(target.sql.prepare('SELECT is_starred FROM articles').all()).toEqual([{ is_starred: 1 }])
  const current = (key: string) => target.state.fields.find({
    syncSpaceId: 'space', entityType: 'article', entitySyncId: key, fieldId: 'isStarred'
  })
  expect(current(stable ? alias : id)?.valueJson).toBe('true')
  expect(current(stable ? id : alias)?.valueJson).toBe('false')
  if (stable) return
  expect(current(id)?.sourceOperationId).toBe(envelope.operationId)
  expect(target.state.findInbox(envelope.operationId)).toMatchObject({ state: 'APPLIED', authorizationState: 'PROVISIONAL_AUTHORIZED' })
  const beforeRevocation = target.state.getCoverage('space')
  expect(beforeRevocation.applied.ARTICLE_STATE?.peer).toBe(1)
  expect(beforeRevocation.retained.ARTICLE_STATE?.peer).toBe(1)
  const revoke = makeAuth(source.keys, { syncSpaceId: 'space', authEpoch: 0, authSequence: 2, objectType: 'MEMBER_REVOKE',
    authorDeviceId: target.deviceId, ownerDeviceId: target.deviceId, targetDeviceId: 'author', revokeCutoffByActorLane: {}, payload: {} })
  target.ledger.append('space', [revoke], 13)
  expect(target.state.findInbox(envelope.operationId)?.authorizationState).toBe('REVOKED')
  expect(target.sql.prepare('SELECT is_starred FROM articles').get()?.is_starred).toBe(0)
  expectRevokedCoverage(target.state)
  // 若完成事务读到的是撤销前的安装日志，旧包和分页共用的恢复入口不能把拒绝点算回应用或保留进度。
  target.runtime.transaction(() => restoreInstallCoverage(target.state,
    { syncSpaceId: 'space', selected: READER_LANES, now: 14 }, beforeRevocation))
  expectRevokedCoverage(target.state)
})

it('旧包缺同代真实前任时不借用兄弟身份的值，也不消耗 PENDING 原操作', () => {
  const source = profile()()
  const { id, envelope } = provisionalStar(source)
  source.sql.prepare("DELETE FROM sync_field_candidate WHERE entity_sync_id=? AND field_id='isStarred' AND source_operation_id IS NULL").run(id)
  const cut = source.genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'legacy-no-prior', now: 10 })
  const target = legacyReader(source)
  receiveStar(target, envelope)
  expect(() => target.installer.install(1, source.genesis.exportWire(cut.snapshotBundleId), { now: 12, selectedLanes: READER_LANES })).toThrow('lacks predecessor evidence')
  expect(target.state.findInbox(envelope.operationId)?.state).toBe('PENDING')
  expect(target.state.getCoverage('space').applied.ARTICLE_STATE?.peer ?? 0).toBe(0)
})

/** 用本机真实写入者和签名操作创建无成员、无检查点的复活快照，旧墓碑与新代同包存在。 */
function ownerRevival(source: Local) {
  const { sql, genesis, identity, runtime, state, witness, signer, builder, control } = source
  sql.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
    VALUES('feed',1,'1$origread_app_default_group','Feed','https://example.com/rss','rss',1,1);
    INSERT INTO articles(id,account_id,feed_id,title,is_starred,created_at,updated_at) VALUES('article',1,'feed','Title',0,1,1)`)
  const initial = genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'owner-first', now: 1 })
  const feed = identity.findByLocalId('space', 'feed', 'feed')!
  const article = identity.findByLocalId('space', 'article', 'article')!
  for (const row of [feed, article]) {
    state.recordTombstone({
      syncSpaceId: 'space', entityType: row.entityType, entitySyncId: row.syncId, generation: row.generation,
      versionToken: 'removed', deletedAt: 2
    })
    identity.updateMappings([{ ...row, generation: row.generation + 1, updatedAt: 3 }])
  }
  const context = control.currentWritableContext(1, 4)!
  const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
  runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', { now: 5,
    entityType: 'article', entitySyncId: article.syncId, entityGeneration: article.generation + 1,
    mutationType: 'FIELD_SET', payloadJson: '{"field":"isStarred","value":true}'
  }))
  builder.buildPending('space', 1, 6)
  signer.signPending('space', 1, 7)
  const op = runtime.listSignedOperations('space')[0]!
  new DesktopSyncBusinessApplier(sql, state, {}).apply(op)
  const revived = genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'owner-revived', now: 10 })
  return { feed, article, initial: genesis.exportWire(initial.snapshotBundleId), revived: genesis.exportWire(revived.snapshotBundleId) }
}

it('无检查点的单 OWNER 工作包复用被删订阅和文章的本机键，并重建完整父子行', () => {
  const source = profile()()
  const { feed, article, initial, revived } = ownerRevival(source)
  const target = legacyReader(source)
  target.installer.install(1, initial, { now: 12, selectedLanes: READER_LANES })
  const localFeed = target.identity.findBySyncId('space', 'feed', feed.syncId)!
  const localArticle = target.identity.findBySyncId('space', 'article', article.syncId)!
  target.sql.prepare('DELETE FROM articles WHERE id=?').run(localArticle.localId)
  target.sql.prepare('DELETE FROM feeds WHERE id=?').run(localFeed.localId)
  for (const row of [localFeed, localArticle]) target.state.recordTombstone({
    syncSpaceId: 'space', entityType: row.entityType, entitySyncId: row.syncId, generation: row.generation,
    versionToken: 'removed', deletedAt: 13
  })
  target.installer.install(1, revived, { now: 14, selectedLanes: READER_LANES })
  expect(target.sql.prepare('SELECT a.id,a.feed_id,a.is_starred FROM articles a JOIN feeds f ON f.id=a.feed_id').all())
    .toEqual([{ id: localArticle.localId, feed_id: localFeed.localId, is_starred: 1 }])
  for (const row of [localFeed, localArticle]) {
    expect(target.identity.findBySyncId('space', row.entityType, row.syncId)).toMatchObject({
      generation: row.generation + 1, localId: row.localId, canonicalKey: row.canonicalKey
    })
  }
  expect(target.state.fields.find({
    syncSpaceId: 'space', entityType: 'article', entitySyncId: article.syncId, fieldId: 'isStarred'
  })?.versionToken).toMatch(/^OPERATION_V1/)
  expect(() => target.installer.install(1, initial, { now: 15, selectedLanes: READER_LANES })).toThrow(/behind local generation/)
})

/** 采用 Android GenesisLibraryState / GenesisArticleState 的列表格式：只有父代次，自身代次保存在同片摘要和字段中。 */
function androidListShard(shard: SyncSnapshotShardWire): SyncSnapshotShardWire {
  const { entities } = JSON.parse(shard.entityStateJson) as { entities: LegacyEntity[] }
  if (shard.replicationLaneId === 'LIBRARY') {
    const groups = entities.filter(row => row.entityType === 'group')
      .map(row => ({ syncId: row.entitySyncId, name: row.fields.name }))
    const feeds = entities.filter(row => row.entityType === 'feed').map(({ entitySyncId, fields }) => ({
      syncId: entitySyncId, groupSyncId: fields.groupSyncId, groupGeneration: fields.groupGeneration, name: fields.name,
      icon: fields.icon, url: fields.url, sourceType: fields.sourceType, isNotification: fields.isNotification,
      isFullContent: fields.isFullContent, isBrowser: fields.isBrowser
    }))
    return { ...shard, entityStateJson: JSON.stringify({ schemaVersion: 1, groups, feeds }) }
  }
  if (shard.replicationLaneId !== 'ARTICLE_STATE') return shard
  const articles = entities.map(({ entitySyncId, fields }) => ({
    syncId: entitySyncId, feedSyncId: fields.feedSyncId, feedGeneration: fields.feedGeneration, title: fields.title,
    author: fields.author, link: fields.url, date: fields.publishedAt, description: fields.description, contentHtml: fields.contentHtml,
    imageUrl: fields.imageUrl, isUnread: fields.isUnread, isStarred: fields.isStarred, isReadLater: fields.isReadLater,
    fullContentHash: fields.fullContentHash
  }))
  return { ...shard, entityStateJson: JSON.stringify({ schemaVersion: 1, articles }) }
}

/** 转换后重新签名，矛盾代次也须通过真实完整性检查才会进入业务校验。 */
function androidBundle(source: Local, original: SyncSnapshotBundleWire, conflict = false) {
  const shards = original.shards.map(androidListShard).map(shard => {
    const generationSummaryJson = conflict && shard.replicationLaneId === 'ARTICLE_STATE'
      ? JSON.stringify(Object.fromEntries(Object.keys(JSON.parse(shard.generationSummaryJson!)).map(id => [id, 0])))
      : shard.generationSummaryJson
    const next = { ...shard, generationSummaryJson }
    return { ...next, contentHash: snapshotShardContentHash(next, original.hashSchemaVersion) }
  })
  const unsigned = { ...original, shards, rootHash: snapshotRootHash({ ...original, shards }), authorSignature: null }
  return { ...unsigned, authorSignature: source.keys.signBase64(original.authorDeviceId!, snapshotSigningMaterial(unsigned)) }
}

it.each(['bundle', 'stream'])('Android 旧列表按原身份重建订阅、文章与完整正文：%s', mode => {
  const source = profile()()
  const { initial, article, feed } = ownerRevival(source)
  const body = '<p>Android 正文</p>'
  source.sql.prepare("UPDATE articles SET url=?,published_at=?,full_content_html=? WHERE id='article'")
    .run('https://example.com/item', 123, body)
  const cut = source.genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'android-revived', now: 16 })
  const original = source.genesis.exportWire(cut.snapshotBundleId)
  const target = legacyReader(source)
  const options = { selectedLanes: READER_LANES, now: 17 }
  target.installer.install(1, initial, options)
  const before = readSnapshotInstallReady(target.sql, 'space')!
  const localArticle = target.identity.findBySyncId('space', 'article', article.syncId)!
  const localFeed = target.identity.findBySyncId('space', 'feed', feed.syncId)!
  target.sql.prepare('DELETE FROM articles WHERE id=?').run(localArticle.localId)
  target.sql.prepare('DELETE FROM feeds WHERE id=?').run(localFeed.localId)
  const ref = articleFullContentBlobRef(body)
  target.blobs.putUtf8Text(ref, body)
  const install = (bundle: SyncSnapshotBundleWire) => mode === 'stream'
    ? target.installer.installStream(1, snapshotStreamManifestFromBundle(bundle), { ...options,
      load: lane => bundle.shards.find(row => row.replicationLaneId === lane)! })
    : target.installer.install(1, bundle, options)
  expect(() => install(androidBundle(source, original, true))).toThrow('generation does not match')
  install(androidBundle(source, original))
  expect(target.identity.findBySyncId('space', 'feed', feed.syncId)).toMatchObject({ generation: 1, localId: localFeed.localId })
  expect(target.identity.findBySyncId('space', 'article', article.syncId)).toMatchObject({ generation: 1, localId: localArticle.localId })
  expect(target.sql.prepare('SELECT id,feed_id,full_content_html FROM articles').all()).toEqual([
    { id: localArticle.localId, feed_id: localFeed.localId, full_content_html: body }
  ])
  expect(target.runtime.snapshots.observedGenesisBaselinesByLane('space').ARTICLE_STATE)
    .toEqual(expect.arrayContaining([initial.genesisBaselineId, original.genesisBaselineId]))
  expect(() => target.installer.activateAfterTail(1, before)).toThrow('installed root')
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('STAGING')
})

/** 同一签名作者创建两条独立的流；先排序的 A 必须等待 Z 的首个 Dot。 */
function queuedOperation(local: Local, sample: SyncOperationRecord, dot: { actor: string; sequence: number; dependsOn?: { actor: string; sequence: number } }) {
  const { actor, sequence } = dot
  const prior = dot.dependsOn ?? (actor === 'A' && sequence === 1 ? { actor: 'Z', sequence: 1 } : undefined)
  const dependency = prior ? [{ actorIncarnationId: prior.actor, replicationLaneId: 'ARTICLE_STATE', sequence: prior.sequence }] : []
  const payloadJson = canonicalJsonValue({ field: 'isStarred', value: sequence !== 2 })
  const op = { ...sample, payloadJson, payloadHash: sha256Hex(payloadJson), actorIncarnationId: actor, sequence, logicalClock: sequence + 1,
    operationId: operationId({ syncSpaceId: 'space', actorIncarnationId: actor, replicationLaneId: 'ARTICLE_STATE', sequence }),
    dependencyDotsJson: JSON.stringify(dependency),
    signingDigest: '', authorSignature: null }
  const signed = { ...op, signingDigest: operationSigningDigest(op),
    authorSignature: local.keys.signBase64(op.authorDeviceId, operationSigningMaterial(op)) }
  expect(local.runtime.insertOperationIgnore(signed)).toBe(true)
  local.state.insertInbox(signed, JSON.stringify(toSyncOperationEnvelope(signed)))
  local.state.markApplied(signed.operationId)
  return signed
}

/** 正式固定视图、入站操作与持久重放队列，取消后可沿同一回执继续。 */
function pagedTail(count: number) {
  const open = profile()
  const local = open()
  const { envelope } = provisionalStar(local)
  const { store, snapshotBundleId } = aliasCapture(local)
  const manifest = JSON.parse(store.find(snapshotBundleId)!.manifestJson) as SyncPagedSnapshotManifest
  const sample = local.runtime.findOperation(envelope.operationId)!
  const { state, runtime } = local
  const last = runtime.transaction(() => {
    queuedOperation(local, sample, { actor: 'Z', sequence: 1 })
    for (let sequence = 1; sequence < count; sequence++) queuedOperation(local, sample, { actor: 'A', sequence })
    return queuedOperation(local, sample, { actor: 'A', sequence: count })
  })
  const previous = state.getCoverage('space')
  const applied: string[] = []
  // 关闭旧连接后只使用同一文件中的队列和已提交的拒绝记录，不能复用内存中的投影器。
  const prepare = (owner: Local, pages: SyncPagedSnapshotStore) => {
    const { state, runtime, sql: database } = owner
    const business = new DesktopSyncBusinessApplier(database, state, { files: owner.blobs })
    const deps = { state, runtime, database, budget: pages.lifecycle.budget, apply(op: SyncOperationRecord) {
      business.apply(op)
      applied.push(op.actorIncarnationId + ':' + op.sequence)
    } }
    pages.reserveInstallation(manifest)
    preparePagedTail(deps, manifest, previous)
    return { deps, replay: () => replayPagedTail(deps, manifest, previous) }
  }
  const restart = () => {
    local.db.close()
    const cold = open()
    return prepare(cold, new SyncPagedSnapshotStore(cold.sql))
  }
  return { ...prepare(local, store), local, applied, last, sample, restart }
}

it('分页长尾按序号跨批推进并重访阻塞的作者，取消不消耗断点', () => {
  const count = 257
  const { applied, replay } = pagedTail(count)
  const cancellation = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  Atomics.store(new Int32Array(cancellation), 0, 1)
  expect(() => withSnapshotCancellation(cancellation, replay)).toThrow('SNAPSHOT_JOB_CANCELLED')
  expect(applied).toEqual([])
  replay()
  replay()
  expect(applied).toEqual(['Z:1', ...Array.from({ length: count }, (_, index) => 'A:' + (index + 1))])
})

it.each([false, true])('入队后撤销只免除该 Dot 的重放义务，同根续装不复活旧值，先重启=%s', cold => {
  const tail = pagedTail(2)
  tail.deps.state.markRevoked(tail.last.operationId)
  if (!cold) tail.replay()
  const { deps: current, replay } = tail.restart()
  replay()
  expect(tail.applied).toEqual(['Z:1', 'A:1'])
  const coverage = current.state.getCoverage('space')
  expect(coverage.applied.ARTICLE_STATE?.A).toBe(1)
  expect(coverage.retained.ARTICLE_STATE?.A).toBe(1)
  expect(coverage.received.ARTICLE_STATE?.A).toBe(2)
  expect(current.state.processedPrefix('space', 'ARTICLE_STATE', 'A')).toBe(2)
  expect(current.database.prepare('SELECT replay_required,replayed FROM sync_paged_snapshot_tail WHERE operation_id=?')
    .get(tail.last.operationId)).toEqual({ replay_required: 0, replayed: 0 })
  expect(current.database.prepare("SELECT is_starred FROM articles WHERE id='article'").get()?.is_starred).toBe(1)
})

it('同一流能处理拒绝后的独立操作，但另一作者不能把拒绝当作已应用依赖', () => {
  const tail = pagedTail(3)
  const rejected = operationId({ syncSpaceId: 'space', actorIncarnationId: 'A', replicationLaneId: 'ARTICLE_STATE', sequence: 2 })
  tail.deps.state.markRevoked(rejected)
  queuedOperation(tail.local, tail.sample, { actor: 'B', sequence: 1, dependsOn: { actor: 'A', sequence: 2 } })
  const cold = tail.restart()
  expect(cold.replay).toThrow('unresolved causal dependencies')
  expect(tail.applied).toEqual(['Z:1', 'A:1', 'A:3'])
  expect(cold.replay).toThrow('unresolved causal dependencies')
  expect(cold.deps.state.getCoverage('space').applied.ARTICLE_STATE?.A).toBe(1)
})

/** 还原升级前的 READY 内容，覆盖本轮没有缺口、因而不会再次安装的恢复路径。 */
function legacyReceipt(target: ReturnType<typeof legacyReader>) {
  target.sql.prepare(`UPDATE sync_recovery_capsule SET recovery_state_json=json_remove(recovery_state_json,'$.authorDeviceId')
    WHERE capsule_id='snapshot-install:space'`).run()
  const old = readSnapshotInstallReady(target.sql, 'space')!
  expect(old.authorDeviceId).toBeUndefined()
  return old
}

/** 由仍获授权的 OWNER 转发签名原包，收件侧使用真实会话完成取证、验签和激活。 */
async function resumeLegacySession(target: ReturnType<typeof legacyReader>, bundle: SyncSnapshotBundleWire, mode: string) {
  const { runtime, state, signer, builder, apply, installer } = target
  const session = new SyncMemoryHub().session('space', runtime.findDeviceIdentity()!.deviceId)
  await session.pushSnapshot!(bundle)
  const hello = await session.negotiateProtocolAndCapabilities()
  session.negotiateProtocolAndCapabilities = async () => ({ ...hello, remoteDeviceId: target.deviceId,
    capabilities: { ...hello.capabilities, streamingSnapshots: mode === 'stream' } })
  if (mode === 'stream') {
    const latest = session.getLatestSnapshot.bind(session)
    session.getLatestSnapshotStreamManifest = async request => {
      const original = await latest(request)
      return original && snapshotStreamManifestFromBundle(original)
    }
    session.fetchSnapshotStreamShard = async (id, lane) => {
      expect(id).toBe(bundle.snapshotBundleId)
      return bundle.shards.find(row => row.replicationLaneId === lane)!
    }
    session.getLatestSnapshot = async () => { throw new Error('streaming cannot fetch the aggregate payload') }
  }
  return new SyncSessionCoordinator({ runtime, state, signer, builder, apply, installer }).run('space', session,
    { localAccountId: 1, resolvePeerKey: (space, device) => state.findPeer(space, device) })
}

it.each(['bundle', 'stream'])('跨版本旧 STAGING 只用同根原签名恢复作者，不重装基线：%s', async mode => {
  const source = profile()()
  const cut = source.genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'upgrade', now: 1 })
  const target = legacyReader(source)
  const bundle = source.genesis.exportWire(cut.snapshotBundleId)
  target.installer.install(1, bundle, { selectedLanes: READER_LANES, now: 13 })
  const old = legacyReceipt(target)
  expect(() => target.installer.activateAfterTail(1, { ...old, authorDeviceId: target.deviceId })).toThrow('original signed Snapshot')
  expect(() => target.installer.confirmLegacyAuthor({ bundle: { ...bundle, authorSignature: 'invalid' } })).toThrow('signature verification')
  await expect(resumeLegacySession(target, { ...bundle, snapshotBundleId: 'other' }, mode)).rejects.toThrow('original signed Snapshot')
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('STAGING')
  expect(readSnapshotInstallReady(target.sql, 'space')!.authorDeviceId).toBeUndefined()
  const install = vi.spyOn(target.installer, 'install')
  const stream = vi.spyOn(target.installer, 'installStream')
  await resumeLegacySession(target, bundle, mode)
  expect(readSnapshotInstallReady(target.sql, 'space')!.authorDeviceId).toBe(target.deviceId)
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('ACTIVE')
  expect(install).not.toHaveBeenCalled()
  expect(stream).not.toHaveBeenCalled()
})

it.each(['bundle', 'stream'])('旧快照作者授权撤销后，即使本机公钥仍为 ACTIVE，也不能激活或重装：%s', async mode => {
  const source = profile()()
  const cut = source.genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'author-grant', now: 1 })
  const target = legacyReader(source)
  const authorDeviceId = 'author'
  const owner = { syncSpaceId: 'space', authEpoch: 0, authorDeviceId: target.deviceId, ownerDeviceId: target.deviceId,
    targetDeviceId: authorDeviceId }
  const grant = makeAuth(source.keys, { ...owner, authSequence: 1, objectType: 'MEMBER_GRANT',
    payload: { publicKeySpkiBase64: source.keys.publicKeySpkiBase64(authorDeviceId) } })
  target.ledger.append('space', [grant], 12)
  const peer = target.state.findPeer('space', authorDeviceId)!
  const unsigned = { ...source.genesis.exportWire(cut.snapshotBundleId), authorDeviceId, authorSignature: null }
  const bundle = { ...unsigned, authorSignature: source.keys.signBase64(authorDeviceId, snapshotSigningMaterial(unsigned)) }
  const options = { selectedLanes: READER_LANES, now: 13 }
  const install = () => mode === 'bundle'
    ? target.installer.install(1, bundle, options)
    : target.installer.installStream(1, snapshotStreamManifestFromBundle(bundle), { ...options,
      load: lane => bundle.shards.find(row => row.replicationLaneId === lane)! })
  install()
  const ready = readSnapshotInstallReady(target.sql, 'space')!
  const revoke = makeAuth(source.keys, { ...owner, authSequence: 2, objectType: 'MEMBER_REVOKE',
    revokeCutoffByActorLane: {}, payload: {} })
  target.ledger.append('space', [revoke], 14)
  target.state.registerPeer({ ...peer, status: 'ACTIVE', updatedAt: 15 })
  expect(target.runtime.findActiveGrant('space', authorDeviceId)).toBeNull()
  expect(() => target.installer.activateAfterTail(1, ready)).toThrow('AUTH_REVOKED')
  expect(install).toThrow('not active in the AUTH ledger')
  const old = legacyReceipt(target)
  expect(target.runtime.findActiveGrant('space', target.deviceId)?.isOwner).toBe(true)
  expect(() => target.installer.activateAfterTail(1, old)).toThrow('original signed Snapshot')
  await expect(resumeLegacySession(target, bundle, mode)).rejects.toThrow('not active in the AUTH ledger')
  expect(target.runtime.findBinding(1)?.lifecycleState).toBe('STAGING')
})

/** 保留作者签名，单独替换一个测试分片后重新计算完整根。 */
function resignLegacy(source: Local, bundle: SyncSnapshotBundleWire, edit: (row: SyncSnapshotShardWire) => SyncSnapshotShardWire) {
  const shards = bundle.shards.map(edit).map(row => ({ ...row, contentHash: snapshotShardContentHash(row, bundle.hashSchemaVersion) }))
  const unsigned = { ...bundle, shards, rootHash: snapshotRootHash({ ...bundle, shards }), authorSignature: null }
  return { ...unsigned, authorSignature: source.keys.signBase64(bundle.authorDeviceId!, snapshotSigningMaterial(unsigned)) }
}

it('旧包反向发布时，已验签收藏的令牌映射必须带回原始时钟与向量', () => {
  const source = profile()()
  const { id, envelope } = provisionalStar(source)
  const cut = source.genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'legacy-token', now: 10 })
  const token = SyncVersionToken.operation('peer', 'ARTICLE_STATE', 1)
  const bundle = resignLegacy(source, source.genesis.exportWire(cut.snapshotBundleId), shard => {
    if (shard.replicationLaneId !== 'ARTICLE_STATE') return shard
    return { ...shard, fieldVersionStateJson: JSON.stringify({ ['article:' + id]: { isStarred: token } }) }
  })
  const receiver = legacyReader(source)
  receiveStar(receiver, envelope)
  receiver.state.fields.upsert({ syncSpaceId: 'space', entityType: 'article', entitySyncId: id, entityGeneration: 0,
    fieldId: 'isStarred', valueJson: 'false', sourceOperationId: null, updatedAt: 1,
    versionToken: SyncVersionToken.genesis('previous', { lane: 'ARTICLE_STATE', entitySyncId: id, fieldId: 'isStarred' }) })
  receiver.state.upsertCoverage({ space: 'space', lane: 'LIBRARY', actor: 'compacted' }, { stableGcPrefix: 4 })
  try {
    receiver.installer.install(1, bundle, { now: 12, selectedLanes: READER_LANES })
    throw new Error('expected recovery before overwriting compacted history')
  } catch (error) {
    // 必须由安装器返回已核实来源，合并阶段不能向发件人再取另一份证据。
    if (!(error instanceof SyncLocalRecoverySnapshotRequiredError)) throw error
    const target = bundle.shards.find(row => row.replicationLaneId === 'ARTICLE_STATE')!
    const local = { ...target, entityStateJson: '{"entities":[]}', fieldVersionStateJson: '[]' }
    const merged = mergeLegacyFields({ space: 'space', lane: 'ARTICLE_STATE', now: 13, local, target, deleted: [],
      verified: error.verified, localBaselineId: 'local', targetBaselineId: cut.genesisBaselineId })
    expect(merged.fieldVersions.find(row => row.versionToken === token)).toMatchObject({
      logicalClock: envelope.logicalClock, causalContextJson: envelope.causalContextJson
    })
  }
})

it('暂停文章域时，已签的 AUTH 只能保留单一账本', () => {
  const source = profile()()
  const { id } = provisionalStar(source)
  const cut = source.genesis.run({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'mixed-auth', now: 10 })
  const target = legacyReader(source)
  const selectedLanes = new Set(['CORE_META', 'AUTH'] as const)
  target.state.upsertCoverage({ space: 'space', lane: 'CORE_META', actor: 'compacted' }, { stableGcPrefix: 1 })
  for (const attack of ['entity', 'field', 'deletion']) {
    const bundle = resignLegacy(source, source.genesis.exportWire(cut.snapshotBundleId), shard => {
      if (shard.replicationLaneId !== 'AUTH') return shard
      const auth = JSON.parse(shard.entityStateJson)
      if (attack === 'deletion') {
        const deleted = [{ entityType: 'article', entitySyncId: id, generation: 0, versionToken: 'deleted' }]
        return { ...shard, deletionSummaryJson: JSON.stringify(deleted), deletionGenerationSummaryJson: JSON.stringify({ deleted }) }
      }
      if (attack === 'field') return { ...shard, fieldVersionStateJson: JSON.stringify({ 'auth_ledger:space:auth': { objects: 'v' } }) }
      const article = { entityType: 'article', entitySyncId: id, generation: 0, fields: { isStarred: true } }
      return { ...shard, entityStateJson: JSON.stringify({ ...auth, entities: [...auth.entities, article] }) }
    })
    expect(() => target.installer.install(1, bundle, { now: 12, selectedLanes })).toThrow(/AUTH Snapshot/)
    expect(target.sql.prepare('SELECT 1 FROM articles').get()).toBeUndefined()
  }
})
