import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { AccountRepository } from '../accounts/account-repository'
import { applyMigrations } from '../database/migrations'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { MemorySecretStore } from '../security/secret-store'
import { DesktopSyncBusinessApplier } from './desktop-sync-business-applier'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { DesktopSyncBlobTransferCoordinator } from './sync-blob-transfer-coordinator'
import { DesktopMdnsDiscoveryProvider } from './sync-discovery'
import { SyncLanPeerTlsClient } from './sync-lan-tls'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { makeAuth } from './server/server-auth-fixture'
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
import { DesktopSyncRuntimeCoordinator } from './sync-runtime-coordinator'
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

/** 同一空间下两个云端点，避免借助定时等待推断并发。 */
function fixture() {
  vi.useFakeTimers()
  const database = new DatabaseSync(':memory:')
  applyMigrations(database)
  const runtime = new SyncRuntimeRepository(database)
  const state = new SyncStateRepository(database)
  const identity = new SyncIdentityRepository(database)
  const secrets = new MemorySecretStore()
  const keys = new DesktopSyncDeviceSigningKeyStore(secrets)
  const signer = new DesktopSyncOperationSigner(runtime, keys)
  const apply = new SyncApplyCoordinator(runtime, state)
  const coordinator = new DesktopSyncRuntimeCoordinator(runtime, identity, new DesktopSyncRollbackWitnessStore(secrets, 'jobs'))
  coordinator.prepareSpace(1, 'space', 1)
  runtime.upsertBinding({ ...runtime.findBinding(1)!, lifecycleState: 'ACTIVE' })
  const sessions = new SyncSessionCoordinator({
    runtime,
    state,
    builder: new DesktopOperationBuilder(runtime),
    signer,
    apply
  })
  const genesis = new DesktopGenesisSnapshotService(database, runtime, coordinator, new ArticleFilterRepository('unused'))
  const accounts = new AccountRepository(database, secrets)
  const service = new DesktopSyncService(runtime, state, identity, sessions, keys, secrets, () => accounts.currentId(), genesis,
    undefined, undefined, { signer, apply })
  accounts.onCurrentChanged(() => service.getPairingCoordinator().invalidate())
  for (const endpointId of ['a', 'b']) {
    service.configureEndpoint({ endpointId, displayName: endpointId, kind: 'SERVER', syncSpaceId: 'space',
      url: 'http://localhost/' + endpointId })
  }
  return { database, service, sessions, state, runtime, signer, apply, keys, accounts }
}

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
  const business = new DesktopSyncBusinessApplier(database, state, undefined, store)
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
  blobs.addReference('space', 'ARTICLE_STATE', 'article', 'article-1', 0, 'thumbnail', hash)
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
  await scan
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
