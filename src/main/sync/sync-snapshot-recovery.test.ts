import { AccountRepository } from '../accounts/account-repository'
import type { SyncPolicyByLane } from '../../shared/sync-protocol'
import type { DatabaseSync } from 'node:sqlite'
import { SessionRecovery } from './sync-session-recovery'
import { negotiate, SessionScope } from './sync-session-scope'
import { SyncPagedSessionSnapshots } from './sync-paged-session-snapshots'
import { handlePagedSnapshotRoute } from './sync-paged-snapshot-routes'
import { SyncPagedSnapshotTransfer } from './sync-paged-snapshot-transfer'
import { SyncPagedSnapshotCapture } from './sync-paged-snapshot-capture'
import { SyncMemoryHub } from './sync-memory-session'
import { snapshotInstallRuntime } from './sync-snapshot-install-runtime'
import { mergeSnapshotInWorker } from './sync-snapshot-merge-executor'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { writePagedInstallJournal } from './sync-paged-install-journal'
import { pendingDeliveries } from './sync-paged-merge-delivery'
import { emptySyncCoverageVector } from '../../shared/sync-protocol'
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { DesktopDatabase } from '../database/database'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { MemorySecretStore } from '../security/secret-store'
import { PAGED_SNAPSHOT_FORMAT, type SyncPagedSnapshotManifest, type SyncSnapshotPageStatus } from '../../shared/sync-paged-snapshot'
import { DesktopGenesisSnapshotService, type DesktopGenesisCutoverResult } from './genesis-snapshot-service'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { encodeGenesisFrontiers } from './sync-genesis-codec'
import { SyncIdentityRepository } from './sync-identity-repository'
import { SyncLocalLanePolicy } from './sync-local-lane-policy'
import { isolateInterruptedInstalls, resumePagedInstall } from './sync-paged-install-recovery'
import { claimMergeInputs, pausedMerge } from './sync-paged-merge-inputs'
import { recoveryBundle } from './sync-paged-recovery-merge'
import { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { pagedSnapshotRoot, pagedSnapshotSigningMaterial } from './sync-paged-snapshot-wire'
import { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'
import { DesktopSyncRuntimeCoordinator } from './sync-runtime-coordinator'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { openSnapshotControlDatabase } from './sync-snapshot-control-database'
import { readSnapshotInstallReady } from './sync-snapshot-install-journal'
import { SyncSnapshotJobs } from './sync-snapshot-jobs'
import { SyncSnapshotPageWriter } from './sync-snapshot-page-writer'
import { SyncStateRepository } from './sync-state-repository'

/** 在项目所在卷生成独立入口，真实 Worker 使用当前源码及项目的原生依赖，不读取旧 out。 */
const directory = mkdtempSync(join(process.cwd(), '.snapshot-recovery-'))
/** 与正式构建一样，安装器以独立 ESM Worker 启动。 */
const worker = join(directory, 'sync-snapshot-install-worker.mjs')
beforeAll(async () => {
  await build({ entryPoints: ['src/main/sync/sync-snapshot-install-worker.ts', 'src/main/sync/sync-snapshot-merge-worker.ts'],
    bundle: true, format: 'esm', platform: 'node', packages: 'external', outdir: directory, outExtension: { '.js': '.mjs' } })
})
afterAll(() => rmSync(directory, { recursive: true }))

/** 真实迁移、账户、授权账本和签名密钥，业务库与控制库各自落盘。 */
function fixture(seed?: { database: DatabaseSync; keys: DesktopSyncDeviceSigningKeyStore; cut: DesktopGenesisCutoverResult }) {
  const userData = mkdtempSync(join(directory, 'profile-'))
  const path = join(userData, 'reader.db')
  // 独立的第二个接收库沿用同一授权根，其后提交与控制围栏完全独立。
  seed?.database.prepare('VACUUM INTO ?').run(path)
  const db = new DesktopDatabase(path)
  const database = db.connection
  database.exec('DELETE FROM articles; DELETE FROM feeds')
  const runtime = new SyncRuntimeRepository(database)
  const state = new SyncStateRepository(database)
  const store = new SyncPagedSnapshotStore(database)
  const policy = new SyncLocalLanePolicy(database)
  const keys = seed?.keys ?? new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const coordinator = new DesktopSyncRuntimeCoordinator(runtime, new SyncIdentityRepository(database),
    new DesktopSyncRollbackWitnessStore(new MemorySecretStore(), 'recovery'))
  const blobRoot = join(userData, 'blobs')
  const signer = new DesktopSyncOperationSigner(runtime, keys)
  const genesis = new DesktopGenesisSnapshotService(database, runtime, coordinator,
    new ArticleFilterRepository(join(userData, 'filters.json'), database), undefined, undefined, keys,
    undefined, undefined, undefined, undefined, undefined, {
      store,
      prepareCapture(space) { while (signer.signPending(space) > 0) { /* 全部本机操作必须先签名。 */ } },
      mergeRecovery: (input, sign) => mergeSnapshotInWorker({ ...input, path, userData, blobRoot }, sign,
        pathToFileURL(join(directory, 'sync-snapshot-merge-worker.mjs'))),
      createCapture({ cut, snapshotBundleId }) {
        const writer = new SyncSnapshotPageWriter({ snapshotBundleId, storage: store })
        const capture = new SyncPagedSnapshotCapture({ database, runtime, state, cut, writer, store, snapshotBundleId })
        return { capture, finish: frontiers => writer.finish(frontiers) }
      }
    })
  const installer = snapshotInstallRuntime({ database, userData, blobRoot })
  const cut = seed?.cut ?? genesis.run(1, 'space')
  const completed = vi.fn()
  const open = () => new SyncSnapshotJobs({ path, userData, blobRoot: join(userData, 'blobs'), workerUrl: pathToFileURL(worker), completed })
  return { db, database, runtime, state, store, keys, policy, open, path, cut, completed, installer, genesis }
}

type Fixture = ReturnType<typeof fixture>

/** 使用原生写页器和账户真实 AUTH 生成两个可区分的固定根。 */
function signedView(f: Fixture, id: string, options: { observation?: string; library?: boolean } = {}): SyncPagedSnapshotManifest {
  const { runtime, keys, store, cut } = f
  const authorDeviceId = runtime.findDeviceIdentity()!.deviceId
  const now = Date.now()
  store.beginCapture({ snapshotBundleId: id, syncSpaceId: cut.syncSpaceId, now })
  const writer = new SyncSnapshotPageWriter({ snapshotBundleId: id, storage: store })
  for (const item of runtime.listAuthObjects(cut.syncSpaceId)) writer.append({ lane: 'AUTH', kind: 'AUTH_OBJECT', value: { ...item } })
  const observation = { genesisBaselineId: options.observation ?? cut.genesisBaselineId }
  writer.append({ lane: 'CORE_META', kind: 'GENESIS', value: observation })
  if (options.library) writer.append({ lane: 'LIBRARY', kind: 'GENESIS', value: observation })
  const coverage = { AUTH: {}, CORE_META: {}, ...(options.library ? { LIBRARY: {} } : {}) }
  const lanes = writer.finish(Object.fromEntries(Object.keys(coverage).map(lane => [lane, encodeGenesisFrontiers({ [lane]: {} })])))
  const input: SyncPagedSnapshotManifest = {
    formatVersion: PAGED_SNAPSHOT_FORMAT, snapshotBundleId: id, sourceSnapshotBundleId: cut.snapshotBundleId,
    syncSpaceId: cut.syncSpaceId, snapshotClass: 'WORKING', genesisBaselineId: cut.genesisBaselineId,
    crossDbCutId: cut.crossDbCutId, policyHash: 'policy', capturedAt: now, lanes, coverage,
    requiredCoreShardIds: ['AUTH', 'CORE_META'], authStabilityCheckpoint: null, coverageCommitment: null,
    authorDeviceId, rootHash: '', authorSignature: ''
  }
  const rooted = { ...input, rootHash: pagedSnapshotRoot(input) }
  const manifest = { ...rooted, authorSignature: keys.signBase64(authorDeviceId, pagedSnapshotSigningMaterial(rooted)) }
  store.publish(manifest, now)
  return manifest
}

describe('持久安装恢复', () => {
  it('旧进程已受理但尚未建立业务断点，恢复旧 owner 并只发布新代次', async () => {
    const f = fixture()
    const manifest = signedView(f, 'accepted')
    const first = f.open()
    await first.close()
    const control = openSnapshotControlDatabase(f.path)
    const scope = manifest.lanes.map(lane => lane.replicationLaneId).sort().join(',')
    try {
      // 使用旧版持久行格式，真实进程中断时 RUNNING 与未建立的围栏并存。
      control.prepare("INSERT INTO snapshot_space_owner VALUES('space',?,'INSTALL',1,'RUNNING')")
        .run(`install:${manifest.rootHash}:${scope}`)
      control.prepare("INSERT INTO snapshot_job VALUES('space','local:1',?,?,?,2,1,'RUNNING','ACCEPTED',NULL,NULL)")
        .run(manifest.snapshotBundleId, manifest.rootHash, scope)
    } finally { control.close() }
    const jobs = f.open()
    try {
      expect(jobs.restartedSpaces()).toEqual(['space'])
      await resumePagedInstall({ ...f, jobs }, { space: 'space', now: Date.now() })
      expect(jobs.status({ space: 'space', peer: 'local:1', manifest })).toMatchObject({ state: 'COMPLETED', generation: 2 })
      expect(jobs.restartedSpaces()).toEqual([])
      expect(jobs.isInstalling()).toBe(false)
    } finally { await jobs.close(); f.db.close() }
  })

  it('传输作业只能由原受信设备续领，stage 冲突或撤销不重写断点', async () => {
    const f = fixture()
    const manifest = signedView(f, 'received')
    const peer = manifest.authorDeviceId
    const input = { space: 'space', peer, account: 1, manifest, now: Date.now() }
    const jobs = f.open()
    try {
      const stage = { syncSpaceId: input.space, snapshotBundleId: manifest.snapshotBundleId, transportPeerDeviceId: peer,
        sourceSnapshotBundleId: manifest.sourceSnapshotBundleId, state: 'COMMITTING', manifestJson: JSON.stringify(manifest),
        createdAt: input.now, updatedAt: input.now }
      f.runtime.upsertSnapshotStreamStage(stage)
      interrupt(f, 'STARTED')
      await expect(jobs.install(input)).rejects.toThrow('stop-install')
      f.database.exec('DROP TRIGGER interrupt_install')
      const session = { account: 1, peer: 'other', lanes: new Set(['AUTH', 'CORE_META']) }
      const sources = { ...f, jobs }
      const round = { space: input.space, now: Date.now() }
      await expect(resumePagedInstall(sources, { ...round, session })).rejects.toThrow('SNAPSHOT_JOB_CONFLICT')
      f.runtime.upsertSnapshotStreamStage({ ...stage, transportPeerDeviceId: 'other' })
      await expect(resumePagedInstall(sources, round)).rejects.toThrow('SNAPSHOT_JOB_CONFLICT')
      f.runtime.upsertSnapshotStreamStage(stage)
      f.state.upsertTrustedDevice({ id: 'trusted', syncSpaceId: input.space, deviceId: peer,
        staticPublicKey: f.keys.publicKeySpkiBase64(peer), fingerprint: 'fingerprint', displayName: 'peer',
        platform: 'desktop', trustState: 'REVOKED', pairedAt: input.now, lastSeenAt: input.now, authEpoch: 0 })
      await expect(resumePagedInstall(sources, round)).rejects.toThrow('AUTH_REVOKED')
      expect(jobs.status(input).generation).toBe(1)
      expect(jobs.isInstalling()).toBe(true)
      f.state.updateTrustedDeviceState(input.space, peer, 'TRUSTED', 0, input.now)
      await resumePagedInstall(sources, round)
      expect(jobs.status(input)).toMatchObject({ state: 'COMPLETED', generation: 2 })
      expect(f.completed).toHaveBeenCalledWith(expect.objectContaining({ peer, account: 1 }))
    } finally { await jobs.close(); f.db.close() }
  })

  it.each(['STARTED', 'BATCH', 'BASELINE_READY', 'READY'])('真实 Worker 在 %s 中断后原代退出，重领完成才解除围栏', async phase => {
    const f = fixture()
    const manifest = signedView(f, 'preview')
    const input = { space: 'space', peer: 'local:1', account: 1, manifest, now: Date.now() }
    let jobs = f.open()
    try {
      interrupt(f, phase)
      await expect(jobs.install(input)).rejects.toThrow('stop-install')
      expect(jobs.isInstalling('space')).toBe(true)
      expect(() => f.database.prepare('SELECT * FROM llm_messages').all()).toThrow('SYNC_INSTALLING_RETRYABLE')
      expect(jobs.status(input)).toMatchObject({ state: 'FAILED', generation: 1 })
      expect(() => jobs.submit({ ...input, peer: 'other' })).toThrow('SNAPSHOT_JOB_CONFLICT')
      expect(() => jobs.submit({ ...input, account: 2 })).toThrow('SNAPSHOT_JOB_CONFLICT')
      expect(() => jobs.submit({ ...input, manifest: { ...manifest, rootHash: 'changed' } })).toThrow('SNAPSHOT_JOB_CONFLICT')
      f.database.exec('DROP TRIGGER IF EXISTS interrupt_install')
      await jobs.close()
      jobs = f.open()
      const session = { peer: 'phone', account: 1, lanes: new Set(['AUTH', 'CORE_META']) }
      const round = { space: input.space, now: Date.now(), session }
      await expect(resumePagedInstall({ ...f, jobs }, { ...round, session: { ...session, lanes: new Set(['AUTH']) } }))
        .rejects.toThrow('LANE_POLICY_BLOCKED')
      await resumePagedInstall({ ...f, jobs }, round)
      expect(jobs.status(input)).toMatchObject({ state: 'COMPLETED', generation: 2 })
      expect(jobs.spaceOwner.pending(input.space)).toBeNull()
      expect(jobs.isInstalling()).toBe(false)
      expect(f.database.prepare('SELECT * FROM llm_messages').all()).toEqual([])
      expect(readSnapshotInstallReady(f.database, input.space)?.rootHash).toBe(manifest.rootHash)
      expect(f.runtime.findBinding(input.account)?.lifecycleState).toBe('STAGING')
      await resumePagedInstall({ ...f, jobs }, round)
      expect(jobs.status(input).generation).toBe(2)
    } finally { await jobs.close(); f.db.close() }
  })
})

/** 用 SQLite 的事务错误中断真实批次；READY 在 Worker 退出后、控制库提交前注入回执失败。 */
function interrupt(f: Fixture, phase: string): void {
  if (phase === 'READY') {
    f.completed.mockImplementationOnce(() => { throw new Error('stop-install') })
    return
  }
  if (phase === 'STARTED') {
    f.database.exec(`CREATE TRIGGER interrupt_install BEFORE INSERT ON sync_snapshot_batch_progress
      WHEN NEW.phase LIKE '%:blob-clear:%' BEGIN SELECT RAISE(ABORT,'stop-install'); END`)
    return
  }
  if (phase === 'BATCH') {
    f.database.exec(`CREATE TRIGGER interrupt_install BEFORE UPDATE ON sync_recovery_capsule
      WHEN NEW.reason='SNAPSHOT_BASELINE_READY' BEGIN SELECT RAISE(ABORT,'stop-install'); END`)
    return
  }
  f.database.exec(`CREATE TRIGGER interrupt_install BEFORE INSERT ON sync_recovery_capsule
    WHEN NEW.reason='SNAPSHOT_INSTALL_READY' BEGIN SELECT RAISE(ABORT,'stop-install'); END`)
}

describe('持久合并恢复', () => {
  it('重启只认原始双根，拒绝重写来源、账户、范围或依赖', async () => {
    const f = fixture()
    const pair = { local: signedView(f, 'local'), target: signedView(f, 'remote') }
    const session = { space: 'space', account: 1, peer: 'phone', lanes: new Set(['AUTH', 'CORE_META']) }
    const jobs = f.open()
    const identity = claimMergeInputs({ ...f, owners: jobs.spaceOwner }, session, pair)
    jobs.spaceOwner.claim({ space: session.space, identity, phase: 'MERGE' })
    await jobs.close()
    const restarted = f.open()
    try {
      const sources = { ...f, owners: restarted.spaceOwner }
      const newer = signedView(f, 'new-remote')
      expect(pausedMerge(sources, session)).toEqual(pair)
      expect(() => pausedMerge(sources, { ...session, account: 2 })).toThrow('SNAPSHOT_JOB_CONFLICT')
      expect(() => pausedMerge(sources, { ...session, peer: 'tablet' })).toThrow('SNAPSHOT_JOB_CONFLICT')
      expect(() => pausedMerge(sources, { ...session, lanes: new Set(['AUTH']) })).toThrow('SNAPSHOT_JOB_CONFLICT')
      expect(() => pausedMerge(sources, { ...session, lanes: new Set([...session.lanes, 'CONFIG']) })).toThrow('SNAPSHOT_JOB_CONFLICT')
      expect(() => claimMergeInputs(sources, session, { ...pair, target: newer })).toThrow('SNAPSHOT_JOB_CONFLICT')
      const key = recoveryBundle(pair.local.rootHash, pair.target.rootHash, [...session.lanes])
      expect(f.store.lifecycle.inputs(key).sort()).toEqual(['local', 'remote'])
      f.database.prepare('DELETE FROM sync_snapshot_job_input WHERE job_id=? AND bundle_id=?').run(key, 'remote')
      expect(() => claimMergeInputs(sources, session, pair)).toThrow('SNAPSHOT_JOB_CONFLICT')
      expect(f.store.lifecycle.inputs(key)).toEqual(['local'])
    } finally { await restarted.close(); f.db.close() }
  })
})

/** 模拟已认证连接的请求边界，清单预约、断点、页面写入和旧版提交均走正式路由。 */
async function receive(receiver: Fixture, bundle: string, request: {
  method: 'GET' | 'PUT' | 'POST'; route: string[]; body?: unknown
}) {
  const { runtime, state, installer, genesis } = receiver
  const segments = ['v1', 'spaces', 'space', 'snapshots', bundle, 'pages', ...request.route]
  const response = await handlePagedSnapshotRoute({ runtime, state, installer, genesis, localAccountId: () => 1, policy: () => ({}) }, {
    method: request.method, segments, url: new URL('http://localhost/' + segments.map(encodeURIComponent).join('/')),
    body: Buffer.from(JSON.stringify(request.body ?? {})), syncSpaceId: 'space', remoteDeviceId: 'desktop'
  })
  expect(response.status).toBe(200)
  return response.body
}

/** 页面、状态和旧式提交实际到达另一份 SQLite 数据库。端点的最新头始终为首次协商的零日志 Genesis。 */
function link(sender: Fixture, receiver: Fixture, target: SyncPagedSnapshotManifest) {
  const session = new SyncMemoryHub().session('space', 'desktop')
  session.getLatestPagedSnapshot = async () => target
  session.fetchSnapshotPage = async request => sender.genesis.exportPagedPage(request)
  session.pushPagedSnapshotManifest = async manifest => {
    await receive(receiver, manifest.snapshotBundleId, { method: 'PUT', route: ['manifest'], body: manifest })
    receiver.store.lifecycle.budget.requireRemaining(manifest.snapshotBundleId)
  }
  session.getSnapshotPageStatus = async bundle =>
    await receive(receiver, bundle, { method: 'GET', route: ['status'] }) as SyncSnapshotPageStatus
  session.pushSnapshotPage = async ({ snapshotBundleId, page }) => {
    await receive(receiver, snapshotBundleId, { method: 'PUT', route: [page.replicationLaneId, String(page.pageIndex)], body: page })
  }
  const commit = vi.fn(async (bundle: string) => {
    const manifest = sender.genesis.exportPagedManifest({ snapshotBundleId: bundle })
    const receipt = await receive(receiver, bundle, { method: 'POST', route: ['commit'] })
    expect(receipt).toMatchObject({ accepted: true, snapshotBundleId: bundle, lifecycleState: 'STAGING' })
    expect(receiver.installer.snapshotJobs!.isInstalling()).toBe(false)
    expect(readSnapshotInstallReady(receiver.database, 'space')?.rootHash).toBe(manifest.rootHash)
  })
  session.commitPagedSnapshot = commit
  return { session, commit }
}

/** 每次重连重建会话对象，不复用丢失的内存租约、队列或激活槽。 */
async function reconnect(sender: Fixture, connection: ReturnType<typeof link>, localPolicyByLane: SyncPolicyByLane = {
  LIBRARY: 'PAUSED', ARTICLE_STATE: 'PAUSED', CONFIG: 'PAUSED', AI_HISTORY: 'PAUSED'
}) {
  const { runtime, state, genesis, installer, store } = sender
  const { session } = connection
  const contract = await negotiate(session, { resolvePeerKey: () => null, localPolicyByLane },
    { space: 'space', deviceId: () => 'desktop', policy: {} })
  const scope = await SessionScope.read(session, contract)
  const transfer = new SyncPagedSnapshotTransfer(store)
  const snapshots = new SyncPagedSessionSnapshots({ runtime, genesis, installer, session, peer: 'phone', now: Date.now(),
    transfer, authorize: vi.fn(), fetchBlobs: vi.fn(), uploadBlobs: vi.fn() })
  const recovery = new SessionRecovery({ runtime, state, scope, installer, genesis, channel: { kind: 'paged', snapshots },
    auth: { isOwner: () => true, accept: vi.fn() }, push: vi.fn(), report: vi.fn() },
    { localAccountId: 1, space: 'space', now: Date.now() })
  return { snapshots, recovery, transfer }
}

/** 由真实 Worker 生成已验签预览，预览尚未提交业务时不得向后续因果上下文泄露远端 Genesis。 */
async function previewFor(sender: Fixture, jobs: SyncSnapshotJobs, library = false) {
  sender.genesis.snapshotOwners = jobs.spaceOwner
  sender.installer.snapshotJobs = jobs
  const local = signedView(sender, 'local', { library })
  const target = signedView(sender, 'remote', { observation: 'remote-genesis', library })
  const lanes = new Set(local.lanes.map(lane => lane.replicationLaneId))
  const session = { space: 'space', account: 1, peer: 'phone', lanes }
  const preview = await sender.genesis.mergePagedRecoveryAsync({ localBundleId: local.snapshotBundleId, target, session, now: Date.now() })
  expect(jobs.spaceOwner.pending('space')).toBeNull()
  expect(sender.runtime.observedGenesisBaselinesByLane('space').CORE_META).not.toContain('remote-genesis')
  expect(pendingDeliveries(sender, session)).toMatchObject([{ installed: false, published: false }])
  return { preview, target, session }
}

/* 页提交已确认后故意中断正文索引遍历，断点必须持续存在，恢复时双向都从正确原根读取。 */
async function assertBodyRecovery(next: Awaited<ReturnType<typeof reconnect>>, sender: Fixture,
  input: Awaited<ReturnType<typeof previewFor>>): Promise<void> {
  const scan = vi.spyOn(next.transfer, 'blobIndexes')
  scan.mockImplementationOnce(() => { throw new Error('body-index-interrupted') })
  await expect(next.snapshots.flushLazyBlobs()).rejects.toThrow('body-index-interrupted')
  expect(pendingDeliveries(sender, input.session)).toMatchObject([{ published: true }])
  scan.mockClear()
  await next.snapshots.flushLazyBlobs()
  expect(scan.mock.calls.map(([view]) => view.snapshotBundleId)).toEqual([input.preview.snapshotBundleId, input.target.snapshotBundleId])
}

describe('合并预览与交付分别恢复', () => {
  it.each([false, true])('先拒绝暂停域，再按原始子集交付，已收到上一轮发布回执：%s', async published => {
    const sender = fixture()
    const receiver = fixture(sender)
    const jobs = sender.open()
    const remoteJobs = receiver.open()
    receiver.installer.snapshotJobs = remoteJobs
    try {
      const { preview, target, session } = await previewFor(sender, jobs, true)
      const connection = link(sender, receiver, target)
      const original = await reconnect(sender, connection, { CONFIG: 'PAUSED', AI_HISTORY: 'PAUSED', ARTICLE_STATE: 'PAUSED' })
      try {
        await original.snapshots.install(1, preview)
        if (published) await original.snapshots.publishMerge(preview)
      } finally { original.snapshots.close() }
      // 旧域暂停时不能借新一轮同步丢掉义务，也不能提前查询新头来替代原根。
      const latest = vi.fn(async () => {
        expect(connection.commit).toHaveBeenCalledWith(preview.snapshotBundleId)
        return null
      })
      connection.session.getLatestPagedSnapshot = latest
      const paused = await reconnect(sender, connection)
      try {
        await expect(paused.recovery.initial()).rejects.toThrow('LANE_POLICY_BLOCKED')
        expect(latest).not.toHaveBeenCalled()
        expect(pendingDeliveries(sender, session)).toMatchObject([{ installed: true, published }])
      } finally { paused.snapshots.close() }
      const expanded = await reconnect(sender, connection, { AI_HISTORY: 'PAUSED', ARTICLE_STATE: 'PAUSED' })
      try {
        await expanded.recovery.initial()
        expect(latest).toHaveBeenCalled()
        expect(connection.commit).toHaveBeenCalledTimes(1)
        expect(readSnapshotInstallReady(receiver.database, session.space)).toMatchObject({
          rootHash: preview.rootHash, installedLanes: [...session.lanes].sort()
        })
        await expanded.snapshots.flushLazyBlobs()
        expect(pendingDeliveries(sender, session)).toEqual([])
      } finally { expanded.snapshots.close() }
    } finally {
      await Promise.all([jobs.close(), remoteJobs.close()])
      sender.db.close()
      receiver.db.close()
    }
  })

  it.each(['before-install', 'before-push', 'before-body'])('中断于 %s，原始同头重连后双端均已观察零日志 Genesis', async point => {
    const sender = fixture()
    const receiver = fixture(sender)
    let jobs = sender.open()
    const remoteJobs = receiver.open()
    receiver.installer.snapshotJobs = remoteJobs
    try {
      const { preview, target, session } = await previewFor(sender, jobs)
      const connection = link(sender, receiver, target)
      const original = await reconnect(sender, connection)
      try {
        if (point !== 'before-install') await original.snapshots.install(1, preview)
        if (point === 'before-body') await original.snapshots.publishMerge(preview)
      } finally { original.snapshots.close() }
      await jobs.close()
      jobs = sender.open()
      sender.genesis.snapshotOwners = jobs.spaceOwner
      sender.installer.snapshotJobs = jobs
      const next = await reconnect(sender, connection)
      try {
        await next.recovery.initial()
        expect(pendingDeliveries(sender, session)).toMatchObject([{ installed: true, published: true }])
        if (point === 'before-body') await assertBodyRecovery(next, sender, { preview, target, session })
        else await next.snapshots.flushLazyBlobs()
        expect(pendingDeliveries(sender, session)).toEqual([])
        expect(connection.commit).toHaveBeenCalledTimes(1)
        expect(connection.commit).toHaveBeenCalledWith(preview.snapshotBundleId)
        for (const site of [sender, receiver]) {
          expect(site.runtime.observedGenesisBaselinesByLane('space').CORE_META)
            .toEqual(expect.arrayContaining([sender.cut.genesisBaselineId, 'remote-genesis']))
        }
      } finally { next.snapshots.close() }
    } finally {
      await Promise.all([jobs.close(), remoteJobs.close()])
      sender.db.close()
      receiver.db.close()
    }
  })
})

describe('旧版无控制行断点', () => {
  it('删除账户遗留的断点单独报告，其他账户仍先建立围栏再恢复', async () => {
    const f = fixture()
    const jobs = f.open()
    try {
      const accounts = new AccountRepository(f.database, new MemorySecretStore())
      const old = accounts.add({ type: 'local', name: '历史账户' })
      const gone = 'old-space'
      const now = Date.now()
      f.runtime.upsertBinding({ localAccountId: old.id, syncSpaceId: gone, lifecycleState: 'REBASE_PREPARE',
        genesisSessionId: null, createdAt: now, updatedAt: now })
      const manifest = signedView(f, 'current')
      const previous = emptySyncCoverageVector()
      writePagedInstallJournal(f.database, { manifest: { ...manifest, syncSpaceId: gone, snapshotBundleId: 'old' },
        baselineReady: false, previous, now })
      accounts.delete(old.id)
      writePagedInstallJournal(f.database, { manifest, baselineReady: false, previous, now })
      const isolated = isolateInterruptedInstalls(f.runtime, jobs)
      expect(isolated).toEqual({ spaces: new Set(['space']), unbound: new Set([gone]) })
      expect(jobs.isInstalling(gone)).toBe(false)
      expect(jobs.isInstalling('space')).toBe(true)
      expect(() => f.database.prepare('SELECT * FROM llm_messages').all()).toThrow('SYNC_INSTALLING_RETRYABLE')
      await resumePagedInstall({ ...f, jobs }, { space: 'space', now })
      expect(jobs.isInstalling()).toBe(false)
      expect(isolateInterruptedInstalls(f.runtime, jobs)).toEqual({ spaces: new Set(), unbound: new Set([gone]) })
      expect(f.runtime.findBinding(1)?.syncSpaceId).toBe('space')
    } finally { await jobs.close(); f.db.close() }
  })

  it.each([false, true])('启动先隔离后恢复，baseline 已就绪：%s', async baselineReady => {
    const f = fixture()
    const manifest = signedView(f, 'legacy')
    const jobs = f.open()
    try {
      writePagedInstallJournal(f.database, { manifest, baselineReady, previous: emptySyncCoverageVector(), now: Date.now() })
      expect(isolateInterruptedInstalls(f.runtime, jobs)).toEqual({ spaces: new Set(['space']), unbound: new Set() })
      expect(() => f.database.prepare('SELECT * FROM llm_messages').all()).toThrow('SYNC_INSTALLING_RETRYABLE')
      await resumePagedInstall({ ...f, jobs }, { space: 'space', now: Date.now() })
      expect(jobs.status({ space: 'space', peer: 'local:1', manifest }).state).toBe('COMPLETED')
      expect(jobs.isInstalling()).toBe(false)
    } finally { await jobs.close(); f.db.close() }
  })

  it('无 stage、无控制行且无法证明本机来源时保留隔离，不能冒充本机续领', async () => {
    const f = fixture()
    const manifest = signedView(f, 'orphan')
    const jobs = f.open()
    try {
      writePagedInstallJournal(f.database, { manifest, baselineReady: false, previous: emptySyncCoverageVector(), now: Date.now() })
      f.database.prepare('DELETE FROM sync_snapshot_bundle WHERE snapshot_bundle_id=?').run(manifest.sourceSnapshotBundleId)
      isolateInterruptedInstalls(f.runtime, jobs)
      await expect(resumePagedInstall({ ...f, jobs }, { space: 'space', now: Date.now() })).rejects.toThrow('original transport source missing')
      expect(jobs.isInstalling()).toBe(true)
      expect(jobs.pending('space')).toBeNull()
    } finally { await jobs.close(); f.db.close() }
  })
})
