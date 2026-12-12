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
import { DesktopSyncLocalEvictionService } from './sync-alias-protocol'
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
    return { db, sql, state, runtime, control, identity, builder, signer, blobs, blobState, genesis, maintenance, witness }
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
  const business = new DesktopSyncBusinessApplier(sql, state, undefined, blobs)
  const factory = new SessionFactory({ runtime, state, builder, signer, apply: new SyncApplyCoordinator(runtime, state),
    blobs: { store: blobs, business, transfer: new DesktopSyncBlobTransferCoordinator(blobState) } })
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
