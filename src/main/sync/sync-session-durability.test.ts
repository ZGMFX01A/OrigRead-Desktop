import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { canonicalJsonValue, operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'
import { makeAuth } from './server/server-auth-fixture'
import { SyncSnapshotPageWriter } from './sync-snapshot-page-writer'
import { SyncPagedSnapshotCapture } from './sync-paged-snapshot-capture'
import { SyncVersionToken } from './sync-version-token'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopDatabase } from '../database/database'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { MemorySecretStore } from '../security/secret-store'
import { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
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
import { DesktopSyncRuntimeCoordinator } from './sync-runtime-coordinator'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { DesktopSyncBlobTransferCoordinator } from './sync-blob-transfer-coordinator'
import { DesktopSyncStableGcCoordinator } from './sync-stable-gc-coordinator'
import { articleFullContentBlobRef, utf8TextBlobRef } from './sync-blob-payload'
import { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { SessionMaintenance } from './sync-session-maintenance'
import { SessionFactory } from './sync-session-factory'
import { SessionScope, negotiate } from './sync-session-scope'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { SyncApplyCoordinator } from './sync-apply-coordinator'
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
    const control = new DesktopSyncRuntimeCoordinator(runtime, identity, witness)
    const blobs = new DesktopSyncLocalBlobStore(join(dir, 'blobs'))
    const blobState = new DesktopSyncBlobStateService(sql)
    const builder = new DesktopOperationBuilder(runtime)
    const signer = new DesktopSyncOperationSigner(runtime, keys)
    const installer = new DesktopSnapshotInstallService(sql, runtime, state)
    const genesis = new DesktopGenesisSnapshotService(sql, runtime, control,
      new ArticleFilterRepository(join(dir, 'filters.json')), undefined, builder, keys, blobs,
      undefined, undefined, undefined, undefined, {
        store: new SyncPagedSnapshotStore(sql),
        createCapture: () => { throw new Error('Legacy capture must not use paged writer') }
      })
    const gc = new DesktopSyncStableGcCoordinator({ runtime, state, blobs, blobState, genesis, installer })
    const maintenance = new SessionMaintenance({ runtime, gc, genesis })
    return { db, sql, state, runtime, control, identity, builder, signer, blobs, blobState, genesis, maintenance, witness, keys, dir }
  }
}

type Local = ReturnType<ReturnType<typeof profile>>

/** 一条真实签名日志，因果上下文引用序号为零的首次 Genesis。 */
function signedTail(local: Local) {
  const { control, runtime, builder, signer, genesis, witness } = local
  genesis.run(1, 'space', 'initial', 1)
  const context = control.currentWritableContext(1, 2)!
  const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
  runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', {
    entityType: 'article', entitySyncId: 'article', mutationType: 'FIELD_SET', payloadJson: '{"field":"isStarred","value":true}'
  }, [], 3))
  builder.buildPending('space', 1, 4)
  signer.signPending('space', 1, 5)
  return runtime.listSignedOperations('space')[0]!
}

/** 正式导出并晋升，故意不向网络交付；离线 GC 只能凭本机实际恢复证据压缩。 */
function promote(local: Local) {
  const operation = signedTail(local)
  const { runtime, state, signer, genesis, blobState, blobs } = local
  const ref = utf8TextBlobRef('textSnapshot', 'evidence_text', '证据正文', 'SYNC_DURABLE')
  blobs.putUtf8Text(ref, '证据正文')
  blobState.registerManifest(ref.manifest, 'READY')
  blobState.addReference('space', 'AI_HISTORY', 'evidence_block', 'evidence', 0, ref.referenceKind, ref.manifest.hash)
  const checkpoint = new DesktopAuthLedgerService(runtime, state).issueStabilityCheckpoint('space', signer, 6)!
  const cut = genesis.run(1, 'space', 'second', 7)
  const bundle = genesis.promoteToGcBaselinePersisted(cut.snapshotBundleId, checkpoint.authObjectId, 8)
  return { operation, bundle, ref }
}

/** 每个测试都走真实协商与正文管线，不依赖重放操作来物化首装正文。 */
async function exchange(local: Local) {
  const { runtime, state, sql, blobs, blobState, builder, signer } = local
  const applier = new DesktopSyncBusinessApplier(sql, state, { files: blobs })
  const factory = new SessionFactory({ runtime, state, builder, signer, apply: new SyncApplyCoordinator(runtime, state, applier),
    blobs: { store: blobs, business: applier.blobs, transfer: new DesktopSyncBlobTransferCoordinator(blobState) } })
  const hub = new SyncMemoryHub()
  const device = runtime.findDeviceIdentity()!.deviceId
  hub.registerMember('space', device, signer.publicKeySpkiBase64(device))
  const session = hub.session('space', device)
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
    blobState.addReference('space', 'ARTICLE_STATE', 'article', id, 0, ref.referenceKind, ref.manifest.hash)
  }
  new DesktopSyncLocalEvictionService(sql).markEvicted('space', 'article', 'evicted', 0, ref.referenceKind)
  const { session, blobs } = await exchange(local)
  const { hash, totalBytes } = ref.manifest
  await session.pushBlob!({ hash, totalBytes, offset: 0, bytes: Buffer.from(text), isFinal: true })
  const index = { replicationLaneId: 'ARTICLE_STATE', blobManifestIndexJson: JSON.stringify([ref.manifest]),
    blobReferenceIndexJson: JSON.stringify([blobState.articleOwners('space', hash)[0]]) }
  const receive = () => blobs.snapshot('materialize', 'space', index)
  const bodies = () => sql.prepare('SELECT full_content_html FROM articles ORDER BY id').all().map(row => row.full_content_html)
  return { text, ref, session, receive, bodies }
}

describe('会话的持久边界', () => {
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
    local.blobState.addReference('space', 'AI_HISTORY', 'context_ref', 'ctx', 0, 'context_snapshot', ref.manifest.hash)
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
    operationId: operationId('space', actor, 'ARTICLE_STATE', 1), syncSpaceId: 'space', authorDeviceId: 'author',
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
  const c = operationId('space', 'C', 'ARTICLE_STATE', 1)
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
  const genesis = new DesktopGenesisSnapshotService(sql, runtime, control,
    new ArticleFilterRepository(join(dir, 'filters.json'), sql), undefined, builder, keys, blobs,
    undefined, undefined, undefined, undefined, {
      store,
      createCapture({ cut, snapshotBundleId }) {
        const writer = new SyncSnapshotPageWriter({ snapshotBundleId, storage: store })
        const capture = new SyncPagedSnapshotCapture({ database: sql, runtime, state, cut, writer, store, snapshotBundleId })
        return { capture, finish: frontiers => writer.finish(frontiers) }
      }
    })
  const cut = genesis.runPaged({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'alias-capture', now: 10 })
  return { store, snapshotBundleId: cut.snapshotBundleId }
}

/** 给同一物理文章准备两个独立的零代 Genesis 寄存器和一个尚未稳定的真实签名字段。 */
function provisionalStar(local: Local, aliasAuthor = false) {
  const { runtime, state, sql, identity, keys, blobs } = local
  sql.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
    VALUES('feed',1,'1$origread_app_default_group','Feed','https://example.com/rss','rss',1,1);
    INSERT INTO articles(id,account_id,feed_id,title,is_starred,created_at,updated_at) VALUES('article',1,'feed','Title',0,1,1)`)
  const first = local.genesis.run(1, 'space', 'initial-alias', 1)
  const id = identity.findByLocalId('space', 'article', 'article')!.syncId
  const alias = 'alias-article'
  new DesktopSyncAliasResolver(sql, state).applyEdge('space', { targetEntityType: 'article',
    leftSyncId: id, leftGeneration: 0, rightSyncId: alias, rightGeneration: 0 })
  for (const entitySyncId of [id, alias]) {
    const versionToken = SyncVersionToken.genesis(first.genesisBaselineId, 'ARTICLE_STATE', entitySyncId, 'isStarred')
    state.upsertFieldVersion({ syncSpaceId: 'space', entityType: 'article', entitySyncId, entityGeneration: 0,
      fieldId: 'isStarred', valueJson: 'false', versionToken, sourceOperationId: null, updatedAt: 1 })
  }
  const owner = runtime.findDeviceIdentity()!.deviceId
  const grant = makeAuth(keys, { syncSpaceId: 'space', authEpoch: 0, authSequence: 1,
    objectType: 'MEMBER_GRANT', authorDeviceId: owner, ownerDeviceId: owner, targetDeviceId: 'author',
    payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('author') } })
  new DesktopAuthLedgerService(runtime, state).append('space', [grant])
  const payloadJson = '{"field":"isStarred","value":true}'
  const op: SyncOperationRecord = {
    operationId: operationId('space', 'peer', 'ARTICLE_STATE', 1), syncSpaceId: 'space', authorDeviceId: 'author',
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
  const installer = new DesktopSnapshotInstallService(target.sql, target.runtime, target.state,
    undefined, undefined, business, undefined, undefined, undefined, undefined, { apply })
  return { ...target, apply, ledger, installer, deviceId }
}

/** 旧格式不能伪造缺失的原作者。正常增量补齐后，尚在 PENDING 的操作可随真实前任一起原子安装。 */
function receiveStar(target: ReturnType<typeof legacyReader>, envelope: ReturnType<typeof provisionalStar>['envelope']) {
  const result = target.apply.ingest([envelope], { resolvePeerKey: (space, device) => target.state.findPeer(space, device) })
  expect(result.rejected).toEqual([])
  expect(target.state.findInbox(envelope.operationId)?.state).toBe('PENDING')
}

it.each(['stable', 'bundle', 'stream'])('单包与流式按已验来源恢复临时收藏，目标端可撤销：%s', mode => {
  const source = profile()()
  const stable = mode === 'stable'
  const { id, alias, envelope } = provisionalStar(source, stable)
  if (stable) {
    new DesktopAuthLedgerService(source.runtime, source.state).issueStabilityCheckpoint('space', source.signer, 5)
    expect(source.state.findInbox(envelope.operationId)?.authorizationState).toBe('STABLE_AUTHORIZED')
  }
  const cut = source.genesis.run(1, 'space', 'legacy-alias', 10)
  const bundle = source.genesis.exportWire(cut.snapshotBundleId)
  const shard = bundle.shards.find(item => item.replicationLaneId === 'ARTICLE_STATE')!
  const versions = JSON.parse(shard.fieldVersionStateJson) as Array<Record<string, unknown>>
  const positives = versions.filter(item => item.fieldId === 'isStarred' && item.valueJson === 'true')
  expect(positives).toMatchObject([{ entitySyncId: stable ? alias : id, versionToken: SyncVersionToken.operation('peer', 'ARTICLE_STATE', 1) }])
  const target = legacyReader(source)
  const install = () => mode === 'stream'
    ? target.installer.installStream(1, source.genesis.exportStreamManifest(cut.snapshotBundleId),
      lane => source.genesis.exportStreamShard(cut.snapshotBundleId, lane), 12, READER_LANES)
    : target.installer.install(1, bundle, 12, READER_LANES)
  if (!stable) {
    expect(install).toThrow('lacks original signed operation')
    expect(target.state.getCoverage('space').applied.ARTICLE_STATE?.peer ?? 0).toBe(0)
    expect(target.sql.prepare('SELECT 1 FROM articles').get()).toBeUndefined()
    receiveStar(target, envelope)
  }
  install()
  expect(target.sql.prepare('SELECT is_starred FROM articles').all()).toEqual([{ is_starred: 1 }])
  const current = (key: string) => target.state.findFieldVersion('space', 'article', key, 'isStarred')
  expect(current(stable ? alias : id)?.valueJson).toBe('true')
  expect(current(stable ? id : alias)?.valueJson).toBe('false')
  if (stable) return
  expect(current(id)?.sourceOperationId).toBe(envelope.operationId)
  expect(target.state.findInbox(envelope.operationId)).toMatchObject({ state: 'APPLIED', authorizationState: 'PROVISIONAL_AUTHORIZED' })
  const revoke = makeAuth(source.keys, { syncSpaceId: 'space', authEpoch: 0, authSequence: 2, objectType: 'MEMBER_REVOKE',
    authorDeviceId: target.deviceId, ownerDeviceId: target.deviceId, targetDeviceId: 'author', revokeCutoffByActorLane: {}, payload: {} })
  target.ledger.append('space', [revoke], 13)
  expect(target.state.findInbox(envelope.operationId)?.authorizationState).toBe('REVOKED')
  expect(target.sql.prepare('SELECT is_starred FROM articles').get()?.is_starred).toBe(0)
  expect(target.state.getCoverage('space').applied.ARTICLE_STATE?.peer ?? 0).toBe(0)
  expect(target.state.getCoverage('space').received.ARTICLE_STATE?.peer).toBe(1)
  expect(target.state.processedPrefix('space', 'ARTICLE_STATE', 'peer')).toBe(1)
})

it('旧包缺同代真实前任时不借用兄弟身份的值，也不消耗 PENDING 原操作', () => {
  const source = profile()()
  const { id, envelope } = provisionalStar(source)
  source.sql.prepare("DELETE FROM sync_field_candidate WHERE entity_sync_id=? AND field_id='isStarred' AND source_operation_id IS NULL").run(id)
  const cut = source.genesis.run(1, 'space', 'legacy-no-prior', 10)
  const target = legacyReader(source)
  receiveStar(target, envelope)
  expect(() => target.installer.install(1, source.genesis.exportWire(cut.snapshotBundleId), 12, READER_LANES)).toThrow('lacks predecessor evidence')
  expect(target.state.findInbox(envelope.operationId)?.state).toBe('PENDING')
  expect(target.state.getCoverage('space').applied.ARTICLE_STATE?.peer ?? 0).toBe(0)
})

/** 用本机真实写入者和签名操作创建无成员、无检查点的复活快照，旧墓碑与新代同包存在。 */
function ownerRevival(source: Local) {
  const { sql, genesis, identity, runtime, state, witness, signer, builder, control } = source
  sql.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
    VALUES('feed',1,'1$origread_app_default_group','Feed','https://example.com/rss','rss',1,1);
    INSERT INTO articles(id,account_id,feed_id,title,is_starred,created_at,updated_at) VALUES('article',1,'feed','Title',0,1,1)`)
  const initial = genesis.run(1, 'space', 'owner-first', 1)
  const feed = identity.findByLocalId('space', 'feed', 'feed')!
  const article = identity.findByLocalId('space', 'article', 'article')!
  for (const row of [feed, article]) {
    state.recordTombstone('space', row.entityType, row.syncId, row.generation, 'removed', 2)
    identity.updateMappings([{ ...row, generation: row.generation + 1, updatedAt: 3 }])
  }
  const context = control.currentWritableContext(1, 4)!
  const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
  runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', {
    entityType: 'article', entitySyncId: article.syncId, entityGeneration: article.generation + 1,
    mutationType: 'FIELD_SET', payloadJson: '{"field":"isStarred","value":true}'
  }, [], 5))
  builder.buildPending('space', 1, 6)
  signer.signPending('space', 1, 7)
  const op = runtime.listSignedOperations('space')[0]!
  new DesktopSyncBusinessApplier(sql, state, {}).apply(op)
  const revived = genesis.run(1, 'space', 'owner-revived', 10)
  return { feed, article, initial: genesis.exportWire(initial.snapshotBundleId), revived: genesis.exportWire(revived.snapshotBundleId) }
}

it('无检查点的单 OWNER 工作包复用被删订阅和文章的本机键，并重建完整父子行', () => {
  const source = profile()()
  const { feed, article, initial, revived } = ownerRevival(source)
  const target = legacyReader(source)
  target.installer.install(1, initial, 12, READER_LANES)
  const localFeed = target.identity.findBySyncId('space', 'feed', feed.syncId)!
  const localArticle = target.identity.findBySyncId('space', 'article', article.syncId)!
  target.sql.prepare('DELETE FROM articles WHERE id=?').run(localArticle.localId)
  target.sql.prepare('DELETE FROM feeds WHERE id=?').run(localFeed.localId)
  for (const row of [localFeed, localArticle]) target.state.recordTombstone('space', row.entityType, row.syncId, row.generation, 'removed', 13)
  target.installer.install(1, revived, 14, READER_LANES)
  expect(target.sql.prepare('SELECT a.id,a.feed_id,a.is_starred FROM articles a JOIN feeds f ON f.id=a.feed_id').all())
    .toEqual([{ id: localArticle.localId, feed_id: localFeed.localId, is_starred: 1 }])
  for (const row of [localFeed, localArticle]) {
    expect(target.identity.findBySyncId('space', row.entityType, row.syncId)).toMatchObject({
      generation: row.generation + 1, localId: row.localId, canonicalKey: row.canonicalKey
    })
  }
  expect(target.state.findFieldVersion('space', 'article', article.syncId, 'isStarred')?.versionToken).toMatch(/^OPERATION_V1/)
  expect(() => target.installer.install(1, initial, 15, READER_LANES)).toThrow(/behind local generation/)
})
