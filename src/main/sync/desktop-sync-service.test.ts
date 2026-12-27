import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import type { SyncCoverage } from '../../shared/sync-protocol'
import { AccountRepository } from '../accounts/account-repository'
import { applyMigrations } from '../database/migrations'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { MemorySecretStore } from '../security/secret-store'
import { DesktopSyncBusinessApplier } from './desktop-sync-business-applier'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { DesktopSyncBlobTransferCoordinator } from './sync-blob-transfer-coordinator'
import { DesktopMdnsAdvertisementProvider, DesktopMdnsDiscoveryProvider } from './sync-discovery'
import { DesktopSyncLanListener } from './desktop-sync-lan-listener'
import { LanInterfaces } from './sync-lan-interfaces'
import { MdnsSockets } from './sync-mdns-sockets'
import { SyncLanPeerTlsClient } from './sync-lan-tls'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { makeAuth } from './server/server-auth-fixture'
import { SyncServerHttp } from './server/sync-server-http'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { DesktopSyncOutboxAllocator } from './sync-outbox-allocator'
import { operationEnvelopeFromRecord } from './sync-operation-wire'
import { SyncMemoryHub } from './sync-memory-session'
import { RemoteBlobMissingError } from './sync-remote-blob-missing'
import { DesktopSyncService } from './desktop-sync-service'
import { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import { SyncApplyCoordinator } from './sync-apply-coordinator'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { SyncHttpEndpointSession } from './sync-http-session'
import { SyncIdentityRepository } from './sync-identity-repository'
import { DesktopOperationBuilder } from './sync-operation-builder'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'
import { SyncOutboundQueue, type OutboundTarget } from './sync-outbound-queue'
import { DesktopSyncRunHistory } from './sync-run-history'
import { localRuntimeCoordinator } from './sync-runtime-fixture'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncSessionCoordinator, type SyncSessionRunResult } from './sync-session-coordinator'
import { SyncStateRepository } from './sync-state-repository'

/** 精确跨过一次维护时钟和短续跑时钟。 */
const POLL_MS = 60_000
const CONTINUE_MS = 1_000

/** 用可控的协议结束点观察历史、任务释放和晚到的用户意图。 */
function barrier() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  return { waiting, release }
}

/** 只隔离远端协议结果，使用真实迁移、端点、运行历史和传输关闭路径。 */
function result(status: SyncSessionRunResult['status'] = 'COMPLETE'): SyncSessionRunResult {
  return { status, pushedOperationIds: [], pulledOperationIds: [], appliedOperationIds: [],
    deferredOperationIds: [], rejectedOperationIds: [], diagnostics: [], remoteCapabilities: null,
    remotePolicyByLane: {}, blobBytesReceived: 0, blobBytesSent: 0 }
}

/** 队列测试用受控时钟，签名 HTTP 会话使用真实时间和连接生命周期。 */
function fixture(realClock = false) {
  if (!realClock) vi.useFakeTimers()
  const database = new DatabaseSync(':memory:')
  applyMigrations(database)
  const runtime = new SyncRuntimeRepository(database)
  const state = new SyncStateRepository(database)
  const identity = new SyncIdentityRepository(database)
  const secrets = new MemorySecretStore()
  const keys = new DesktopSyncDeviceSigningKeyStore(secrets)
  const signer = new DesktopSyncOperationSigner(runtime, keys)
  const apply = new SyncApplyCoordinator(runtime, state)
  const witness = new DesktopSyncRollbackWitnessStore(secrets, 'jobs')
  const coordinator = localRuntimeCoordinator(runtime, identity, witness)
  coordinator.prepareSpace(1, 'space', 1)
  runtime.upsertBinding({ ...runtime.findBinding(1)!, lifecycleState: 'ACTIVE' })
  const sessions = new SyncSessionCoordinator({
    runtime,
    state,
    builder: new DesktopOperationBuilder(runtime),
    signer,
    apply
  })
  const genesis = new DesktopGenesisSnapshotService({ runtime, coordinator, articleFilters: new ArticleFilterRepository('unused'),
    operationBuilder: new DesktopOperationBuilder(runtime), signer, signingKeys: keys })
  const accounts = new AccountRepository(database, secrets)
  const service = new DesktopSyncService({
    runtime, state, sessions, keys, secrets, genesis, signer, apply, beforeRun: () => {},
    localAccountId: () => accounts.currentId(), isAccountSyncEligible: id => accounts.get(id)?.type === 'local'
  })
  accounts.onCurrentChanged(() => service.getPairingCoordinator().invalidate())
  for (const endpointId of ['a', 'b']) {
    service.configureEndpoint({ endpointId, displayName: endpointId, kind: 'SERVER', syncSpaceId: 'space',
      url: 'http://localhost/' + endpointId })
  }
  return { database, service, sessions, state, runtime, signer, apply, keys, accounts, coordinator, witness }
}

/** 两台已配对的设备共享根和授权，两个云端初始都没有业务日志。 */
function pairedClients(owner: ReturnType<typeof fixture>, member: ReturnType<typeof fixture>) {
  const ownerDeviceId = owner.runtime.findDeviceIdentity()!.deviceId
  const targetDeviceId = member.runtime.findDeviceIdentity()!.deviceId
  const publicKeySpkiBase64 = member.keys.publicKeySpkiBase64(targetDeviceId)
  const common = { syncSpaceId: 'space', authEpoch: 0, authorDeviceId: ownerDeviceId, ownerDeviceId }
  const root = makeAuth(owner.keys, { ...common, objectType: 'SPACE_ROOT', payload: {} })
  const grant = makeAuth(owner.keys, { ...common, objectType: 'MEMBER_GRANT', targetDeviceId, payload: { publicKeySpkiBase64 } })
  for (const client of [owner, member]) {
    client.state.registerPeer({ syncSpaceId: 'space', deviceId: ownerDeviceId, authEpoch: 0,
      publicKeySpkiBase64: owner.keys.publicKeySpkiBase64(ownerDeviceId), status: 'ACTIVE', updatedAt: 1 })
    new DesktopAuthLedgerService(client.runtime, client.state, client.apply).append('space', [root, grant])
  }
  owner.state.upsertTrustedDevice({ id: 'paired', syncSpaceId: 'space', deviceId: targetDeviceId,
    staticPublicKey: publicKeySpkiBase64, fingerprint: 'fp', displayName: 'member',
    platform: 'desktop', trustState: 'TRUSTED', pairedAt: 1, lastSeenAt: 1, authEpoch: 0 })
  return { root, grant, targetDeviceId }
}

/** 由正式 Outbox 分配成员变更，使用真实设备序号和回退见证。 */
function allocateMemberChange(member: ReturnType<typeof fixture>) {
  const { runtime, coordinator, witness } = member
  const context = coordinator.currentWritableContext(1)!
  const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
  runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', {
    entityType: 'article', entitySyncId: 'article', mutationType: 'FIELD_SET', payloadJson: '{"field":"isStarred","value":true}'
  }))
  return context.actorIncarnationId
}

/** 成员变更只经第一个端点交给 OWNER。 */
async function uploadMemberChange(member: ReturnType<typeof fixture>) {
  const actor = allocateMemberChange(member)
  const result = await member.service.run('a')
  expect(result.pushedOperationIds).toHaveLength(1)
  return { ARTICLE_STATE: { [actor]: 1 } }
}

// OWNER 真签名不能让非数字前缀绕过单调性比较、把后续日志错误标记为稳定。
it('拒绝签名有效但前缀非法的检查点，保留原账本和收件箱授权', async () => {
  const owner = fixture(true)
  const member = fixture(true)
  try {
    pairedClients(owner, member)
    const actor = allocateMemberChange(member)
    allocateMemberChange(member)
    new DesktopOperationBuilder(member.runtime).buildPending('space')
    member.signer.signPending('space')
    const [first, second] = member.runtime.listSignedOperations('space')
    const { state, runtime, apply, signer } = owner
    const ledger = new DesktopAuthLedgerService(runtime, state, apply)
    const resolvePeerKey = state.findPeer.bind(state)
    apply.ingest([operationEnvelopeFromRecord(first!)], { resolvePeerKey })
    const proof = ledger.issueStabilityCheckpoint('space', signer)!
    expect(JSON.parse(proof.payloadJson).acceptedPrefixByActorLane).toEqual({ ARTICLE_STATE: { [actor]: 1 } })
    apply.ingest([operationEnvelopeFromRecord(second!)], { resolvePeerKey })
    const invalid = signer.signAuth({
      ...proof, authSequence: proof.authSequence! + 1,
      payloadJson: JSON.stringify({ acceptedPrefixByActorLane: { ARTICLE_STATE: { [actor]: 'invalid' } } })
    })
    expect(() => ledger.append('space', [invalid])).toThrow(/Invalid Sync coverage prefix/)
    expect(runtime.listAuthObjects('space').at(-1)).toEqual(proof)
    expect(state.findInbox(second!.operationId)?.authorizationState).toBe('PROVISIONAL_AUTHORIZED')
  } finally {
    await Promise.all([owner.service.close(), member.service.close()])
    owner.database.close()
    member.database.close()
  }
})

/** 真实作者连续分配并签名，不在 OWNER 的数据库中伪造成员历史。 */
function signedChanges(client: ReturnType<typeof fixture>, count: number) {
  for (let index = 0; index < count; index++) allocateMemberChange(client)
  new DesktopOperationBuilder(client.runtime).buildPending('space')
  client.signer.signPending('space')
  const author = client.runtime.findDeviceIdentity()!.deviceId
  return client.runtime.listSignedOperations('space').filter(row => row.authorDeviceId === author)
}

/** 以正式 OWNER 身份签出历史检查点，恢复时由账本入口校验签名与前序关系。 */
function restoreCheckpoint(owner: ReturnType<typeof fixture>, coverage: SyncCoverage) {
  const { runtime, state, apply, keys } = owner
  const head = runtime.listAuthObjects('space').at(-1)!
  new DesktopAuthLedgerService(runtime, state, apply).append('space', [makeAuth(keys, {
    syncSpaceId: 'space', authEpoch: head.authEpoch, authSequence: head.authSequence! + 1,
    authorDeviceId: head.ownerDeviceId, ownerDeviceId: head.ownerDeviceId,
    objectType: 'AUTH_STABILITY_CHECKPOINT', payload: { acceptedPrefixByActorLane: coverage }
  })])
}

/** OWNER 恢复了 A 的快照和已有签名账本，只接收 A 的 11、13，故不能跨过缺失的 12。 */
function restoredOwner(owner: ReturnType<typeof fixture>, member: ReturnType<typeof fixture>, checkpoint: boolean) {
  const { targetDeviceId } = pairedClients(owner, member)
  const actor = signedChanges(member, 10)[0]!.actorIncarnationId
  const snapshot = member.runtime.getSignedCoverage('space')
  const { runtime, state, apply, signer } = owner
  const ledger = new DesktopAuthLedgerService(runtime, state, apply)
  if (checkpoint) restoreCheckpoint(owner, snapshot)
  state.rebaseSnapshotCoverage('space', snapshot)
  const history = signedChanges(member, 3)
  const tail = history[10]!
  const receive = (records: typeof history) => apply.ingest(records.map(row => operationEnvelopeFromRecord(row)),
    { resolvePeerKey: state.findPeer.bind(state) })
  expect(receive([tail, history[12]!]).acceptedOperationIds).toHaveLength(2)
  expect(state.getCoverage('space').retained).toEqual({})
  return { targetDeviceId, actor, ledger, signer, tail, receive, snapshot }
}

it.each([true, false])('只有已验签检查点能将快照后的实收尾巴纳入常规稳定证明，已有证明：%s', async checkpoint => {
  const owner = fixture(true)
  const member = fixture(true)
  try {
    const { actor, ledger, signer, snapshot } = restoredOwner(owner, member, checkpoint)
    const proof = ledger.issueStabilityCheckpoint('space', signer)
    if (!checkpoint) expect(proof).toBeNull()
    else expect(JSON.parse(proof!.payloadJson).acceptedPrefixByActorLane).toEqual({ ARTICLE_STATE: { [actor]: 11 } })
    expect(owner.runtime.getSignedCoverage('space').ARTICLE_STATE?.[actor]).toBeUndefined()
    expect(snapshot).toEqual({ ARTICLE_STATE: { [actor]: 10 } })
    expect(owner.state.getCoverage('space').retained).toEqual({})
  } finally {
    await Promise.all([owner.service.close(), member.service.close()])
    owner.database.close()
    member.database.close()
  }
})

it('撤销不借用非目标的已有证明，也不把只有签名没有收件记录的日志算作入站', async () => {
  const owner = fixture(true)
  const member = fixture(true)
  try {
    const { targetDeviceId } = pairedClients(owner, member)
    const tail = signedChanges(member, 11).at(-1)!
    const other = signedChanges(owner, 1)[0]!
    const stable = { ARTICLE_STATE: { [tail.actorIncarnationId]: 10 } }
    restoreCheckpoint(owner, { ARTICLE_STATE: { ...stable.ARTICLE_STATE, [other.actorIncarnationId]: 1 } })
    owner.state.rebaseSnapshotCoverage('space', stable)
    owner.runtime.insertOperationIgnore(tail)
    expect(owner.state.findInbox(tail.operationId)).toBeNull()
    const before = owner.runtime.listAuthObjects('space')
    expect(owner.service.listTrustedDevices()).toContainEqual(expect.objectContaining({ deviceId: targetDeviceId, canRevoke: true }))
    await owner.service.revokeTrustedDevice(targetDeviceId)
    expect(owner.service.listTrustedDevices()).toContainEqual(expect.objectContaining({ deviceId: targetDeviceId, canRevoke: false }))
    const after = owner.runtime.listAuthObjects('space')
    expect(after).toHaveLength(before.length + 1)
    expect(after.at(-1)?.revokeCutoffByActorLane).toEqual(stable)
  } finally {
    await Promise.all([owner.service.close(), member.service.close()])
    owner.database.close()
    member.database.close()
  }
})

it.each([true, false])('撤销保持原 retained，按目标签名检查点补实收尾巴，尾巴已拒绝：%s', async rejected => {
  const owner = fixture(true)
  const member = fixture(true)
  try {
    const { actor, targetDeviceId, tail, receive } = restoredOwner(owner, member, true)
    if (rejected) owner.state.markRejected(tail.operationId, { reason: 'AUTH_REVOKED', digest: null })
    // 非目标只有第 1 条实际入站，第 2 条虽已在本机签名也不得借撤销扩张。
    const [local] = signedChanges(owner, 2)
    receive([local!])
    const retained = { ARTICLE_STATE: { [local!.actorIncarnationId]: 1 } }
    expect(owner.state.getCoverage('space').retained).toEqual(retained)
    await checkRevokeRollback(owner, targetDeviceId)
    await owner.service.revokeTrustedDevice(targetDeviceId)
    const history = owner.runtime.listAuthObjects('space')
    const expected = { ARTICLE_STATE: { ...retained.ARTICLE_STATE, [actor]: rejected ? 10 : 11 } }
    expect(history.at(-1)?.revokeCutoffByActorLane).toEqual(expected)
    expect(JSON.parse(history.at(-2)!.payloadJson).acceptedPrefixByActorLane).toEqual(expected)
    expect(owner.state.getCoverage('space').retained).toEqual(retained)
  } finally {
    await Promise.all([owner.service.close(), member.service.close()])
    owner.database.close()
    member.database.close()
  }
})

/** 强制撤销行写失败，验证在它之前追加的证明和收件箱稳定标志也会回滚。 */
async function checkRevokeRollback(owner: ReturnType<typeof fixture>, target: string) {
  const { database, runtime, service, state } = owner
  const history = runtime.listAuthObjects('space')
  const inbox = database.prepare('SELECT authorization_state, stabilized_by_auth_object_id FROM sync_inbox_operation')
  const before = inbox.all()
  database.exec(`CREATE TEMP TRIGGER fail_revoke BEFORE INSERT ON sync_auth_ledger
    WHEN json_extract(NEW.auth_object_json,'$.objectType')='MEMBER_REVOKE'
    BEGIN SELECT RAISE(ABORT, 'revoke failure'); END`)
  await expect(service.revokeTrustedDevice(target)).rejects.toThrow('revoke failure')
  expect(runtime.listAuthObjects('space')).toEqual(history)
  expect(inbox.all()).toEqual(before)
  expect(state.findPeer('space', target)?.status).toBe('ACTIVE')
  expect(state.findTrustedDevice('space', target)?.trustState).toBe('TRUSTED')
  database.exec('DROP TRIGGER fail_revoke')
}

/** 中继故障不能撤回已经生效的撤销，也不能凭稳定证明提前推进云端日志向量。 */
async function interruptRelay(cloud: SyncServerHttp, owner: ReturnType<typeof fixture>, member: ReturnType<typeof fixture>) {
  cloud.store.database.exec(`CREATE TEMP TRIGGER fail_relay BEFORE INSERT ON sync_server_operations
    BEGIN SELECT RAISE(ABORT, 'relay failure'); END`)
  await expect(owner.service.run('b')).rejects.toThrow(/Sync endpoint 500/)
  expect(cloud.store.authLedger('space').objects.at(-1)?.objectType).toBe('MEMBER_REVOKE')
  const { received, retained } = cloud.store.state('space').coverage
  expect(received).toEqual({})
  expect(retained).toEqual({})
  await expect(member.service.run('b')).rejects.toThrow(/Sync endpoint 403/)
  cloud.store.database.exec('DROP TRIGGER fail_relay')
}

// 已有稳定证明时直接复用；ACK 中断后从相同 retained 切点补签，再经正式会话验证。
it.each([true, false])('离线撤销向缺日志的另一云端传播，撤销前已有检查点：%s', async checkpoint => {
  const owner = fixture(true)
  const member = fixture(true)
  const source = new SyncServerHttp({ databasePath: ':memory:', port: 0 })
  const cloud = new SyncServerHttp({ databasePath: ':memory:', port: 0 })
  const servers = { a: source, b: cloud }
  try {
    const { root, grant, targetDeviceId } = pairedClients(owner, member)
    for (const [endpointId, server] of Object.entries(servers)) {
      const { port } = await server.listen()
      server.store.initializeSpace(root)
      server.store.appendAuthObjects('space', [grant])
      for (const client of [owner, member]) client.service.configureEndpoint({
        endpointId, displayName: endpointId, kind: 'SERVER', syncSpaceId: 'space', url: `http://127.0.0.1:${port}`
      })
    }
    const cut = await uploadMemberChange(member)
    if (checkpoint) await owner.service.run('a')
    else {
      // ACK 写失败发生在本地收件事务提交之后、签发稳定证明之前。
      source.store.database.exec(`CREATE TEMP TRIGGER fail_ack BEFORE INSERT ON sync_server_peer_coverage
        WHEN NEW.coverage_kind='received' BEGIN SELECT RAISE(ABORT, 'ack failure'); END`)
      // 远端只能看到稳定错误码；SQLite 原因保留在服务端日志，不暴露触发器或 SQL。
      const diagnostics = vi.spyOn(console, 'error')
      try {
        await expect(owner.service.run('a')).rejects.toThrow(
          /^Sync endpoint 500: \{"error":"INTERNAL_ERROR","message":"Sync storage failure"\}$/
        )
        expect(diagnostics).toHaveBeenCalledWith('Sync database request failed', expect.objectContaining({ message: 'ack failure' }))
      } finally { diagnostics.mockRestore() }
      await checkRevokeRollback(owner, targetDeviceId)
    }
    expect(owner.state.getCoverage('space').retained).toEqual(cut)
    expect(owner.runtime.listAuthObjects('space').at(-1)?.objectType).toBe(checkpoint ? 'AUTH_STABILITY_CHECKPOINT' : 'MEMBER_GRANT')
    await owner.service.revokeTrustedDevice(targetDeviceId)
    const history = owner.runtime.listAuthObjects('space')
    expect(history.map(entry => entry.objectType)).toEqual(['SPACE_ROOT', 'MEMBER_GRANT', 'AUTH_STABILITY_CHECKPOINT', 'MEMBER_REVOKE'])
    expect(JSON.parse(history.at(-2)!.payloadJson).acceptedPrefixByActorLane).toEqual(cut)
    expect(history.at(-1)?.revokeCutoffByActorLane).toEqual(cut)
    if (!checkpoint) await interruptRelay(cloud, owner, member)
    await owner.service.run('b')
    expect(cloud.store.findMember('space', targetDeviceId)?.status).toBe('REVOKED')
    expect(cloud.store.state('space').coverage.retained).toEqual(cut)
    await expect(member.service.run('b')).rejects.toThrow(/Sync endpoint 403/)
  } finally {
    await Promise.all([owner.service.close(), member.service.close(), source.close(), cloud.close()])
    owner.database.close()
    member.database.close()
  }
})

/** 真实空间根和旧端点，模拟远端已受理、响应仍在路上的初始化。 */
function cloudFixture() {
  const { database, service, state, runtime, keys } = fixture()
  const ownerDeviceId = runtime.findDeviceIdentity()!.deviceId
  runtime.upsertAuthObject(makeAuth(keys, { syncSpaceId: 'space', objectType: 'SPACE_ROOT',
    authorDeviceId: ownerDeviceId, ownerDeviceId, authEpoch: 0, payload: {} }))
  const endpoint = { kind: 'SERVER' as const, syncSpaceId: 'space', endpointId: 'a',
    displayName: 'original', url: 'https://localhost/initial' }
  const pending = barrier()
  const entered = barrier()
  const request = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
    entered.release()
    await pending.waiting
    return new Response(null, { status: 204 })
  })
  const run = service.connectEndpoint({ ...endpoint, setupToken: randomUUID() })
  return { database, service, state, endpoint, pending, entered, run, request }
}

/** 先写真实缺件引用，随后走正式反熵的补取、校验和进度回调。 */
function blobFixture(directory: string) {
  const { database, service, runtime, signer, apply, state } = fixture()
  const blobs = new DesktopSyncBlobStateService(database)
  const store = new DesktopSyncLocalBlobStore(directory)
  const business = new DesktopSyncBusinessApplier(database, state, { files: store }).blobs
  vi.spyOn(business, 'shouldRefillReferencedBlob').mockReturnValue(true)
  const sessions = new SyncSessionCoordinator({
    runtime,
    state,
    builder: new DesktopOperationBuilder(runtime),
    signer,
    apply,
    blobs: { transfer: new DesktopSyncBlobTransferCoordinator(blobs), store, business }
  })
  const session = new SyncMemoryHub().session('space', runtime.findDeviceIdentity()!.deviceId)
  const bytes = Buffer.from('optional attachment')
  const hash = createHash('sha256').update(bytes).digest('hex')
  blobs.registerManifest({ hash, totalBytes: bytes.length, referenceCount: 0, mediaType: 'text/plain',
    durability: 'REHYDRATABLE' }, 'BLOB_MISSING')
  blobs.addReference('space', {
    replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article', ownerEntitySyncId: 'article-1',
    ownerEntityGeneration: 0, referenceKind: 'thumbnail', hash
  })
  const upload = () => session.pushBlob!({ hash, bytes, offset: 0, totalBytes: bytes.length, isFinal: true })
  return { sessions, store, session, upload, service, database }
}

/** 手动与自动探测共用可控的 TLS 响应，删除发生在设备身份返回之前。 */
function lanFixture() {
  const { database, service, state, accounts, runtime } = fixture()
  const pending = barrier()
  const entered = barrier()
  const identity = { deviceId: 'device', publicKeySpkiBase64: 'key' }
  state.upsertTrustedDevice({ id: 'id', syncSpaceId: 'space', deviceId: identity.deviceId,
    staticPublicKey: identity.publicKeySpkiBase64, fingerprint: 'fp', displayName: 'phone',
    platform: 'android', trustState: 'TRUSTED', pairedAt: 1, lastSeenAt: 1, authEpoch: 1 })
  const endpoint = { endpointId: 'lan:device', syncSpaceId: 'space', kind: 'LAN' as const,
    url: 'https://localhost:8788', displayName: 'phone' }
  service.configureEndpoint(endpoint)
  vi.spyOn(SyncLanPeerTlsClient, 'connect').mockImplementation(async () => {
    entered.release()
    await pending.waiting
    return Object.assign(Object.create(SyncLanPeerTlsClient.prototype), {
      identity, fetch: async () => new Response(null), close: vi.fn()
    })
  })
  const run = vi.spyOn(service, 'run').mockResolvedValue({ endpointId: endpoint.endpointId, ...result() })
  return { database, service, state, pending, entered, endpoint, run, accounts, runtime }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each(['progress', 'storage', 'missing'])('distinguishes optional attachment failure: %s', async scenario => {
  const directory = mkdtempSync(join(tmpdir(), 'origread-progress-'))
  const { sessions, store, session, upload, service, database } = blobFixture(directory)
  try {
    if (scenario !== 'missing') await upload()
    if (scenario === 'storage') vi.spyOn(store, 'putVerified').mockImplementation(() => { throw new Error('disk failed') })
    const run = sessions.run('space', session, {
      localAccountId: 1, resolvePeerKey: () => null,
      onProgress: progress => {
        if (scenario === 'progress' && progress.stage === 'SYNCING_BLOBS') throw new Error('progress failed')
      }
    })
    if (scenario === 'missing') {
      expect((await run).diagnostics).toContainEqual(expect.objectContaining({ code: 'BLOB_TRANSFER_PENDING' }))
    } else {
      await expect(run).rejects.toThrow(scenario === 'storage' ? 'disk failed' : 'progress failed')
    }
  } finally {
    await service.close()
    database.close()
    rmSync(directory, { recursive: true })
  }
})

it('limits deferred HTTP errors to explicit missing Blob responses on downloads', async () => {
  const http = new SyncHttpEndpointSession({ baseUrl: 'https://localhost', syncSpaceId: 'space', deviceId: 'device' })
  const reply = (status: number, error: string) => new Response(JSON.stringify({ error }), { status })
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(reply(404, 'NOT_FOUND')).mockResolvedValueOnce(reply(404, 'BLOB_MISSING'))
    .mockResolvedValueOnce(reply(400, 'BLOB_MISSING')).mockResolvedValueOnce(reply(404, 'OTHER'))
    .mockResolvedValueOnce(reply(404, 'NOT_FOUND'))
  await expect(http.fetchBlob('hash')).rejects.toBeInstanceOf(RemoteBlobMissingError)
  await expect(http.fetchBlob('hash')).rejects.toBeInstanceOf(RemoteBlobMissingError)
  await expect(http.fetchBlob('hash')).rejects.toThrow('Sync endpoint 400')
  await expect(http.fetchBlob('hash')).rejects.not.toBeInstanceOf(RemoteBlobMissingError)
  await expect(http.negotiateProtocolAndCapabilities()).rejects.not.toBeInstanceOf(RemoteBlobMissingError)
  await http.close()
})

it('invalidates late provisioning of a deleted server without preventing a new connection', async () => {
  const { database, service, state, endpoint, pending, entered, run, request } = cloudFixture()
  await entered.waiting
  await service.removeEndpoint(endpoint.endpointId)
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  pending.release()
  await expect(run).rejects.toThrow(/removed/)
  expect(state.findEndpoint(endpoint.endpointId)).toBeNull()
  await service.connectEndpoint(endpoint)
  expect(state.findEndpoint(endpoint.endpointId)?.url).toBe(endpoint.url)
  await service.close()
  database.close()
})

it.each(['address', 'space'])('does not overwrite a changed server %s after setup', async change => {
  const { database, service, state, endpoint, pending, entered, run } = cloudFixture()
  await entered.waiting
  const previous = state.findEndpoint(endpoint.endpointId)!
  const newer = change === 'address' ? { ...previous, url: 'https://localhost/new' } : { ...previous, syncSpaceId: 'other' }
  state.upsertEndpoint(newer)
  pending.release()
  await expect(run).rejects.toThrow()
  expect(state.findEndpoint(endpoint.endpointId)).toEqual(newer)
  await service.close()
  database.close()
})

it.each(['switch-back', 'pause', 'rebind'])('does not re-enable a trusted endpoint after %s during TLS', async mode => {
  const { service, state, pending, entered, endpoint, run, accounts, runtime, database } = lanFixture()
  try {
    service.configureEndpoint({ ...endpoint, enabled: false })
    const before = state.findEndpoint(endpoint.endpointId)
    const operation = service.connectManual('other-host.local')
    await entered.waiting
    const binding = runtime.findBinding(1)!
    if (mode === 'switch-back') {
      accounts.add({ type: 'local' })
      accounts.switchTo(1)
    } else if (mode === 'pause') runtime.upsertBinding({ ...binding, lifecycleState: 'PAUSED' })
    else runtime.upsertBinding({ ...binding, updatedAt: binding.updatedAt + 1 })
    pending.release()
    await expect(operation).rejects.toThrow(/changed|PAUSED/)
    expect(state.findEndpoint(endpoint.endpointId)).toEqual(before)
    expect(run).not.toHaveBeenCalled()
  } finally {
    pending.release()
    await service.close()
    database.close()
  }
})

it('手动探测未配对地址后只交接会话 ID，不把验证码作为传输异常返回', async () => {
  const { service, database, state, pending, run } = lanFixture()
  const pairing = service.getPairingCoordinator()
  const initiate = vi.spyOn(pairing, 'initiatePairing')
  vi.mocked(pairing.initiatePairing, { partial: true }).mockResolvedValue({ sessionId: 'new-pair', sasCode: '654321' })
  try {
    state.updateTrustedDeviceState({
      syncSpaceId: 'space', deviceId: 'device', trustState: 'REVOKED', authEpoch: 2, lastSeenAt: Date.now()
    })
    pending.release()
    expect(await service.connectManual('other-host.local')).toEqual({ pairingSessionId: 'new-pair' })
    expect(initiate).toHaveBeenCalledOnce()
    expect(run).not.toHaveBeenCalled()
  } finally {
    await service.close()
    database.close()
  }
})

it('uses system routing when a new manual hostname probe has no bound interface', async () => {
  const { service, database, state, endpoint, pending } = lanFixture()
  service.configureEndpoint({ ...endpoint, localBindAddress: '192.168.10.21' })
  pending.release()
  await service.connectManual('other-host.local')
  expect(state.findEndpoint(endpoint.endpointId)?.localBindAddress).toBeNull()
  await service.close()
  database.close()
})

it('discards a late manual TLS result but permits a fresh connection after deletion', async () => {
  const { service, database, state, pending, entered, endpoint, run } = lanFixture()
  const old = service.connectManual('localhost')
  await entered.waiting
  await service.removeEndpoint(endpoint.endpointId)
  pending.release()
  await expect(old).rejects.toThrow(/removed/)
  expect(state.findEndpoint(endpoint.endpointId)).toBeNull()
  expect(run).not.toHaveBeenCalled()
  await service.connectManual('localhost')
  expect(run).toHaveBeenCalledOnce()
  await service.close()
  database.close()
})

it('只把通过 TLS 核验的身份和实际保存的端点关联到匿名发现结果', async () => {
  const { service, database, state, pending, endpoint } = lanFixture()
  const peer = { endpointId: 'mdns:alias', deviceId: 'alias', displayName: 'phone', host: 'localhost', port: 8787,
    protocol: 'https' as const, syncSpaceIds: [], fingerprint: null, capabilities: null }
  vi.spyOn(DesktopMdnsDiscoveryProvider.prototype, 'discover').mockResolvedValue({ diagnostic: null, peers: [peer] })
  try {
    pending.release()
    expect((await service.discoverLan()).peers).toEqual([{ ...peer,
      verified: { deviceId: 'device', endpointId: endpoint.endpointId } }])
    expect(service.listTrustedDevices()[0]?.canRevoke).toBe(false)
    state.updateTrustedDeviceState({
      syncSpaceId: 'space', deviceId: 'device', trustState: 'REVOKED', authEpoch: 2, lastSeenAt: Date.now()
    })
    const revoked = await service.discoverLan()
    expect(revoked.peers[0]?.verified).toBeUndefined()
    expect(revoked.diagnostic?.message).toContain('revoked')
  } finally {
    await service.close()
    database.close()
  }
})

it('does not restore a removed endpoint from an earlier discovery scan', async () => {
  const { service, database, state, pending, entered, endpoint } = lanFixture()
  vi.spyOn(DesktopMdnsDiscoveryProvider.prototype, 'discover').mockResolvedValue({ diagnostic: null, peers: [{
    endpointId: 'scan', deviceId: 'anonymous', displayName: 'phone', host: 'localhost', port: 8787,
    protocol: 'https', syncSpaceIds: [], fingerprint: null, capabilities: null
  }] })
  const scan = service.discoverLan()
  await entered.waiting
  await service.removeEndpoint(endpoint.endpointId)
  pending.release()
  expect((await scan).peers[0]?.verified).toBeUndefined()
  expect(state.findEndpoint(endpoint.endpointId)).toBeNull()
  await service.close()
  database.close()
})

it('persists the selected LAN interface and keeps it across edits that omit it', async () => {
  const { service, database, state, endpoint } = lanFixture()
  const localBindAddress = '192.168.10.21'
  service.configureEndpoint({ ...endpoint, localBindAddress })
  expect(state.findEndpoint(endpoint.endpointId)?.localBindAddress).toBe(localBindAddress)
  service.configureEndpoint({ ...endpoint, displayName: 'new name' })
  expect(state.findEndpoint(endpoint.endpointId)?.localBindAddress).toBe(localBindAddress)
  await service.close()
  database.close()
})

it.each(['cancel', 'release-error'])('关闭 LAN 时自动发现区分正常取消和 UDP 回收故障：%s', async mode => {
  const { service, database } = fixture()
  const failure = new Error('UDP release failed')
  // 仅隔离物理网络，自动重连、发现器登记、代次取消和关闭屏障均走实际入口。
  vi.spyOn(LanInterfaces.prototype, 'hasUsableLanAddress', 'get').mockReturnValue(true)
  vi.spyOn(DesktopSyncLanListener.prototype, 'listen').mockResolvedValue({ host: '::', port: 8787 })
  vi.spyOn(DesktopMdnsAdvertisementProvider.prototype, 'start').mockResolvedValue(undefined)
  const open = vi.spyOn(MdnsSockets.prototype, 'open').mockResolvedValue(undefined)
  vi.spyOn(MdnsSockets.prototype, 'requireActive').mockImplementation(() => {})
  const release = vi.spyOn(MdnsSockets.prototype, 'close')
  if (mode === 'release-error') release.mockRejectedValueOnce(failure)
  try {
    await service.setLanSyncEnabled(true)
    expect(open).toHaveBeenCalled()
    const stopped = service.setLanSyncEnabled(false)
    if (mode === 'release-error') {
      await expect(stopped).rejects.toMatchObject({
        message: 'LAN shutdown failed',
        errors: [{ message: 'mDNS discovery shutdown failed', errors: [{ errors: [expect.anything(), failure] }] }]
      })
    } else {
      await expect(stopped).resolves.toEqual({ enabled: false, port: null })
    }
    expect(release).toHaveBeenCalledOnce()
  } finally {
    await service.close()
    database.close()
  }
})

it('fails the run before negotiation if persistent progress cannot be written', async () => {
  const { database, service } = fixture()
  const negotiate = vi.spyOn(SyncHttpEndpointSession.prototype, 'negotiateProtocolAndCapabilities')
    .mockRejectedValue(new Error('unexpected network request'))
  database.exec(`CREATE TRIGGER reject_progress BEFORE UPDATE ON sync_run_history
    WHEN NEW.stage='NEGOTIATING' BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`)
  await expect(service.run('a')).rejects.toThrow('history unavailable')
  expect(negotiate).not.toHaveBeenCalled()
  expect(service.listRunHistory()[0]).toMatchObject({ status: 'FAILED', errorMessage: expect.stringContaining('history unavailable') })
  await service.close()
  database.close()
})

it('interrupts the manual HTTP request and shares the real transport close result with its owner', async () => {
  const { database, service } = fixture()
  const entered = barrier()
  const aborted = vi.fn()
  vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_, options) => {
    const signal = options!.signal!
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => { aborted(); reject(signal.reason) }, { once: true })
      entered.release()
    })
  })
  const close = vi.spyOn(SyncHttpEndpointSession.prototype, 'close')
  const running = expect(service.run('a')).rejects.toThrow('Sync session closed')
  await entered.waiting
  const shutdown = service.close()
  expect(service.close()).toBe(shutdown)
  await Promise.all([running, shutdown])
  expect(aborted).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledTimes(2)
  expect(close.mock.results[0]!.value).toBe(close.mock.results[1]!.value)
  database.close()
})

it('reports a release failure to both the current request and the shutdown barrier', async () => {
  const { database, service, sessions } = fixture()
  const entered = barrier()
  const release = barrier()
  vi.spyOn(sessions, 'run').mockResolvedValue(result())
  vi.spyOn(SyncHttpEndpointSession.prototype, 'close').mockImplementationOnce(async () => {
    entered.release()
    await release.waiting
    throw new Error('release failed')
  })
  const run = expect(service.run('a')).rejects.toThrow('release failed')
  await entered.waiting
  const shutdown = expect(service.close()).rejects.toThrow('Sync shutdown failed')
  release.release()
  await Promise.all([run, shutdown])
  expect(service.listRunHistory()[0]?.status).toBe('FAILED')
  database.close()
})

it('continues eligible cloud work after local GC fails and stops both tasks on shutdown', async () => {
  const { database, service, sessions, state } = fixture()
  const failure = new Error('SNAPSHOT_BODY_CORRUPTED: required AI_HISTORY Blob is missing')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const local = vi.spyOn(sessions, 'maintainLocal').mockImplementation(() => { throw failure })
  const run = vi.spyOn(sessions, 'run').mockResolvedValue(result())
  try {
    // 已撤权端点不能因为本地缺件而绕过自动同步的准入条件。
    state.upsertEndpoint({ ...state.findEndpoint('b')!, lastError: 'AUTH_REVOKED' })
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(log).toHaveBeenCalledWith('Local Sync maintenance failed:', 'space', failure)
    expect(run.mock.calls.map(call => call[2].endpointId)).toEqual(['a'])
    expect(service.listRunHistory()).toMatchObject([{ endpointId: 'a', status: 'SUCCEEDED' }])
  } finally {
    await service.close()
    database.close()
  }
  await vi.advanceTimersByTimeAsync(POLL_MS)
  expect(local).toHaveBeenCalledOnce()
  expect(run).toHaveBeenCalledOnce()
})

it('skips a busy automatic opportunity but admits a late manual run after the first failure and release', async () => {
  const { database, service, sessions } = fixture()
  const release = barrier()
  const closed = barrier()
  const writes: string[] = []
  const observed: string[][] = []
  const run = vi.spyOn(sessions, 'run').mockRejectedValueOnce(new Error('offline')).mockImplementation(async (_, __, options) => {
    if (options.endpointId === 'a') observed.push([...writes])
    return result()
  })
  vi.spyOn(SyncHttpEndpointSession.prototype, 'close').mockImplementationOnce(async () => {
    closed.release()
    await release.waiting
  })
  const first = expect(service.run('a')).rejects.toThrow('offline')
  await closed.waiting
  writes.push('new')
  const next = service.run('a')
  await vi.advanceTimersByTimeAsync(POLL_MS)
  expect(run).toHaveBeenCalledTimes(2)
  expect(service.listRunHistory().filter(row => row.endpointId === 'a').map(row => row.status)).toEqual(['RUNNING'])
  release.release()
  await Promise.all([first, next])
  expect(observed).toEqual([['new']])
  expect(service.listRunHistory().filter(row => row.endpointId === 'a').map(row => row.status)).toEqual(['SUCCEEDED', 'FAILED'])
  await service.close()
  database.close()
})

it('does not cancel the active owner when a queued manual caller cancels', async () => {
  const { database, service, sessions } = fixture()
  const gate = barrier()
  const run = vi.spyOn(sessions, 'run').mockImplementation(async () => { await gate.waiting; return result() })
  const first = service.run('a')
  const cancel = new AbortController()
  const waiting = service.run('a', cancel.signal)
  cancel.abort(new Error('cancel waiter'))
  await expect(waiting).rejects.toThrow('cancel waiter')
  gate.release()
  await first
  expect(run).toHaveBeenCalledTimes(1)
  await service.close()
  database.close()
})

it('drains manual cloud work, rejects queued work, and never resumes MORE_WORK after shutdown', async () => {
  const { database, service, sessions } = fixture()
  const gate = barrier()
  const entered = barrier()
  const run = vi.spyOn(sessions, 'run').mockImplementation(async () => {
    entered.release()
    await gate.waiting
    return result('MORE_WORK')
  })
  const first = expect(service.run('a')).rejects.toThrow()
  await entered.waiting
  const next = expect(service.run('a')).rejects.toThrow()
  const finished = vi.fn()
  const shutdown = service.close().then(finished)
  await vi.advanceTimersByTimeAsync(CONTINUE_MS)
  expect(finished).not.toHaveBeenCalled()
  gate.release()
  await Promise.all([first, next, shutdown])
  expect(service.listRunHistory().map(row => row.status)).toEqual(['FAILED'])
  database.close()
  await expect(service.run('a')).rejects.toThrow(/closed/i)
  await vi.advanceTimersByTimeAsync(POLL_MS)
  expect(run).toHaveBeenCalledTimes(1)
})

it('removal invalidates an old continuation even if the ID is reused; stopping LAN preserves cloud work', async () => {
  const { database, service, sessions } = fixture()
  const run = vi.spyOn(sessions, 'run').mockResolvedValue(result('MORE_WORK'))
  await Promise.all([service.run('a'), service.run('b')])
  await service.removeEndpoint('a')
  service.configureEndpoint({ endpointId: 'a', displayName: 'new', kind: 'SERVER', syncSpaceId: 'space', url: 'https://localhost' })
  await service.setLanSyncEnabled(false)
  await vi.advanceTimersByTimeAsync(CONTINUE_MS)
  expect(run.mock.calls.map(call => call[2].endpointId)).toEqual(['a', 'b', 'b'])
  await service.close()
  database.close()
})

it('retains protocol and release errors, and permits a new run after failed cleanup', async () => {
  const { database, service, sessions } = fixture()
  const original = new Error('operation failed')
  const cleanup = new Error('close failed')
  vi.spyOn(sessions, 'run').mockRejectedValueOnce(original).mockResolvedValue(result())
  vi.spyOn(SyncHttpEndpointSession.prototype, 'close').mockRejectedValueOnce(cleanup)
  await expect(service.run('a')).rejects.toMatchObject({ errors: [original, cleanup] })
  await service.run('a')
  expect(service.listRunHistory().map(row => row.status)).toEqual(['SUCCEEDED', 'FAILED'])
  await service.close()
  database.close()
})

it('recovers interrupted rows only at startup and never from the history reader', async () => {
  const { database, service } = fixture()
  const history = new DesktopSyncRunHistory(database)
  const target = { syncSpaceId: 'space', endpointId: 'a', transport: 'SERVER', remoteDeviceId: null }
  history.start(target)
  history.recoverInterrupted()
  history.start(target)
  expect(service.listRunHistory().map(row => [row.status, row.errorCode])).toEqual([
    ['RUNNING', null], ['FAILED', 'INTERRUPTED']
  ])
  await service.close()
  database.close()
})

it('stops only the LAN generation, including a waiting manual intent and late MORE_WORK', async () => {
  vi.useFakeTimers()
  const lan: OutboundTarget = { endpointId: 'lan:device', localAccountId: 1, syncSpaceId: 's', lan: true, kind: 'LAN' }
  const cloud: OutboundTarget = { ...lan, endpointId: 'server', lan: false, kind: 'SERVER' }
  const gate = barrier()
  const pause = vi.fn(async () => {})
  const signals = new Map<string, AbortSignal>()
  const calls: string[] = []
  const queue = new SyncOutboundQueue(async ({ target, signal, onPause }) => {
    calls.push(target.endpointId)
    signals.set(target.endpointId, signal)
    onPause(pause)
    await gate.waiting
    return { endpointId: target.endpointId, ...result('MORE_WORK') }
  })
  const first = expect(queue.manual(lan)).rejects.toThrow('stopped')
  const second = expect(queue.manual(lan)).rejects.toThrow('stopped')
  const server = queue.manual(cloud)
  await queue.automatic(lan)
  await queue.pauseLan()
  const stop = queue.stopLan()
  expect(pause).toHaveBeenCalledOnce()
  expect(signals.get(lan.endpointId)?.aborted).toBe(true)
  expect(signals.get(cloud.endpointId)?.aborted).toBe(false)
  gate.release()
  await Promise.all([stop, first, second, server])
  await vi.advanceTimersByTimeAsync(CONTINUE_MS)
  expect(calls).toEqual(['lan:device', 'server', 'server'])
  await queue.close()
})
