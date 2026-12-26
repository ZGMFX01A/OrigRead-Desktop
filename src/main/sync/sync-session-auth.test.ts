import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyMigrations } from '../database/migrations'
import { MemorySecretStore } from '../security/secret-store'
import { makeAuth } from './server/server-auth-fixture'
import { SyncServerHttp } from './server/sync-server-http'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { SyncHttpEndpointSession } from './sync-http-session'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SessionAuth } from './sync-session-auth'
import { SyncStateRepository } from './sync-state-repository'

/** 所有对象由同一空间的 OWNER 真签，使用独立的本地库和服务端库。 */
const owner = { syncSpaceId: 'space', authEpoch: 0, authorDeviceId: 'owner', ownerDeviceId: 'owner' }
/** 服务器 v1 AUTH 路由的单次请求预算，不限制响应历史。 */
const bodyLimit = 16 * 1024 * 1024

/** 通过正式 HTTP 会话传输账本，只有异常响应和并发时序由测试注入。 */
async function fixture() {
  const db = new DatabaseSync(':memory:')
  applyMigrations(db)
  const runtime = new SyncRuntimeRepository(db)
  const state = new SyncStateRepository(db)
  const keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const signer = new DesktopSyncOperationSigner(runtime, keys)
  const ledger = new DesktopAuthLedgerService(runtime, state)
  const root = makeAuth(keys, { ...owner, objectType: 'SPACE_ROOT', payload: {} })
  const grant = makeAuth(keys, { ...owner, objectType: 'MEMBER_GRANT', targetDeviceId: 'phone',
    payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('phone') } })
  const revoke = makeAuth(keys, { ...owner, objectType: 'MEMBER_REVOKE', targetDeviceId: 'phone',
    payload: {}, revokeCutoffByActorLane: {} })
  state.registerPeer({ syncSpaceId: 'space', deviceId: 'owner', publicKeySpkiBase64: keys.publicKeySpkiBase64('owner'),
    status: 'ACTIVE', authEpoch: 0, updatedAt: 0 })
  const server = new SyncServerHttp({ databasePath: ':memory:', port: 0 })
  const baseUrl = 'http://127.0.0.1:' + (await server.listen()).port
  const session = new SyncHttpEndpointSession({ baseUrl, syncSpaceId: 'space', deviceId: 'owner',
    signer: material => keys.signBase64('owner', material) })
  const sources = { runtime, state, ledger, signer }
  const peer = { space: 'space', remoteDeviceId: 'phone', paged: false, now: 1 }
  const auth = new SessionAuth(sources, session, peer)
  const send = session.pushAuthObjects.bind(session)
  const push = vi.spyOn(session, 'pushAuthObjects')
  return { db, server, session, send, push, keys, root, grant, revoke, sources, peer, auth }
}

let f: Awaited<ReturnType<typeof fixture>>
beforeEach(async () => { f = await fixture() })
afterEach(async () => {
  await f.session.close()
  await f.server.close()
  f.db.close()
})

it('pulls into an empty client and refreshes peers on equivalent histories without a POST', async () => {
  const { root, server, sources, auth, push } = f
  server.store.initializeSpace(root)
  await auth.exchange()
  expect(sources.runtime.listAuthObjects('space')).toEqual([root])
  const peer = sources.state.findPeer('space', 'owner')!
  sources.state.registerPeer({ ...peer, status: 'REVOKED' })
  // 旧 LAN 对端可省略空值与序号零；签名语义相同。
  const page = server.store.authLedger('space')
  const compact = { ...root, authSequence: undefined, targetDeviceId: undefined, revokeCutoffByActorLane: undefined }
  vi.spyOn(f.session, 'getAuthLedger').mockResolvedValueOnce({ ...page, objects: [compact] })
  await auth.exchange()
  expect(sources.state.findPeer('space', 'owner')?.status).toBe('ACTIVE')
  expect(push).not.toHaveBeenCalled()
})

it('rejects two empty ledgers and sends a complete atomic history to an empty peer', async () => {
  const { server, session, auth, keys, root, grant, revoke, sources, push } = f
  // 空服务器无法通过 HTTP 的成员预检，此处直接使用正式账本的空端读写契约。
  server.store.registerMember({ syncSpaceId: 'space', deviceId: 'owner', publicKeySpkiBase64: keys.publicKeySpkiBase64('owner'),
    status: 'ACTIVE', authEpoch: 0 })
  vi.spyOn(session, 'getAuthLedger').mockImplementation(async () => server.store.authLedger('space'))
  push.mockImplementation(async objects => server.store.appendAuthObjects('space', objects))
  await expect(auth.exchange()).rejects.toThrow('AUTH_FAILED')
  sources.ledger.append('space', [root, grant, revoke])
  await auth.exchange()
  expect(push).toHaveBeenCalledExactlyOnceWith([root, grant, revoke])
  expect(server.store.authLedger('space').objects).toEqual([root, grant, revoke])
})

it.each(['GET', 'POST'])('distinguishes an invalid, foreign or forked root in the %s prefix', async phase => {
  const { root, grant, sources, server, auth, session, push, keys } = f
  sources.ledger.append('space', [root, grant])
  server.store.initializeSpace(root)
  const get = vi.spyOn(session, 'getAuthLedger')
  const page = server.store.authLedger('space')
  const foreign = makeAuth(keys, { ...owner, syncSpaceId: 'other', objectType: 'SPACE_ROOT', payload: {} })
  const fork = makeAuth(keys, { ...owner, objectType: 'SPACE_ROOT', payload: { label: 'other' } })
  // 直接改空间会破坏对象 ID，应先报线协议校验失败，不能误报另一条合法空间历史。
  for (const [candidate, error] of [
    [{ ...root, syncSpaceId: 'other' }, 'AUTH authObjectId mismatch'],
    [foreign, 'AUTH_SPACE_MISMATCH'],
    [fork, 'AUTH_COLLISION']
  ] as const) {
    const response = { ...page, objects: [candidate, grant] }
    if (phase === 'GET') get.mockResolvedValueOnce(response)
    else push.mockResolvedValueOnce(response)
    await expect(auth.exchange()).rejects.toThrow(error)
  }
  if (phase === 'GET') expect(push).not.toHaveBeenCalled()
  expect(sources.runtime.listAuthObjects('space')).toEqual([root, grant])
})

it('refuses a signed fork, same-ID signature conflict, missing middle and duplicate before any upload', async () => {
  const { root, grant, revoke, sources, server, auth, session, push, keys } = f
  sources.ledger.append('space', [root, grant, revoke])
  server.store.initializeSpace(root)
  const get = vi.spyOn(session, 'getAuthLedger')
  const page = server.store.authLedger('space')
  // AUTH ID 不绑定目标设备；不同授权可拥有相同 ID，且各自都通过 OWNER 验签。
  const fork = makeAuth(keys, { ...owner, objectType: 'MEMBER_GRANT', targetDeviceId: 'tablet',
    payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('phone') } })
  expect(fork.authObjectId).toBe(grant.authObjectId)
  const alternate = { ...grant, authorSignature: root.authorSignature }
  for (const objects of [[root, fork, revoke], [root, alternate, revoke], [root, revoke], [root, grant, revoke, revoke]]) {
    get.mockResolvedValueOnce({ ...page, objects })
    await expect(auth.exchange()).rejects.toThrow(/AUTH_COLLISION|AUTH_SEQUENCE_GAP/)
  }
  expect(push).not.toHaveBeenCalled()
  expect(sources.runtime.listAuthObjects('space')).toEqual([root, grant, revoke])
})

it('rejects unordered or invalid remote additions without committing even the first grant', async () => {
  const { root, grant, revoke, sources, server, auth, session, push } = f
  sources.ledger.append('space', [root])
  const page = server.store.authLedger('space')
  const get = vi.spyOn(session, 'getAuthLedger')
  get.mockResolvedValueOnce({ ...page, objects: [root, revoke, grant] })
  await expect(auth.exchange()).rejects.toThrow('AUTH_SEQUENCE_GAP')
  get.mockResolvedValueOnce({ ...page, objects: [root, grant, { ...revoke, authorSignature: root.authorSignature }] })
  await expect(auth.exchange()).rejects.toThrow('untrusted author signature')
  expect(sources.runtime.listAuthObjects('space')).toEqual([root])
  expect(push).not.toHaveBeenCalled()
})

it('requires the receipt to confirm the full committed prefix even after a successful HTTP write', async () => {
  const { root, grant, revoke, sources, server, auth, push, send } = f
  server.store.initializeSpace(root)
  sources.ledger.append('space', [root, grant, revoke])
  const old = server.store.authLedger('space')
  push.mockImplementationOnce(async objects => {
    await send(objects)
    return old
  })
  await expect(auth.exchange()).rejects.toThrow('incomplete AUTH commit receipt')
  expect(push).toHaveBeenCalledExactlyOnceWith([grant, revoke])
  // 对端已落库，丢失或陈旧的回包不应诱发下一轮重复提交。
  await auth.exchange()
  expect(push).toHaveBeenCalledTimes(1)
})

it('rejects a forked receipt or an invalid concurrent tail', async () => {
  const { root, grant, revoke, sources, server, auth, push } = f
  server.store.initializeSpace(root)
  sources.ledger.append('space', [root, grant])
  const page = server.store.authLedger('space')
  push.mockResolvedValueOnce({ ...page, objects: [{ ...root, authorSignature: grant.authorSignature }, grant] })
  await expect(auth.exchange()).rejects.toThrow('AUTH_COLLISION')
  push.mockResolvedValueOnce({ ...page, objects: [root, grant, { ...revoke, authorSignature: root.authorSignature }] })
  await expect(auth.exchange()).rejects.toThrow('untrusted author signature')
  expect(sources.runtime.listAuthObjects('space')).toEqual([root, grant])
})

it.each(['GET', 'POST'])('persists a concurrent LAN revocation during %s and interrupts the session', async phase => {
  const { root, grant, revoke, sources, server, session, send, push, keys, peer } = f
  server.store.initializeSpace(root)
  sources.ledger.append('space', [root, grant])
  sources.state.upsertTrustedDevice({ id: 'phone', syncSpaceId: 'space', deviceId: 'phone',
    staticPublicKey: keys.publicKeySpkiBase64('phone'), fingerprint: 'phone', displayName: 'Phone',
    platform: 'Android', trustState: 'TRUSTED', pairedAt: 1, lastSeenAt: 1, authEpoch: 0 })
  const lan = new SessionAuth(sources, session, { ...peer, paged: true })
  if (phase === 'GET') {
    const read = session.getAuthLedger.bind(session)
    vi.spyOn(session, 'getAuthLedger').mockImplementationOnce(async () => {
      const result = await read()
      sources.ledger.append('space', [revoke])
      return result
    })
  } else {
    push.mockImplementationOnce(async objects => {
      await send(objects)
      return server.store.appendAuthObjects('space', [revoke])
    })
  }
  await expect(lan.exchange()).rejects.toThrow('AUTH_REVOKED')
  expect(sources.runtime.listAuthObjects('space')).toEqual([root, grant, revoke])
  expect(push).toHaveBeenCalledTimes(phase === 'GET' ? 0 : 1)
})

/** 两个可分别接纳的证明合计超过请求预算，覆盖已同步和待同步两种边界。 */
function largeCheckpoints(keys: DesktopSyncDeviceSigningKeyStore) {
  const padding = 'x'.repeat(bodyLimit / 2)
  return [1, 2].map(authSequence => makeAuth(keys, { ...owner, authSequence,
    objectType: 'AUTH_STABILITY_CHECKPOINT', payload: { acceptedPrefixByActorLane: {}, padding } }))
}

it('sends only the missing suffix when the common signed history exceeds 16 MiB', async () => {
  const { root, keys, server, sources, auth, push } = f
  server.store.initializeSpace(root)
  const checkpoints = largeCheckpoints(keys)
  server.store.appendAuthObjects('space', checkpoints)
  const tail = makeAuth(keys, { ...owner, authSequence: checkpoints.length + 1, objectType: 'MEMBER_GRANT',
    targetDeviceId: 'phone', payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('phone') } })
  sources.ledger.append('space', [root, ...checkpoints, tail])
  await auth.exchange()
  expect(push).toHaveBeenCalledExactlyOnceWith([tail])
  expect(server.store.authLedger('space').objects.at(-1)).toEqual(tail)
})

it('reports HTTP 413 without splitting an oversized pending suffix or committing a partial batch', async () => {
  const { root, keys, server, sources, auth, push } = f
  server.store.initializeSpace(root)
  const checkpoints = largeCheckpoints(keys)
  sources.ledger.append('space', [root, ...checkpoints])
  await expect(auth.exchange()).rejects.toThrow('413')
  expect(push).toHaveBeenCalledExactlyOnceWith(checkpoints)
  expect(server.store.authLedger('space').objects).toEqual([root])
})
