import { describe, expect, it } from 'vitest'
import { createPublicKey, randomUUID, verify as cryptoVerify, X509Certificate } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import type { IncomingMessage } from 'node:http'
import { syncRequestHeaders } from './sync-http-request'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountRepository } from '../accounts/account-repository'
import { DesktopDatabase } from '../database/database'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { MemorySecretStore } from '../security/secret-store'
import { ownerRecoverySigningMaterial } from './sync-auth-wire'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { createDesktopPairing, type DesktopPairingCoordinator } from './sync-pairing-coordinator'
import { lanDeviceId, lanEndpointId } from './sync-lan-endpoint'
import { DesktopSyncRunHistory } from './sync-run-history'
import { DesktopSyncLanListener } from './desktop-sync-lan-listener'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { SyncIdentityRepository } from './sync-identity-repository'
import { localRuntimeCoordinator } from './sync-runtime-fixture'
import { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'
import { computeActiveGrant } from './sync-active-grant'
import { pairingCancelPayload, pairingConfirmPayload, pairingConfirmResponsePayload, verifyWithSpkiKey } from './sync-pairing'
import { SyncLanPeerTlsClient } from './sync-lan-tls'
import { SyncHttpEndpointSession } from './sync-http-session'
import { SyncApplyCoordinator } from './sync-apply-coordinator'
import { DesktopOperationBuilder } from './sync-operation-builder'
import { DesktopSyncOutboxAllocator } from './sync-outbox-allocator'
import { toSyncOperationEnvelope, type SyncRange } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { SyncServerHttp } from './server/sync-server-http'
import { SyncSessionCoordinator } from './sync-session-coordinator'
import { makeAuth } from './server/server-auth-fixture'
import { SyncLocalLanePolicy } from './sync-local-lane-policy'
import { LAN_BATCH_SIZE } from './lan-operation-receiver'
import { operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'

// 每台设备使用独立 SQLite、见证和真实监听器，授权初始状态与激活后的设备一致。
const createOwner = (deviceId: string, spaceId: string, databasePath: string) => {
  const database = new DesktopDatabase(databasePath)
  const runtime = new SyncRuntimeRepository(database.connection)
  const state = new SyncStateRepository(database.connection)
  const secrets = new MemorySecretStore()
  const keys = new DesktopSyncDeviceSigningKeyStore(secrets)
  const authLedger = new DesktopAuthLedgerService(runtime, state)
  const now = Date.now()
  runtime.replaceDeviceIdentity({ deviceId, witnessId: `witness-${deviceId}`, createdAt: now, updatedAt: now })
  const identity = new SyncIdentityRepository(database.connection)
  const witness = new DesktopSyncRollbackWitnessStore(secrets, `pairing-${deviceId}`)
  witness.replaceDevice(deviceId, `witness-${deviceId}`)
  const runtimeCoordinator = localRuntimeCoordinator(runtime, identity, witness)
  runtimeCoordinator.prepareSpace(1, spaceId, now)

  const publicKeySpkiBase64 = keys.publicKeySpkiBase64(deviceId)
  state.registerPeer({ syncSpaceId: spaceId, deviceId, publicKeySpkiBase64, status: 'ACTIVE', authEpoch: 0, updatedAt: now })
  const signer = new DesktopSyncOperationSigner(runtime, keys)
  const root = signer.signAuth({
    protocolVersion: 1,
    authObjectId: 'pending',
    syncSpaceId: spaceId,
    authEpoch: 0,
    authSequence: 0,
    objectType: 'SPACE_ROOT',
    authorDeviceId: deviceId,
    ownerDeviceId: deviceId,
    targetDeviceId: null,
    previousEpochFinalAcceptedPrefixByActorLane: {},
    revokeCutoffByActorLane: null,
    payloadJson: JSON.stringify({ ownerPublicKeySpkiBase64: publicKeySpkiBase64, publicKeySpkiBase64, spaceRootPublicKey: publicKeySpkiBase64 }),
    payloadHash: 'pending',
    signingDigest: 'pending',
    authorSignature: 'pending'
  })
  authLedger.append(spaceId, [root], now)
  const accounts = new AccountRepository(database.connection, secrets)
  const pairing: DesktopPairingCoordinator = createDesktopPairing({
    runtime, state, keys, authLedger, signer, accountId: () => accounts.currentId(), listenerPort: () => listener.tlsPort
  })
  const apply = new SyncApplyCoordinator(runtime, state)
  const localBlobStore = databasePath === ':memory:' ? undefined : new DesktopSyncLocalBlobStore(databasePath + '.blobs')
  const listener = new DesktopSyncLanListener({
    runtime, state, keys, ledger: authLedger, signer, apply, pairing, localBlobStore, localAccountId: () => accounts.currentId()
  }, { port: 0, host: '127.0.0.1' })
  accounts.onCurrentChanged(() => pairing.invalidate())
  return { accounts, runtimeCoordinator, database, runtime, state, keys, pairing, listener, signer, authLedger, witness, localBlobStore }
}

type PairingDevice = ReturnType<typeof createOwner>
type Pair = { initiator: PairingDevice; owner: PairingDevice }

/** 观察监听端实际收到请求的套接字，区分真正复用和新连接上的 TLS 会话恢复。 */
function observeStateConnections(port: number, path: string) {
  const requests = channel('http.server.request.start')
  const sockets: IncomingMessage['socket'][] = []
  const record = (event: unknown) => {
    const { request } = event as { request: IncomingMessage }
    if (request.socket.localPort === port && request.url === path) sockets.push(request.socket)
  }
  requests.subscribe(record)
  return { sockets, stop: () => requests.unsubscribe(record) }
}

/** 按每次响应的原始正文独立验签，包括同一连接上被拒绝的请求。 */
async function signedLanReply(peer: SyncLanPeerTlsClient, path: string, headers: Headers) {
  const response = await peer.fetch(path, { headers })
  const body = await response.text()
  const nonce = response.headers.get('x-sync-nonce')
  const timestamp = response.headers.get('x-sync-timestamp')
  const signature = response.headers.get('x-sync-signature')
  const material = `SYNC_LAN_RESPONSE\n${response.status}\n${timestamp}\n${nonce}\n${sha256Hex(body)}`
  expect(verifyWithSpkiKey(peer.identity.publicKeySpkiBase64, Buffer.from(material), signature!)).toBe(true)
  return { status: response.status, body, nonce, connection: response.headers.get('connection') }
}

/** 同一份真实字节分别用于本机正式清单、另一空间的网络预约和分块上传。 */
function articleUpload(text: string) {
  const bytes = Buffer.from(text)
  const hash = sha256Hex(text)
  const manifest = { hash, totalBytes: bytes.length, mediaType: 'text/plain', durability: 'SYNC_DURABLE' as const, referenceCount: 0 }
  const references = [{
    hash, replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article', ownerEntitySyncId: 'article-a',
    ownerEntityGeneration: 0, referenceKind: 'full_content'
  }]
  return { bytes, hash, manifest, reservation: { manifest, references } }
}

/** 监听、后台轮询和数据库资源按归属释放；重开检查在原数据库关闭后执行。 */
async function withDevices(action: (pair: Pair) => Promise<void>, afterClose?: (path: string) => void): Promise<void> {
  const tempDir = mkdtempSync(join(tmpdir(), 'origread-r11-pairing-'))
  try {
    const path = join(tempDir, 'initiator.sqlite')
    const initiator = createOwner('desktop-joining', 'space-local', path)
    const owner = createOwner('desktop-owner', 'space-target', join(tempDir, 'owner.sqlite'))
    try {
      await initiator.listener.listen()
      await owner.listener.listen()
      await action({ initiator, owner })
    } finally {
      await Promise.all([initiator.pairing.stop(), owner.pairing.stop()])
      await Promise.all([initiator.listener.close(), owner.listener.close()])
      initiator.database.close()
      owner.database.close()
    }
    afterClose?.(path)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/** 关闭重开后仍有真实 grant、端点及目标空间绑定。 */
function checkReopened(initiatorDatabasePath: string): void {
  const reopened = new DesktopDatabase(initiatorDatabasePath)
  try {
    const reopenedRuntime = new SyncRuntimeRepository(reopened.connection)
    const reopenedState = new SyncStateRepository(reopened.connection)
    expect(reopenedRuntime.findBinding(1)?.syncSpaceId).toBe('space-target')
    expect(reopenedRuntime.listAuthObjects('space-target')).toHaveLength(2)
    expect(computeActiveGrant(reopenedRuntime.listAuthObjects('space-target'), 'desktop-joining')).not.toBeNull()
    expect(reopenedState.findTrustedDevice('space-target', 'desktop-owner')?.trustState).toBe('TRUSTED')
    expect(reopenedState.listEndpoints('space-target').some((endpoint) => endpoint.endpointId === 'lan:desktop-owner' && endpoint.enabled)).toBe(true)
  } finally {
    reopened.close()
  }
}

/** 用真实签名请求独立控制“发起方先同意”和其本机是否已保存的顺序。 */
async function signedConsent({ initiator, owner }: Pair) {
  const session = await initiator.pairing.initiatePairing('127.0.0.1', owner.listener.bootstrapPort)
  const { sessionId, syncSpaceId, sasCode } = session
  const fields = { sessionId, syncSpaceId, sasCode, deviceId: 'desktop-joining', confirmed: true, timestamp: Date.now() }
  const signature = initiator.keys.signBase64(fields.deviceId, pairingConfirmPayload(fields).toString('utf8'))
  const request = { ...fields, signature }
  expect((await owner.pairing.handleConfirmRequest(request)).status).toBe('WAITING_PEER')
  return request
}

/** 用真实根密钥证明一次恢复，生成已验签的非零 epoch。 */
function recoverOwner(owner: PairingDevice): void {
  const space = 'space-target'
  const device = 'desktop-owner'
  const root = owner.runtime.listAuthObjects(space)[0]!
  const authEpoch = root.authEpoch + 1
  const recoveryProof = owner.keys.signBase64(device, ownerRecoverySigningMaterial(space, authEpoch, device, {}))
  const publicKeySpkiBase64 = owner.keys.publicKeySpkiBase64(device)
  const recovery = owner.signer.signAuth({
    ...root, authEpoch, objectType: 'OWNER_RECOVERY', targetDeviceId: device,
    payloadJson: JSON.stringify({ publicKeySpkiBase64, recoveryProof })
  })
  owner.authLedger.append(space, [recovery])
}

// 等真实轮询拿到加入方回执，不把本机写入授权当作双方完成。
function waitForReceipt(owner: PairingDevice, sessionId: string): Promise<void> {
  return new Promise(resolve => {
    const stop = owner.pairing.onSessionUpdated(session => {
      if (session.sessionId !== sessionId || session.status !== 'CONFIRMED') return
      stop()
      resolve()
    })
  })
}

// 同一安装切换独立本机账户，生成第二个受同一设备密钥签名的真实根。
function secondSpace(peer: PairingDevice, previous: string, space: string): void {
  const account = peer.accounts.add({ type: 'local' })
  peer.runtimeCoordinator.prepareSpace(account.id, space)
  const root = peer.runtime.listAuthObjects(previous)[0]!
  const deviceId = root.authorDeviceId
  peer.state.registerPeer({
    syncSpaceId: space, deviceId, publicKeySpkiBase64: peer.keys.publicKeySpkiBase64(deviceId),
    status: 'ACTIVE', authEpoch: root.authEpoch, updatedAt: Date.now()
  })
  peer.authLedger.append(space, [peer.signer.signAuth({ ...root, syncSpaceId: space })])
}

// 加入方先确认，两端都使用真实 TLS 和 AUTH。
async function pairTwoDevices({ initiator, owner }: Pair): Promise<void> {
  const { sessionId } = await initiator.pairing.initiatePairing('127.0.0.1', owner.listener.bootstrapPort)
  expect((await initiator.pairing.confirmSession(sessionId)).status).toBe('WAITING_PEER')
  expect((await owner.pairing.confirmSession(sessionId)).status).toBe('CONFIRMED')
  expect(initiator.pairing.getSession(sessionId)?.status).toBe('CONFIRMED')
}

// 与正式撤销同样基于本空间 AUTH 头签出下一条记录。
function revokeInSpace(owner: PairingDevice, space: string): void {
  const head = owner.runtime.listAuthObjects(space).at(-1)!
  owner.authLedger.append(space, [owner.signer.signAuth({
    ...head, objectType: 'MEMBER_REVOKE', authSequence: (head.authSequence ?? 0) + 1,
    targetDeviceId: 'desktop-joining', payloadJson: JSON.stringify({ targetDeviceId: 'desktop-joining' }),
    revokeCutoffByActorLane: {}
  })])
}

/** 用 A 的正式 Outbox、作者密钥及真实序号生成历史，再按场景选择 B 实际收到的部分。 */
function relayHistory(source: PairingDevice, count: number) {
  const { runtime, witness, signer } = source
  const context = source.runtimeCoordinator.markActive(1)
  const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
  return runtime.writeTransaction(() => {
    for (let i = 0; i < count; i++) {
      allocator.allocate(context, 'ARTICLE_STATE', { entityType: 'article', entitySyncId: String(i),
        mutationType: 'FIELD_SET', payloadJson: '{"field":"isStarred","value":true}' })
    }
    new DesktopOperationBuilder(runtime).buildPending(context.syncSpaceId, count)
    signer.signPending(context.syncSpaceId, count)
    return runtime.listSignedOperations(context.syncSpaceId, count)
  })
}

/** A 签出第三台设备 C 的授权；A 和 C 各自用独立密钥和固定 TLS 身份访问 B。 */
async function withRelay(pair: Pair, run: (sessions: { sender: SyncHttpEndpointSession; reader: SyncHttpEndpointSession }) => Promise<void>) {
  await pairTwoDevices(pair)
  const { owner, initiator } = pair
  const syncSpaceId = 'space-target'
  const readerKeys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const targetDeviceId = 'desktop-reader'
  const head = owner.runtime.listAuthObjects(syncSpaceId).at(-1)!
  const grant = makeAuth(owner.keys, { syncSpaceId, objectType: 'MEMBER_GRANT', targetDeviceId,
    authEpoch: head.authEpoch, authSequence: head.authSequence! + 1, authorDeviceId: head.ownerDeviceId,
    ownerDeviceId: head.ownerDeviceId, payload: { publicKeySpkiBase64: readerKeys.publicKeySpkiBase64(targetDeviceId) } })
  owner.authLedger.append(syncSpaceId, [grant])
  const connect = (keys: DesktopSyncDeviceSigningKeyStore, deviceId: string) => new SyncHttpEndpointSession({
    syncSpaceId, deviceId, signer: material => keys.signBase64(deviceId, material),
    baseUrl: `https://127.0.0.1:${initiator.listener.tlsPort}`,
    peerPublicKeySpkiBase64: initiator.keys.publicKeySpkiBase64('desktop-joining')
  })
  const sender = connect(owner.keys, head.ownerDeviceId)
  const reader = connect(readerKeys, targetDeviceId)
  try {
    await sender.pushAuthObjects([grant])
    await run({ sender, reader })
  } finally {
    await Promise.all([sender.close(), reader.close()])
  }
}

/** 用真实作者密钥生成已有版本留下的签名来源配置，不经当前已拦截凭据的 Builder。 */
function signedFeed(source: PairingDevice, template: SyncOperationRecord, input: { operationType: 'UPSERT' | 'FIELD_SET'; url: string }) {
  const { operationType, url } = input
  const payloadJson = JSON.stringify(operationType === 'FIELD_SET' ? { field: 'url', value: url } : { url })
  const row: SyncOperationRecord = { ...template, entityType: 'feed', operationType, replicationLaneId: 'LIBRARY',
    operationId: operationId(template.syncSpaceId, template.actorIncarnationId, 'LIBRARY', template.sequence),
    payloadJson, payloadHash: sha256Hex(payloadJson) }
  return toSyncOperationEnvelope({ ...row, signingDigest: operationSigningDigest(row),
    authorSignature: source.keys.signBase64(row.authorDeviceId, operationSigningMaterial(row)) })
}

/** B 主动同步同一批历史到空端点，确认在 HTTP 提交前失败，整批未写入。 */
async function checkConfigPush(peer: PairingDevice, range: SyncRange, marker: string) {
  const { runtime, state, signer } = peer
  const space = 'space-target'
  const deviceId = runtime.findDeviceIdentity()!.deviceId
  const folder = mkdtempSync(join(tmpdir(), 'origread-config-relay-'))
  const server = new SyncServerHttp({ databasePath: join(folder, 'server.db'), port: 0 })
  const { port } = await server.listen()
  const session = new SyncHttpEndpointSession({ baseUrl: `http://127.0.0.1:${port}`, syncSpaceId: space, deviceId,
    signer: material => peer.keys.signBase64(deviceId, material) })
  try {
    const [root, ...others] = runtime.listAuthObjects(space)
    server.store.initializeSpace(root!)
    server.store.appendAuthObjects(space, others)
    const coordinator = new SyncSessionCoordinator({ runtime, state, signer,
      apply: new SyncApplyCoordinator(runtime, state), builder: new DesktopOperationBuilder(runtime) })
    const result = coordinator.run(space, session, { resolvePeerKey: state.findPeer.bind(state) })
    await expect(result).rejects.toThrow(/CREDENTIAL_REQUIRED/)
    await expect(result).rejects.not.toThrow(marker)
    expect(server.store.requestOperations(space, [range]).operations).toEqual([])
  } finally {
    await Promise.all([session.close(), server.close()])
    rmSync(folder, { recursive: true, force: true })
  }
}

it.each(['UPSERT', 'FIELD_SET'] as const)('既有签名来源 %s 在主动推送、LAN 取页和快照连续尾部公告使用相同凭据规则', operationType =>
  withDevices(pair => withRelay(pair, async ({ sender, reader }) => {
    const { owner, initiator } = pair
    const history = relayHistory(owner, 4)
    const marker = randomUUID()
    const safe = signedFeed(owner, history[1]!, { operationType, url: 'https://example.org/feed?sort=new' })
    const bridge = signedFeed(owner, history[2]!, { operationType, url: 'https://example.org/feed?lang=zh' })
    const blocked = signedFeed(owner, history[3]!, { operationType, url: `https://example.org/feed?access_token=${marker}` })
    const { syncSpaceId, actorIncarnationId, replicationLaneId } = safe
    const range = { actorIncarnationId, replicationLaneId, fromSequence: safe.sequence, toSequence: blocked.sequence }
    initiator.state.rebaseSnapshotCoverage(syncSpaceId, { LIBRARY: { [actorIncarnationId]: 1 } })
    expect((await sender.pushOperations([safe, blocked])).acceptedOperationIds).toHaveLength(2)
    // 缺口外的受限日志不能干扰合法尾巴；带业务 query 的签名值须原样返回。
    const state = await reader.getRemoteStateVector()
    expect(state.coverage.retained).toEqual({ LIBRARY: { [actorIncarnationId]: safe.sequence } })
    const page = await reader.requestOperations([{ ...range, toSequence: safe.sequence }])
    expect(page.operations).toEqual([safe])
    expect((await sender.pushOperations([bridge])).acceptedOperationIds).toEqual([bridge.operationId])
    await checkConfigPush(initiator, range, marker)
    const missing = { ...range, fromSequence: 1, toSequence: 1 }
    await expect(reader.requestOperations([range, missing])).rejects.toThrow(/409.*BASELINE_REQUIRED/)
    for (const request of [() => reader.requestOperations([range]), () => reader.getRemoteStateVector()]) {
      const result = request()
      await expect(result).rejects.toThrow(/400.*CREDENTIAL_REQUIRED/)
      await expect(result).rejects.not.toThrow(marker)
    }
    expect(toSyncOperationEnvelope(initiator.runtime.findOperation(blocked.operationId)!)).toEqual(blocked)
  })))

it('构建 FIELD_SET 时保留普通 URL 查询，凭据仍留在本机待办，不写入待签日志', async () => {
  const peer = createOwner('source', 'space-config', ':memory:')
  const { runtime, witness, signer } = peer
  try {
    const context = peer.runtimeCoordinator.markActive(1)
    const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
    const builder = new DesktopOperationBuilder(runtime)
    const enqueue = (payloadJson: string) => runtime.writeTransaction(() => allocator.allocate(context, 'LIBRARY', {
      entityType: 'feed', entitySyncId: 'feed-1', mutationType: 'FIELD_SET', payloadJson
    }))
    const safe = enqueue(JSON.stringify({ field: 'url', value: 'https://example.org/feed?sort=new' }))
    expect(builder.buildPending(context.syncSpaceId)).toBe(1)
    expect(signer.signPending(context.syncSpaceId)).toBe(1)
    expect(runtime.listSignedOperations(context.syncSpaceId)[0]?.payloadJson).toBe(safe.payloadJson)
    const blocked = enqueue(JSON.stringify({ field: 'url', value: `https://example.org/feed?access_token=${randomUUID()}` }))
    expect(() => builder.buildPending(context.syncSpaceId)).toThrow(/CREDENTIAL_REQUIRED: url/)
    expect(runtime.outbox.listPendingOutbox(context.syncSpaceId)).toEqual([blocked])
    expect(runtime.listOperationsByStatus(context.syncSpaceId, 'AWAITING_SIGNATURE')).toEqual([])
  } finally {
    await peer.pairing.stop()
    peer.database.close()
  }
})

describe('Desktop R11 LAN Sync & Pairing', () => {
  it('B 只有 A 的快照与尾巴时，向 C 提示恢复基线，并保持 ACK 和持有前缀独立', () =>
    withDevices(pair => withRelay(pair, async ({ sender, reader }) => {
      const { state, runtime } = pair.initiator
      const history = relayHistory(pair.owner, 13)
      const tail = history[10]!
      const { syncSpaceId, replicationLaneId, actorIncarnationId } = tail
      const range = { replicationLaneId, actorIncarnationId, fromSequence: 1, toSequence: 11 }
      const snapshot = { ARTICLE_STATE: { [actorIncarnationId]: 10 } }
      state.rebaseSnapshotCoverage(syncSpaceId, snapshot)
      const before = await reader.getRemoteStateVector()
      expect(before.coverage.snapshot).toEqual(snapshot)
      expect(before.coverage.retained).toEqual({})
      await expect(reader.requestOperations([range])).rejects.toThrow(/409.*BASELINE_REQUIRED/)
      const ack = await sender.pushOperations([toSyncOperationEnvelope(tail), toSyncOperationEnvelope(history[12]!)])
      expect(ack.acceptedOperationIds).toHaveLength(2)
      expect(ack.coverage.retained).toEqual({})
      expect((await reader.getRemoteStateVector()).coverage.retained).toEqual({ ARTICLE_STATE: { [actorIncarnationId]: 11 } })
      await expect(reader.requestOperations([range])).rejects.toThrow(/409.*BASELINE_REQUIRED/)
      const page = await reader.requestOperations([{ ...range, fromSequence: 11 }])
      expect(page.operations).toEqual([toSyncOperationEnvelope(tail)])
      expect(page.coverage.retained).toEqual({})
      expect(state.getCoverage(syncSpaceId).retained).toEqual({})
      expect((await reader.requestOperations([{ ...range, fromSequence: 12, toSequence: 12 }])).operations).toEqual([])
      const ackPrefix = await sender.pushOperations([toSyncOperationEnvelope(history[0]!), toSyncOperationEnvelope(history[2]!)])
      expect(ackPrefix.coverage.retained).toEqual({ ARTICLE_STATE: { [actorIncarnationId]: 1 } })
      await expect(reader.requestOperations([range])).rejects.toThrow(/409.*BASELINE_REQUIRED/)
      state.markRejected(tail.operationId, { reason: 'AUTH_REVOKED', digest: null })
      expect((await reader.getRemoteStateVector()).coverage.retained).toEqual(ackPrefix.coverage.retained)
      expect((await reader.requestOperations([{ ...range, fromSequence: 11 }])).operations).toEqual([])
      expect(runtime.listAuthObjects(syncSpaceId).map(row => row.objectType)).not.toContain('AUTH_STABILITY_CHECKPOINT')
    })))

  it('分页按剩余条数判定 GC 缺口，暂停域、未签名和冲突隔离历史不可转发', () =>
    withDevices(pair => withRelay(pair, async ({ sender, reader }) => {
      const { state, runtime } = pair.initiator
      const history = relayHistory(pair.owner, LAN_BATCH_SIZE + 2)
      const first = history[0]!
      const { syncSpaceId, replicationLaneId, actorIncarnationId } = first
      const range = { replicationLaneId, actorIncarnationId, fromSequence: 1, toSequence: LAN_BATCH_SIZE - 1 }
      const last = { ...range, fromSequence: LAN_BATCH_SIZE, toSequence: LAN_BATCH_SIZE + 1 }
      const ack = await sender.pushOperations([toSyncOperationEnvelope(first)])
      expect(ack.coverage.received).toEqual({ ARTICLE_STATE: { [actorIncarnationId]: 1 } })
      runtime.writeTransaction(() => {
        for (const row of history.slice(1, LAN_BATCH_SIZE)) runtime.insertOperationIgnore(row)
        runtime.insertOperationIgnore({ ...history.at(-1)!, authorSignature: null, buildStatus: 'AWAITING_SIGNATURE' })
        state.upsertCoverage({ space: syncSpaceId, lane: replicationLaneId, actor: actorIncarnationId },
          { stableGcPrefix: last.toSequence })
      })
      expect((await reader.requestOperations([range, last])).operations).toHaveLength(LAN_BATCH_SIZE)
      await expect(reader.requestOperations([{ ...range, fromSequence: 2 }, last])).rejects.toThrow(/409.*BASELINE_REQUIRED/)
      const unsigned = { ...range, fromSequence: last.toSequence + 1, toSequence: last.toSequence + 1 }
      expect((await reader.requestOperations([unsigned])).operations).toEqual([])
      expect((await reader.getRemoteStateVector()).coverage.retained).toEqual(ack.coverage.retained)
      const policy = new SyncLocalLanePolicy(runtime.databaseHandle())
      policy.set(syncSpaceId, replicationLaneId, 'PAUSED')
      expect((await reader.requestOperations([range, last])).operations).toEqual([])
      const paused = await reader.getRemoteStateVector()
      expect(paused.coverage.stableGc).toEqual({})
      expect(paused.coverage.received).toEqual(ack.coverage.received)
      policy.set(syncSpaceId, replicationLaneId, 'ENABLED')
      const conflict = { ...first, entitySyncId: 'other' }
      const signed = { ...conflict, signingDigest: operationSigningDigest(conflict),
        authorSignature: pair.owner.keys.signBase64(first.authorDeviceId, operationSigningMaterial(conflict)) }
      const receipt = await sender.pushOperations([toSyncOperationEnvelope(signed)])
      expect(receipt.rejected[0]?.code).toBe('DOT_COLLISION')
      expect((await reader.requestOperations([range, last])).operations).toEqual([])
      const isolated = await reader.getRemoteStateVector()
      expect(isolated.coverage.stableGc).toEqual({})
      expect(isolated.coverage.retained).toEqual({})
      expect(isolated.coverage.received).toEqual(ack.coverage.received)
      expect(runtime.getSignedCoverage(syncSpaceId, ack.coverage.retained)).toEqual(ack.coverage.retained)
      expect(runtime.getSignedCoverage(syncSpaceId).ARTICLE_STATE?.[actorIncarnationId]).toBe(LAN_BATCH_SIZE)
      const next = pair.owner.runtime.listPushableOperations(syncSpaceId, isolated.coverage.received, { limit: 1 })
      expect(next[0]?.sequence).toBe(2)
    })))

  it('keeps legacy and scoped LAN endpoints, history and cursors independent after reopening', () =>
    withDevices(async pair => {
      const { initiator, owner } = pair
      await pairTwoDevices(pair)
      const legacy = 'lan:desktop-owner'
      const initial = initiator.state.findEndpoint(legacy)
      const history = new DesktopSyncRunHistory(initiator.database.connection)
      const record = history.start({ syncSpaceId: 'space-target', endpointId: legacy, transport: 'LAN', remoteDeviceId: 'desktop-owner' })
      history.succeed(record)
      initiator.state.saveCursor({ endpointId: legacy, syncSpaceId: 'space-target' }, { serverEpoch: 'epoch', logOffset: 5, checkpointHash: 'cut' })
      secondSpace(owner, 'space-target', 'space:b')
      secondSpace(initiator, 'space-local', 'second-local')
      await pairTwoDevices(pair)
      expect(initiator.state.findEndpoint(legacy)).toEqual(initial)
      const isolated = lanEndpointId(initiator.state, 'space:b', 'desktop-owner')
      expect(isolated).not.toBe(legacy)
      expect(lanDeviceId('space:b', isolated)).toBe('desktop-owner')
      expect(() => lanDeviceId('space-target', isolated)).toThrow(/another Sync Space/)
      revokeInSpace(owner, 'space:b')
      expect(owner.state.findEndpoint('lan:desktop-joining')?.enabled).toBe(true)
      expect(owner.state.findEndpoint(lanEndpointId(owner.state, 'space:b', 'desktop-joining'))?.enabled).toBe(false)
    }, path => {
      const database = new DesktopDatabase(path)
      try {
        const state = new SyncStateRepository(database.connection)
        const history = new DesktopSyncRunHistory(database.connection)
        expect(history.list('space-target')[0]?.endpointId).toBe('lan:desktop-owner')
        expect(state.readCursor('lan:desktop-owner', 'space-target')?.logOffset).toBe(5)
        const isolated = lanEndpointId(state, 'space:b', 'desktop-owner')
        expect(state.findEndpoint(isolated)?.syncSpaceId).toBe('space:b')
        state.deleteEndpoint('lan:desktop-owner')
        expect(lanEndpointId(state, 'space:b', 'desktop-owner')).toBe(isolated)
      } finally {
        database.close()
      }
    }))

  it('keeps the owner waiting when the joining account cannot import AUTH', () =>
    withDevices(async ({ owner, initiator }) => {
      const second = initiator.accounts.add({ type: 'local' })
      initiator.runtimeCoordinator.prepareSpace(second.id, 'space-target')
      initiator.accounts.switchTo(1)
      const { sessionId } = await initiator.pairing.initiatePairing('127.0.0.1', owner.listener.bootstrapPort)
      await owner.pairing.confirmSession(sessionId)
      const states: string[] = []
      owner.pairing.onSessionUpdated(session => states.push(session.status))
      await expect(initiator.pairing.confirmSession(sessionId)).rejects.toThrow(/PAIRING_SPACE_ALREADY_BOUND/)
      expect(states).not.toContain('CONFIRMED')
      expect(owner.pairing.getSession(sessionId)?.status).toBe('WAITING_PEER')
      expect(owner.runtime.listAuthObjects('space-target')).toHaveLength(2)
    }))

  it('separates an owner grant from peer acceptance and signs replay without a second grant', () =>
    withDevices(async pair => {
      const { owner, initiator } = pair
      const request = await signedConsent(pair)
      const { sessionId, syncSpaceId } = request
      const states: string[] = []
      owner.pairing.onSessionUpdated(current => states.push(current.status))
      expect((await owner.pairing.confirmSession(sessionId)).status).toBe('WAITING_PEER')
      expect(states).not.toContain('CONFIRMED')
      const first = owner.state.findTrustedDevice(syncSpaceId, 'desktop-joining')
      expect(first?.trustState).toBe('TRUSTED')
      expect((await owner.pairing.handleConfirmRequest(request)).status).toBe('CONFIRMED')
      expect(owner.pairing.getSession(sessionId)?.status).toBe('WAITING_PEER')
      expect((await initiator.pairing.confirmSession(sessionId)).status).toBe('CONFIRMED')
      expect((await owner.pairing.confirmSession(sessionId)).status).toBe('CONFIRMED')
      expect(owner.state.findTrustedDevice(syncSpaceId, 'desktop-joining')).toEqual(first)
      expect(owner.runtime.listAuthObjects(syncSpaceId)).toHaveLength(2)
    }))

  it.each(['REJECTED', 'EXPIRED'])('does not publish success when the peer returns %s after an owner grant', status =>
    withDevices(async pair => {
      const { initiator, owner } = pair
      const request = await signedConsent(pair)
      if (status === 'EXPIRED') initiator.pairing.invalidate()
      else {
        const fields = { ...request, deviceId: 'desktop-owner', confirmed: false }
        const signature = owner.keys.signBase64(fields.deviceId, pairingConfirmPayload(fields).toString('utf8'))
        await initiator.pairing.handleConfirmRequest({ ...fields, signature })
      }
      const states: string[] = []
      owner.pairing.onSessionUpdated(current => states.push(current.status))
      const result = await owner.pairing.confirmSession(request.sessionId)
      expect(states).not.toContain('CONFIRMED')
      expect(result.status).toBe(status)
      expect(result.failureMessage).toContain('本机已授权')
      expect(owner.runtime.listAuthObjects(request.syncSpaceId)).toHaveLength(2)
    }))

  it('reopens paired trust and the peer cache at the verified recovery epoch', () =>
    withDevices(async ({ initiator, owner }) => {
      recoverOwner(owner)
      const { sessionId } = await initiator.pairing.initiatePairing('127.0.0.1', owner.listener.bootstrapPort)
      await owner.pairing.confirmSession(sessionId)
      expect((await initiator.pairing.confirmSession(sessionId)).status).toBe('CONFIRMED')
      expect(owner.state.findTrustedDevice('space-target', 'desktop-joining')?.authEpoch).toBe(1)
      expect(owner.state.findPeer('space-target', 'desktop-joining')?.authEpoch).toBe(1)
    }, path => {
      const db = new DesktopDatabase(path)
      try {
        const state = new SyncStateRepository(db.connection)
        expect(state.findTrustedDevice('space-target', 'desktop-owner')?.authEpoch).toBe(1)
        expect(state.findPeer('space-target', 'desktop-owner')?.authEpoch).toBe(1)
      } finally {
        db.close()
      }
    }))

  it('authenticates repeated cancellation without reviving the session', () => withDevices(async ({ initiator, owner }) => {
    const cancelledByInitiator = await initiator.pairing.initiatePairing('127.0.0.1', owner.listener.bootstrapPort)
    const cancelledByInitiatorPeer = owner.pairing.getSession(cancelledByInitiator.sessionId)
    expect(cancelledByInitiatorPeer?.status).toBe('WAITING_CONFIRMATION')
    await initiator.pairing.cancelSession(cancelledByInitiator.sessionId)
    expect(initiator.pairing.getSession(cancelledByInitiator.sessionId)?.status).toBe('CANCELLED')
    expect(owner.pairing.getSession(cancelledByInitiator.sessionId)?.status).toBe('CANCELLED')
    expect(owner.pairing.getSession(cancelledByInitiator.sessionId)?.cancellationOrigin).toBe('PEER')

    const duplicateTimestamp = Date.now()
    const duplicateReason = 'USER_CANCELLED'
    const duplicatePayload = pairingCancelPayload({
      sessionId: cancelledByInitiator.sessionId, deviceId: 'desktop-joining',
      reason: duplicateReason, timestamp: duplicateTimestamp
    })
    const tlsClient = await SyncLanPeerTlsClient.connect(
      `https://127.0.0.1:${owner.listener.tlsPort}`,
      { expectedPublicKeySpkiBase64: owner.keys.publicKeySpkiBase64('desktop-owner'), expectedDeviceId: 'desktop-owner' }
    )
    try {
      const duplicateCancel = await tlsClient.fetch(`https://127.0.0.1:${owner.listener.tlsPort}/v1/pairing/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: cancelledByInitiator.sessionId,
          reason: duplicateReason,
          deviceId: 'desktop-joining',
          timestamp: duplicateTimestamp,
          signature: initiator.keys.signBase64('desktop-joining', duplicatePayload.toString('utf8')),
        }),
      })
      expect(duplicateCancel.status).toBe(204)
    } finally {
      tlsClient.close()
    }
    const cancelledConfirm = await initiator.pairing.confirmSession(cancelledByInitiator.sessionId)
    expect(cancelledConfirm.status).toBe('CANCELLED')
    expect(initiator.state.listTrustedDevices('space-target')).toHaveLength(0)
  }))

  it('allows simultaneous cancellation from both roles', () => withDevices(async ({ initiator, owner }) => {
    const cancelledSimultaneously = await owner.pairing.initiatePairing('127.0.0.1', initiator.listener.bootstrapPort)
    const initiatorSimultaneousPeer = initiator.pairing.getSession(cancelledSimultaneously.sessionId)
    expect(initiatorSimultaneousPeer?.status).toBe('WAITING_CONFIRMATION')
    await Promise.all([
      owner.pairing.cancelSession(cancelledSimultaneously.sessionId),
      initiator.pairing.cancelSession(cancelledSimultaneously.sessionId),
    ])
    expect(owner.pairing.getSession(cancelledSimultaneously.sessionId)?.status).toBe('CANCELLED')
    expect(initiator.pairing.getSession(cancelledSimultaneously.sessionId)?.status).toBe('CANCELLED')
  }))

  it.each(['owner', 'joiner'])('pairs over real listeners and persists exactly one grant: %s first', first =>
    withDevices(async ({ owner, initiator }) => {
      const { sessionId } = await initiator.pairing.initiatePairing('127.0.0.1', owner.listener.bootstrapPort)
      expect(owner.pairing.getSession(sessionId)?.syncSpaceId).toBe('space-target')
      expect(initiator.state.listTrustedDevices('space-target')).toHaveLength(0)
      const [earlier, later] = first === 'owner' ? [owner, initiator] as const : [initiator, owner] as const
      expect((await earlier.pairing.confirmSession(sessionId)).status).toBe('WAITING_PEER')
      const completed = waitForReceipt(owner, sessionId)
      const joined = await later.pairing.confirmSession(sessionId)
      await completed
      expect(earlier.pairing.getSession(sessionId)?.status).toBe('CONFIRMED')
      expect(joined.status).toBe('CONFIRMED')
      expect(initiator.runtime.findBinding(1)?.syncSpaceId).toBe('space-target')
      expect(initiator.runtime.listAuthObjects('space-target').map((object) => object.objectType)).toEqual(['SPACE_ROOT', 'MEMBER_GRANT'])
      expect(computeActiveGrant(initiator.runtime.listAuthObjects('space-target'), 'desktop-joining')).not.toBeNull()
      expect(initiator.state.findTrustedDevice('space-target', 'desktop-owner')?.trustState).toBe('TRUSTED')
      expect(owner.state.findTrustedDevice('space-target', 'desktop-joining')?.trustState).toBe('TRUSTED')
      expect(owner.runtime.findActiveGrant('space-target', 'desktop-joining')).not.toBeNull()
      expect(initiator.state.listEndpoints('space-target').some((endpoint) => endpoint.endpointId === 'lan:desktop-owner' && endpoint.enabled)).toBe(true)
      // 模拟已成功授权但确认回包丢失，两个方向的合法重放均须可验签，且不重写信任。
      for (const [peer, local, localId, peerId] of [
        [owner, initiator, 'desktop-joining', 'desktop-owner'],
        [initiator, owner, 'desktop-owner', 'desktop-joining']
      ] as const) {
        const { sessionId, syncSpaceId, sasCode } = joined
        const before = peer.state.findTrustedDevice(syncSpaceId, localId)
        const fields = { sessionId, syncSpaceId, sasCode, deviceId: localId, confirmed: true, timestamp: Date.now() }
        const signature = local.keys.signBase64(localId, pairingConfirmPayload(fields).toString('utf8'))
        const receipt = await peer.pairing.handleConfirmRequest({ ...fields, signature })
        expect(receipt.status).toBe('CONFIRMED')
        const payload = pairingConfirmResponsePayload(sessionId, receipt.status, receipt.timestamp!)
        expect(verifyWithSpkiKey(peer.keys.publicKeySpkiBase64(peerId), payload, receipt.signature!)).toBe(true)
        expect(peer.state.findTrustedDevice(syncSpaceId, localId)).toEqual(before)
        expect(peer.runtime.listAuthObjects(syncSpaceId)).toHaveLength(2)
      }
    }, checkReopened))

  it.each(['switch', 'delete'])('does not adopt the target Space after a late confirmation: %s', change =>
    withDevices(async ({ owner, initiator }) => {
      const { accounts, runtime, runtimeCoordinator, pairing } = initiator
      const other = accounts.add({ type: 'local' })
      runtimeCoordinator.prepareSpace(other.id, 'space-b')
      accounts.switchTo(1)
      const before = runtime.findBinding(other.id)
      const { sessionId } = await pairing.initiatePairing('127.0.0.1', owner.listener.bootstrapPort)
      await owner.pairing.confirmSession(sessionId)
      // OWNER 已提交但尚未发出回执，此时切换或删除发起账户。
      const unsubscribe = owner.pairing.onSessionUpdated(session => {
        if (!session.ownerGrantCommitted) return
        unsubscribe()
        if (change === 'switch') accounts.switchTo(other.id)
        else runtimeCoordinator.detachLocalAccount(1, () => accounts.delete(1))
      })
      await expect(pairing.confirmSession(sessionId)).rejects.toThrow()
      expect(owner.pairing.getSession(sessionId)?.status).toBe('WAITING_PEER')
      expect(accounts.currentId()).toBe(other.id)
      expect(runtime.findBinding(other.id)).toEqual(before)
      expect(runtime.findBindingBySpace('space-target')).toBeNull()
      expect(initiator.state.listTrustedDevices('space-target')).toEqual([])
      expect(runtime.listAuthObjects('space-target')).toEqual([])
      expect(pairing.listSessions()).toEqual([])
    }))

  it('durable trust persistence stores, lists, and updates trusted devices', () => {
    const database = new DesktopDatabase(':memory:')
    const state = new SyncStateRepository(database.connection)

    const now = Date.now()
    state.upsertTrustedDevice({
      id: 'space-1:dev-phone',
      syncSpaceId: 'space-1',
      deviceId: 'dev-phone',
      staticPublicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtestpubkey',
      fingerprint: 'abcd1234ef5678',
      displayName: 'My Phone',
      platform: 'ANDROID',
      trustState: 'TRUSTED',
      pairedAt: now,
      lastSeenAt: now,
      authEpoch: 1
    })

    const list = state.listTrustedDevices('space-1')
    expect(list).toHaveLength(1)
    expect(list[0]?.deviceId).toBe('dev-phone')
    expect(list[0]?.trustState).toBe('TRUSTED')

    state.updateTrustedDeviceState({
      syncSpaceId: 'space-1', deviceId: 'dev-phone', trustState: 'REVOKED', authEpoch: 2, lastSeenAt: now + 100
    })
    const updated = state.findTrustedDevice('space-1', 'dev-phone')
    expect(updated?.trustState).toBe('REVOKED')
    expect(updated?.authEpoch).toBe(2)

    state.deleteTrustedDevice('space-1', 'dev-phone')
    expect(state.listTrustedDevices('space-1')).toHaveLength(0)
  })

  it('DesktopSyncLanListener serves business routes over pinned TLS and rejects cleartext', () =>
    withDevices(async ({ owner }) => {
      const { listener, keys } = owner
      expect(listener.bootstrapPort).toBeGreaterThan(0)
      const secureBase = `https://127.0.0.1:${listener.tlsPort}`
      const tlsPeer = await SyncLanPeerTlsClient.connect(secureBase, {
        expectedPublicKeySpkiBase64: keys.publicKeySpkiBase64('desktop-owner'), expectedDeviceId: 'desktop-owner'
      })
      try {
        const res = await tlsPeer.fetch('/healthz')
        expect(res.status).toBe(200)
        expect(res.headers.get('connection')).toBe('close')
        expect(await res.json()).toEqual({ ok: true, protocol: 'origread-sync-v1' })
        const status = await tlsPeer.fetch('/v1/pairing/status?sessionId=non-existent')
        expect(status.status).toBe(404)
        expect(await status.json()).toMatchObject({ error: 'NOT_FOUND' })
      } finally {
        tlsPeer.close()
      }
      const cleartext = await fetch(`http://127.0.0.1:${listener.bootstrapPort}/healthz`)
      expect(cleartext.status).toBe(426)
    }))

  it('DesktopSyncLanListener capabilities declares CORE_META, AUTH, LIBRARY (B14)', () =>
    withDevices(async ({ owner }) => {
      expect(owner.listener.capabilities.supportedReplicationLanes).toEqual([
        'CORE_META', 'AUTH', 'LIBRARY', 'ARTICLE_STATE', 'CONFIG', 'AI_HISTORY'
      ])
    }))

  it('healthz exposes liveness only and identity is returned only by a signed POST challenge', () =>
    withDevices(async ({ owner: { listener, keys } }) => {
      const port = listener.bootstrapPort
      const nonce = randomUUID()
      const getChallenge = await fetch(`http://127.0.0.1:${port}/v1/auth/challenge?nonce=${nonce}`)
      expect(getChallenge.status).toBe(426)

      const challengeRes = await fetch(`http://127.0.0.1:${port}/v1/auth/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nonce })
      })
      expect(challengeRes.status).toBe(200)
      expect(challengeRes.headers.get('connection')).toBe('close')
      const challenge = await challengeRes.json() as {
        deviceId: string
        nonce: string
        timestamp: number
        signature: string
        publicKeySpkiBase64: string
        tlsCertificateDerBase64: string
      }
      expect(challenge.deviceId).toBe('desktop-owner')
      expect(challenge.nonce).toBe(nonce)
      expect(Math.abs(Date.now() - challenge.timestamp)).toBeLessThanOrEqual(120_000)
      expect(challenge.publicKeySpkiBase64).toBe(keys.publicKeySpkiBase64('desktop-owner'))
      const certificate = new X509Certificate(Buffer.from(challenge.tlsCertificateDerBase64, 'base64'))
      expect(certificate.verify(certificate.publicKey)).toBe(true)
      expect(certificate.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')).toBe(challenge.publicKeySpkiBase64)
      const publicKey = createPublicKey({
        key: Buffer.from(challenge.publicKeySpkiBase64, 'base64'),
        format: 'der',
        type: 'spki'
      })
      const material = `CHALLENGE_RESPONSE:${challenge.deviceId}:${challenge.nonce}:${challenge.timestamp}`
      expect(cryptoVerify('sha256', Buffer.from(material, 'utf8'), publicKey, Buffer.from(challenge.signature, 'base64'))).toBe(true)
    }))

  it('LAN 同步复用 TLS 连接但逐次验签，重放、客户端关闭和停止监听均释放连接', () =>
    withDevices(async pair => {
      await pairTwoDevices(pair)
      const { initiator, owner } = pair
      const baseUrl = `https://127.0.0.1:${initiator.listener.tlsPort}`
      const peer = await SyncLanPeerTlsClient.connect(baseUrl, {
        expectedPublicKeySpkiBase64: initiator.keys.publicKeySpkiBase64('desktop-joining')
      })
      const path = '/v1/spaces/space-target/state'
      const deviceId = 'desktop-owner'
      const options = { baseUrl, deviceId, syncSpaceId: 'space-target', signer: (s: string) => owner.keys.signBase64(deviceId, s) }
      const sign = () => syncRequestHeaders(options, { path, init: {} })
      const { sockets, stop } = observeStateConnections(initiator.listener.tlsPort, path)
      try {
        const first = await signedLanReply(peer, path, sign())
        const headers = sign()
        const second = await signedLanReply(peer, path, headers)
        expect(first.status).toBe(200)
        expect(second.status).toBe(200)
        expect(second.nonce).not.toBe(first.nonce)
        const replay = await signedLanReply(peer, path, headers)
        expect(replay.body).toContain('REPLAY_DETECTED')
        expect(replay.connection).toBe('close')
        expect(sockets).toHaveLength(3)
        expect(new Set(sockets).size).toBe(1)

        const close = sign()
        close.set('connection', 'close')
        expect(await signedLanReply(peer, path, close)).toMatchObject({ status: 200, connection: 'close' })
        expect((await signedLanReply(peer, path, sign())).status).toBe(200)
        expect(new Set(sockets).size).toBe(3)
        expect(sockets.at(-1)!.destroyed).toBe(false)
        await initiator.listener.close()
        expect(sockets.at(-1)!.destroyed).toBe(true)
      } finally {
        stop()
        peer.close()
      }
    }))

  it('签名绑定原始查询次序，错误签名不占用 nonce，重放与非分页快照均被拒绝', () =>
    withDevices(async pair => {
      await pairTwoDevices(pair)
      const { initiator, owner } = pair
      const baseUrl = `https://127.0.0.1:${initiator.listener.tlsPort}`
      const tls = await SyncLanPeerTlsClient.connect(baseUrl, {
        expectedPublicKeySpkiBase64: initiator.keys.publicKeySpkiBase64('desktop-joining')
      })
      const deviceId = 'desktop-owner'
      const options = { baseUrl, deviceId, syncSpaceId: 'space-target', signer: (s: string) => owner.keys.signBase64(deviceId, s) }
      try {
        const path = '/v1/spaces/space-target/state?x=a%3Ab&y=2'
        const headers = syncRequestHeaders(options, { path, init: {} })
        const invalid = await tls.fetch('/v1/spaces/space-target/state?y=2&x=a%3Ab', { headers })
        expect(await invalid.text()).toContain('INVALID_SIGNATURE')
        const valid = await tls.fetch(path, { headers })
        expect(valid.status).toBe(200)
        expect(valid.headers.get('x-sync-signature')).toBeTruthy()
        await valid.text()
        expect(await (await tls.fetch(path, { headers })).text()).toContain('REPLAY_DETECTED')
        const legacy = '/v1/spaces/space-target/snapshots/latest/stream'
        const rejected = await tls.fetch(legacy, { headers: syncRequestHeaders(options, { path: legacy, init: {} }) })
        expect(rejected.status).toBe(409)
        expect(await rejected.json()).toMatchObject({ error: 'SNAPSHOT_INCOMPATIBLE' })
      } finally {
        tls.close()
      }
    }))

  it('同一空间的设备各自上报单调前缀，未应用的接收进度不会进入 applied', () =>
    withDevices(pair => withRelay(pair, async ({ sender, reader }) => {
      await sender.acknowledgeReceived({ LIBRARY: { author: 8 } })
      await sender.acknowledgeReceived({ LIBRARY: { author: 5 } })
      await sender.reportAppliedCoverage({ LIBRARY: { author: 3 } })
      await reader.reportRetainedCoverage({ LIBRARY: { author: 2 } })
      await expect(sender.acknowledgeReceived({ LIBRARY: { author: -1 } })).rejects.toThrow('INVALID_COVERAGE')
      const reports = pair.initiator.database.connection.prepare(`SELECT peer_device_id, received_json, applied_json, retained_json
        FROM sync_peer_coverage_report WHERE sync_space_id=? ORDER BY peer_device_id`).all('space-target')
      expect(reports).toEqual([
        { peer_device_id: 'desktop-owner', received_json: '{"LIBRARY":{"author":8}}',
          applied_json: '{"LIBRARY":{"author":3}}', retained_json: '{}' },
        { peer_device_id: 'desktop-reader', received_json: '{}',
          applied_json: '{}', retained_json: '{"LIBRARY":{"author":2}}' }
      ])
    })))

  it('另一空间的预约过期不删除正式引用、持久保管的附件或其他有效预约', () =>
    withDevices(pair => withRelay(pair, async ({ sender }) => {
      const store = pair.initiator.localBlobStore!
      const state = new DesktopSyncBlobStateService(pair.initiator.database.connection)
      const referenced = articleUpload('空间 A 的正式附件')
      const held = articleUpload('最后一份持久副本')
      const staged = articleUpload('仅暂存，尚未进入业务')
      const active = articleUpload('仍在上传')
      state.registerManifest({ ...referenced.manifest, durability: 'CACHE' })
      state.addReference('space-local', 'ARTICLE_STATE', 'article', 'article-a', 0, 'full_content', referenced.hash)
      state.registerManifest(held.manifest)
      state.registerManifest(active.manifest)
      state.addReference('space-local', 'ARTICLE_STATE', 'article', 'article-b', 0, 'full_content', active.hash)
      const expired = [referenced, held, staged]
      for (const value of expired) {
        store.putVerified(value.hash, value.bytes)
        await sender.reserveBlobUpload(value.reservation)
      }
      await sender.reserveBlobUpload(active.reservation)
      for (const value of expired) {
        const path = join(store.getRoot(), value.hash + '.stage')
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), createdAt: 1 }))
      }
      // 下一次预约执行真实的全目录配额扫描。
      await sender.reserveBlobUpload(articleUpload('触发清理').reservation)
      expect(store.readVerified(referenced.hash)).toEqual(new Uint8Array(referenced.bytes))
      expect(store.readVerified(held.hash)).toEqual(new Uint8Array(held.bytes))
      expect(store.readVerified(staged.hash)).toBeNull()
      expect(await sender.getBlobStatus(active.hash)).toBeNull()
      for (const value of expired) {
        expect(existsSync(join(store.getRoot(), value.hash + '.stage'))).toBe(false)
        expect(existsSync(join(store.getRoot(), value.hash + '.reservation'))).toBe(false)
      }
    })))

  it('正式引用丢失旧分块元数据时按授权清单报告 4/10，拒绝更改总长后仍可继续写入', () =>
    withDevices(pair => withRelay(pair, async ({ sender }) => {
      const { hash, manifest, bytes } = articleUpload('0123456789')
      const state = new DesktopSyncBlobStateService(pair.initiator.database.connection)
      state.registerManifest(manifest)
      state.addReference('space-target', 'ARTICLE_STATE', 'article', 'article-a', 0, 'full_content', hash)
      const offset = 4
      const chunk = { hash, totalBytes: bytes.length, offset: 0, bytes: bytes.subarray(0, offset), isFinal: false }
      await sender.pushBlob(chunk)
      const root = pair.initiator.localBlobStore!.getRoot()
      const meta = join(root, hash + '.meta')
      rmSync(meta)
      expect(await sender.getBlobStatus(hash)).toMatchObject({ totalBytes: bytes.length, receivedBytes: offset, complete: false })
      const last = { ...chunk, offset, bytes: bytes.subarray(offset), isFinal: true }
      await expect(sender.pushBlob({ ...last, totalBytes: bytes.length + 1 })).rejects.toThrow('BLOB_STAGE_CONFLICT')
      expect(readFileSync(join(root, hash + '.part'))).toEqual(chunk.bytes)
      writeFileSync(meta, JSON.stringify({ hash, totalBytes: offset }))
      await expect(sender.getBlobStatus(hash)).rejects.toThrow('BLOB_STAGE_CORRUPTED')
      rmSync(meta)
      expect(await sender.pushBlob(last)).toMatchObject({ hash, totalBytes: bytes.length, durable: true })
    })))

  it('无 Blob 时返回 JSON null；已预约分块区分历史缺少元数据与损坏，恢复后校验整件并持久确认', () =>
    withDevices(pair => withRelay(pair, async ({ sender, reader }) => {
      const { bytes, hash, manifest, reservation } = articleUpload('LAN 分块恢复')
      await sender.reserveBlobUpload(reservation)
      expect(await sender.getBlobStatus(hash)).toBeNull()
      await expect(reader.getBlobStatus(hash)).rejects.toThrow('AUTH_FORBIDDEN')
      const offset = 4
      const chunk = { hash, totalBytes: bytes.length, offset: 0, bytes: bytes.subarray(0, offset), isFinal: false }
      expect(await sender.pushBlob(chunk)).toBeNull()
      const root = pair.initiator.localBlobStore!.getRoot()
      const meta = join(root, hash + '.meta')
      const prefix = { totalBytes: bytes.length, receivedBytes: offset, complete: false }
      expect(await sender.getBlobStatus(hash)).toMatchObject(prefix)
      const last = { ...chunk, offset, bytes: bytes.subarray(offset), isFinal: true }
      for (const invalid of ['{', '{}', '{"totalBytes":"14"}', '{"totalBytes":2}', '{"totalBytes":12345}']) {
        writeFileSync(meta, invalid)
        await expect(sender.getBlobStatus(hash)).rejects.toThrow('409: {"error":"BLOB_STAGE_CORRUPTED"')
        await expect(sender.pushBlob(last)).rejects.toThrow('BLOB_STAGE_CORRUPTED')
        expect(readFileSync(join(root, hash + '.part'))).toEqual(chunk.bytes)
      }
      rmSync(meta)
      expect(await sender.getBlobStatus(hash)).toMatchObject(prefix)
      expect(await sender.pushBlob(last)).toMatchObject({ hash, totalBytes: bytes.length, durable: true })
      expect(await sender.getBlobStatus(hash)).toMatchObject({ complete: true, receivedPrefixSha256: hash })
      await expect(reader.fetchBlob(hash)).rejects.toThrow('AUTH_FORBIDDEN')
      const state = new DesktopSyncBlobStateService(pair.initiator.database.connection)
      state.registerManifest(manifest)
      state.addReference('space-target', 'ARTICLE_STATE', 'article', 'article-a', 0, 'full_content', hash)
      const range = await reader.fetchBlob(hash, { offset })
      expect(Buffer.from(range.bytes)).toEqual(last.bytes)
      new SyncLocalLanePolicy(pair.initiator.database.connection).set('space-target', 'ARTICLE_STATE', 'PAUSED')
      await expect(reader.fetchBlob(hash, { offset })).rejects.toThrow('AUTH_FORBIDDEN')
    })))
})
