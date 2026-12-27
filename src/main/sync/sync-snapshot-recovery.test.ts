import { DesktopOperationBuilder } from './sync-operation-builder'
import { SYNC_REPLICATION_LANES } from '../../shared/sync-runtime'
import { GenesisIdentityBackfillService } from './genesis-identity-backfill-service'
import { SyncRawSnapshotFreeze } from './sync-raw-snapshot-freeze'
import { buildFrozenSnapshotPages } from './sync-frozen-snapshot-pages'
import { RssHubSettingsRepository } from '../sources/rsshub/rsshub-settings-repository'
import { convertFrozenSnapshotSource } from './sync-snapshot-capture-executor'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { AccountRepository } from '../accounts/account-repository'
import type { SyncPolicyByLane } from '../../shared/sync-protocol'
import type { DatabaseSync } from 'node:sqlite'
import { SessionRecovery } from './sync-session-recovery'
import { negotiate, SessionScope } from './sync-session-scope'
import { SyncPagedSessionSnapshots } from './sync-paged-session-snapshots'
import { handlePagedSnapshotRoute } from './sync-paged-snapshot-routes'
import { SyncPagedSnapshotTransfer } from './sync-paged-snapshot-transfer'
import { createWorkerSnapshotTransfer, publishReceivedSnapshotInWorker } from './sync-snapshot-publication-executor'
import { withSnapshotCancellation } from './sync-snapshot-execution'
import { SyncMemoryHub } from './sync-memory-session'
import { snapshotInstallRuntime } from './sync-snapshot-install-runtime'
import { mergeSnapshotInWorker } from './sync-snapshot-merge-executor'
import { SyncSnapshotPageWriter } from './sync-snapshot-page-writer'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { writePagedInstallJournal } from './sync-paged-install-journal'
import { finishMergeDelivery, markMergePublished, pendingDeliveries } from './sync-paged-merge-delivery'
import { grantMemberAuth } from './sync-member-grant-fixture'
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
import { localRuntimeCoordinator } from './sync-runtime-fixture'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { openSnapshotControlDatabase } from './sync-snapshot-control-database'
import { readSnapshotInstallReady } from './sync-snapshot-install-journal'
import { SyncSnapshotJobs } from './sync-snapshot-jobs'
import { SyncSnapshotSourcePool } from './sync-snapshot-source-pool'
import { canonicalJsonValue, sha256Hex } from './sync-operation-canonicalizer'
import { SNAPSHOT_INDEX_VERSION } from './sync-snapshot-validation-cache'
import { SyncStateRepository } from './sync-state-repository'

/** 在项目所在卷生成独立入口，真实 Worker 使用当前源码及项目的原生依赖，不读取旧 out。 */
const directory = mkdtempSync(join(process.cwd(), '.snapshot-recovery-'))
/** 与正式构建一样，安装器以独立 ESM Worker 启动。 */
const worker = join(directory, 'sync-snapshot-install-worker.mjs')
/** 接收与恢复必须共用真实发布入口，不能回落到测试线程同步重建。 */
const publicationWorkerUrl = pathToFileURL(join(directory, 'sync-snapshot-publication-worker.mjs'))
/** 与生产同一入口，直接消费转换后的真实 SQLite 断点。 */
const pageWorkerUrl = pathToFileURL(join(directory, 'sync-frozen-snapshot-worker.mjs'))
beforeAll(async () => {
  await build({ entryPoints: ['src/main/sync/sync-snapshot-install-worker.ts', 'src/main/sync/sync-snapshot-merge-worker.ts',
    'src/main/sync/sync-frozen-snapshot-worker.ts',
    'src/main/sync/sync-snapshot-publication-worker.ts', 'src/main/sync/sync-snapshot-capture-worker.ts'],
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
  const witness = new DesktopSyncRollbackWitnessStore(new MemorySecretStore(), 'recovery')
  const coordinator = localRuntimeCoordinator(runtime, new SyncIdentityRepository(database), witness)
  const blobRoot = join(userData, 'blobs')
  const signer = new DesktopSyncOperationSigner(runtime, keys)
  const genesis = new DesktopGenesisSnapshotService({ runtime, coordinator, articleFilters: new ArticleFilterRepository(join(userData, 'filters.json'), database),
    operationBuilder: new DesktopOperationBuilder(runtime), signingKeys: keys, signer, pagedGenesis: { store,
      mergeRecovery: (input, sign) => mergeSnapshotInWorker({ ...input, path, userData, blobRoot }, sign,
        pathToFileURL(join(directory, 'sync-snapshot-merge-worker.mjs')))
    } })
  const installer = snapshotInstallRuntime({ database, userData, blobRoot })
  const cut = seed?.cut ?? genesis.run({ localAccountId: 1, syncSpaceId: 'space' })
  const completed = vi.fn()
  const open = () => new SyncSnapshotJobs({ path, userData, blobRoot: join(userData, 'blobs'), workerUrl: pathToFileURL(worker), completed })
  return { db, database, runtime, state, store, keys, policy, open, path, cut, completed, installer, genesis, userData, coordinator, signer, witness }
}

type Fixture = ReturnType<typeof fixture>

/** 旧版先冻结原库，转换器只收录本轮 AUTH；页与规范化断点已提交，但签名尚未返回。 */
async function interruptOldFrozen(f: Fixture) {
  const { coordinator, database, userData, store, runtime } = f
  const now = Date.now()
  coordinator.beginGenesisCapture(1, 'old-frozen', now)
  new GenesisIdentityBackfillService(runtime, { articleFilters: new ArticleFilterRepository(join(userData, 'filters.json'), database),
    rssHubSettings: new RssHubSettingsRepository(database) }).backfill('space', 1, now)
  const cut = coordinator.captureGenesisCut(1, now)
  const bundleId = 'snapshot:' + cut.genesisBaselineId
  store.lifecycle.budget.capture(bundleId)
  new SyncRawSnapshotFreeze(database).capture(cut.crossDbCutId)
  await convertFrozenSnapshotSource({ cut, bundleId, account: 1, now, path: f.path, userData, blobRoot: join(userData, 'blobs') },
    pathToFileURL(join(directory, 'sync-snapshot-capture-worker.mjs')))
  const frontiers = Object.fromEntries(SYNC_REPLICATION_LANES.map(lane =>
    [lane, encodeGenesisFrontiers({ [lane]: cut.laneFrontiers[lane] ?? {} })]))
  await expect(buildFrozenSnapshotPages({ database, bundle: bundleId, frontiers, now,
    createManifest() { throw new Error('stop-before-sign') } }, pageWorkerUrl)).rejects.toThrow('stop-before-sign')
  expect(store.find(bundleId)?.state).toBe('FROZEN')
  const auth = store.records({ snapshotBundleId: bundleId, lane: 'AUTH', kind: 'GENESIS' })
  expect([...auth].map(record => record.value.genesisBaselineId)).toEqual([cut.genesisBaselineId])
  return cut
}

it('旧版 FROZEN 在签名前退出，重开库只从同一 raw 补齐历史，按修复后的索引签名发页', async () => {
  const f = fixture()
  const cut = await interruptOldFrozen(f).then(result => {
    const first = f.runtime.snapshots.findGenesisSession(f.cut.genesisSessionId)!
    f.runtime.snapshots.upsertGenesisSession({ ...first, genesisSessionId: 'late', genesisBaselineId: 'late' })
    return result
  }).finally(() => f.db.close())
  const reopened = new DesktopDatabase(f.path)
  const jobs = f.open()
  try {
    const database = reopened.connection
    const runtime = new SyncRuntimeRepository(database)
    const store = new SyncPagedSnapshotStore(database)
    const coordinator = localRuntimeCoordinator(runtime, new SyncIdentityRepository(database), f.witness)
    const source = new DesktopGenesisSnapshotService({ runtime, coordinator, operationBuilder: new DesktopOperationBuilder(runtime),
      signingKeys: f.keys, signer: new DesktopSyncOperationSigner(runtime, f.keys), snapshotOwners: jobs.spaceOwner,
      articleFilters: new ArticleFilterRepository(join(f.userData, 'filters.json'), database), pagedGenesis: { store, pageWorkerUrl } })
    const result = await source.runPagedAsync({ localAccountId: 1, syncSpaceId: 'space', genesisSessionId: cut.genesisSessionId })
    const snapshotBundleId = 'snapshot:' + cut.genesisBaselineId
    expect(result).toMatchObject({ snapshotBundleId, crossDbCutId: cut.crossDbCutId })
    expect(source.exportPagedManifest({ snapshotBundleId })).toMatchObject({ snapshotBundleId, crossDbCutId: cut.crossDbCutId })
    const records = store.records({ snapshotBundleId, lane: 'AUTH', kind: 'GENESIS' })
    expect([...records].map(record => record.value.genesisBaselineId).sort()).toEqual([f.cut.genesisBaselineId, cut.genesisBaselineId].sort())
  } finally { await jobs.close(); reopened.close() }
})

it('转换拒绝含凭据的订阅后丢弃私有来源，修正后用新 cut 重建；随后暂停仍保留新固定来源', async () => {
  const f = fixture()
  const jobs = f.open()
  const { runtime, database, store, userData, coordinator, signer } = f
  const source = new DesktopGenesisSnapshotService({
    runtime, coordinator, signer, signingKeys: f.keys, operationBuilder: new DesktopOperationBuilder(runtime),
    articleFilters: new ArticleFilterRepository(join(userData, 'filters.json'), database),
    rssHubSettings: new RssHubSettingsRepository(database), snapshotOwners: jobs.spaceOwner,
    pagedGenesis: { store, async convertCapture(input) {
      await convertFrozenSnapshotSource({ ...input, path: f.path, userData, blobRoot: join(userData, 'blobs') },
        pathToFileURL(join(directory, 'sync-snapshot-capture-worker.mjs')))
      // 转换成功后在写页之前真实暂停，检查保留的是修正后的固定视图。
      jobs.spaceOwner.requestCancel('space')
    } }
  })
  try {
    database.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
      VALUES('blocked',1,'1$origread_app_default_group','Feed','https://example.org/?token=blocked','rss',1,1)`)
    const input = { localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'credentials' }
    await expect(source.runPagedAsync(input)).rejects.toThrow('CREDENTIAL_REQUIRED')
    const refused = runtime.snapshots.findGenesisSession(input.genesisSessionId)!
    expect(store.find('snapshot:' + refused.genesisBaselineId)).toBeNull()
    expect(database.prepare('SELECT count(*) AS n FROM sync_snapshot_raw_cut').get()?.n).toBe(0)
    database.prepare('UPDATE feeds SET url=? WHERE id=?').run('https://example.org/feed', 'blocked')
    await expect(source.runPagedAsync(input)).rejects.toMatchObject({ name: 'AbortError' })
    const fresh = runtime.snapshots.findGenesisSession(input.genesisSessionId)!
    expect(fresh.crossDbCutId).not.toBe(refused.crossDbCutId)
    const snapshotBundleId = 'snapshot:' + fresh.genesisBaselineId
    expect(store.find(snapshotBundleId)?.state).toBe('FROZEN')
    expect(store.records({ snapshotBundleId, kind: 'ENTITY', entityType: 'feed' }).next().value?.value.fields)
      .toMatchObject({ url: 'https://example.org/feed' })
  } finally { await jobs.close(); f.db.close() }
})

it('LAN 选择同刻覆盖请求范围的 VERIFIED 头，不被后来的云端分片或核心包遮挡', async () => {
  const f = fixture()
  try {
    const input = { localAccountId: 1, syncSpaceId: 'space', now: 100 }
    const { snapshotBundleId } = f.genesis.runPaged(input)
    const auth = new DesktopAuthLedgerService(f.runtime, f.state)
    const checkpointId = auth.issueStabilityCheckpoint('space', f.signer, {
      now: 101, acceptedSnapshotBundleId: snapshotBundleId
    })!.authObjectId
    const scope = { snapshotBundleId, checkpointId, now: 102, snapshotClass: 'GC_BASELINE' as const }
    const full = f.genesis.promotePaged(scope)
    f.genesis.promotePaged({ ...scope, selectedLanes: new Set(['AUTH', 'CORE_META']) })
    f.genesis.run({ ...input, now: 103 })
    const query = 'lanes=AUTH,CORE_META,LIBRARY,ARTICLE_STATE,CONFIG,AI_HISTORY'
    const latest = (kind: string) => receive(f, 'latest', { method: 'GET', route: [], query: query + '&class=' + kind })
    expect(await latest('WORKING')).toMatchObject({ snapshotBundleId })
    expect(await latest('GC_BASELINE')).toMatchObject({ snapshotBundleId: full })
    const catalog = f.runtime.snapshots.findSnapshotBundle(full)!
    f.runtime.snapshots.upsertSnapshotBundle({ ...catalog, rootHash: 'another-root' })
    expect(await latest('GC_BASELINE')).toBeNull()
  } finally { f.db.close() }
})

/** 使用原生写页器和账户真实 AUTH 生成两个可区分的固定根。 */
function signedView(f: Fixture, id: string, options: {
  observation?: string; library?: boolean; policy?: string; prefix?: Record<string, number>; now?: number
} = {}): SyncPagedSnapshotManifest {
  const { runtime, keys, store, cut } = f
  const authorDeviceId = runtime.findDeviceIdentity()!.deviceId
  const now = options.now ?? Date.now()
  store.beginCapture({ snapshotBundleId: id, syncSpaceId: cut.syncSpaceId, now })
  const writer = new SyncSnapshotPageWriter({ snapshotBundleId: id, storage: store })
  for (const item of runtime.listAuthObjects(cut.syncSpaceId)) writer.append({ lane: 'AUTH', kind: 'AUTH_OBJECT', value: { ...item } })
  const observation = { genesisBaselineId: options.observation ?? cut.genesisBaselineId }
  writer.append({ lane: 'CORE_META', kind: 'GENESIS', value: observation })
  if (options.library) writer.append({ lane: 'LIBRARY', kind: 'GENESIS', value: observation })
  const coverage = { AUTH: {}, CORE_META: options.prefix ?? {}, ...(options.library ? { LIBRARY: {} } : {}) }
  const lanes = writer.finish(Object.fromEntries(Object.entries(coverage).map(([lane, actors]) => [lane, encodeGenesisFrontiers({ [lane]: actors })])))
  const input: SyncPagedSnapshotManifest = {
    formatVersion: PAGED_SNAPSHOT_FORMAT, snapshotBundleId: id, sourceSnapshotBundleId: cut.snapshotBundleId,
    syncSpaceId: cut.syncSpaceId, snapshotClass: 'WORKING', genesisBaselineId: cut.genesisBaselineId,
    crossDbCutId: cut.crossDbCutId, policyHash: options.policy ?? 'policy', capturedAt: now, lanes, coverage,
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
      f.runtime.snapshots.upsertSnapshotStreamStage(stage)
      interrupt(f, 'STARTED')
      await expect(jobs.install(input)).rejects.toThrow('stop-install')
      f.database.exec('DROP TRIGGER interrupt_install')
      const session = { account: 1, peer: 'other', lanes: new Set(['AUTH', 'CORE_META']) }
      const sources = { ...f, jobs }
      const round = { space: input.space, now: Date.now() }
      await expect(resumePagedInstall(sources, { ...round, session })).rejects.toThrow('SNAPSHOT_JOB_CONFLICT')
      f.runtime.snapshots.upsertSnapshotStreamStage({ ...stage, transportPeerDeviceId: 'other' })
      await expect(resumePagedInstall(sources, round)).rejects.toThrow('SNAPSHOT_JOB_CONFLICT')
      f.runtime.snapshots.upsertSnapshotStreamStage(stage)
      f.state.upsertTrustedDevice({ id: 'trusted', syncSpaceId: input.space, deviceId: peer,
        staticPublicKey: f.keys.publicKeySpkiBase64(peer), fingerprint: 'fingerprint', displayName: 'peer',
        platform: 'desktop', trustState: 'REVOKED', pairedAt: input.now, lastSeenAt: input.now, authEpoch: 0 })
      await expect(resumePagedInstall(sources, round)).rejects.toThrow('AUTH_REVOKED')
      expect(jobs.status(input).generation).toBe(1)
      expect(jobs.isInstalling()).toBe(true)
      f.state.updateTrustedDeviceState({
        syncSpaceId: input.space, deviceId: peer, trustState: 'TRUSTED', authEpoch: 0, lastSeenAt: input.now
      })
      await resumePagedInstall(sources, round)
      expect(jobs.status(input)).toMatchObject({ state: 'COMPLETED', generation: 2 })
      expect(f.completed).toHaveBeenCalledWith(expect.objectContaining({ peer, account: 1 }))
    } finally { await jobs.close(); f.db.close() }
  })

  it('同根 Worker 重领后拒绝旧代、错根和无代次取消，只有当前回执可以重复暂停', async () => {
    const f = fixture()
    const manifest = signedView(f, 'reclaimed')
    const input = { space: 'space', peer: 'desktop', account: 1, manifest, now: Date.now() }
    const jobs = f.open()
    f.installer.snapshotJobs = jobs
    const cancel = (body: unknown) => receive(f, manifest.snapshotBundleId, { method: 'POST', route: ['job-cancel'], body })
    try {
      const first = jobs.submit(input)
      const original = jobs.install(input)
      await expect(cancel({})).resolves.toMatchObject({ state: 'CANCELLING' })
      await expect(original).rejects.toThrow()
      expect(jobs.status(input).state).toBe('PAUSED')
      const submissionId = crypto.randomUUID()
      const next = jobs.submit({ ...input, submissionId })
      expect(jobs.submit({ ...input, submissionId: crypto.randomUUID() })).toMatchObject({ submissionId })
      const reclaimed = jobs.install(input)
      const current = { generation: next.generation, rootHash: next.rootHash }
      const delayed = { ...current, generation: first.generation }
      const refusals = [delayed, { ...current, rootHash: 'other' }, {}].map(body => cancel(body))
      const before = jobs.status(input)
      const accepted = await cancel(current)
      const results = await Promise.allSettled([...refusals, reclaimed])
      expect(before).toEqual(next)
      for (const result of results.slice(0, -1)) {
        expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('SNAPSHOT_JOB_CONFLICT') } })
      }
      expect(accepted).toMatchObject({ state: 'CANCELLING', ...current })
      await expect(cancel(current)).resolves.toMatchObject({ state: 'PAUSED', ...current })
      // 此时 Worker 在首个 checkpoint 就被暂停，尚未进入业务围栏，原输入仍可重新领取。
      expect(jobs.pending(input.space)).toEqual({ peer: input.peer, bundle: manifest.snapshotBundleId })
      expect(jobs.isInstalling(input.space)).toBe(false)
      await expect(jobs.install(input)).resolves.toMatchObject({ snapshotBundleId: manifest.snapshotBundleId })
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
  method: 'GET' | 'PUT' | 'POST'; route: string[]; body?: unknown; query?: string
}) {
  const { runtime, state, installer, genesis } = receiver
  const segments = ['v1', 'spaces', 'space', 'snapshots', bundle, 'pages', ...request.route]
  const response = await handlePagedSnapshotRoute({ runtime, state, installer, genesis, localAccountId: () => 1, policy: () => ({}) }, {
    method: request.method, segments, url: new URL('http://localhost/' + segments.map(encodeURIComponent).join('/') + '?' + (request.query ?? '')),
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
  const origin = fixture(sender)
  const target = signedView(origin, 'remote', { observation: 'remote-genesis', library })
  try {
    // 从独立 SQLite 页库拉取原始目标；安装完成时它仍有双向正文交付义务。
    const { session } = link(origin, sender, target)
    await new SyncPagedSnapshotTransfer(sender.store).receive({ manifest: target, session, authorize: vi.fn(), now: Date.now() })
  } finally { origin.db.close() }
  const lanes = new Set(local.lanes.map(lane => lane.replicationLaneId))
  const session = { space: 'space', account: 1, peer: 'phone', lanes }
  const preview = await sender.genesis.mergePagedRecoveryAsync({ localBundleId: local.snapshotBundleId, target, session, now: Date.now() })
  expect(jobs.spaceOwner.pending('space')).toBeNull()
  expect(sender.runtime.snapshots.observedGenesisBaselinesByLane('space').CORE_META).not.toContain('remote-genesis')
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
  expect(reservations(sender, input.target.snapshotBundleId)).toEqual({ staged: 1, working: 1 })
  expect(reservations(sender, input.preview.snapshotBundleId)).toEqual({ staged: 0, working: 1 })
  scan.mockClear()
  await next.snapshots.flushLazyBlobs()
  expect(scan.mock.calls.map(([view]) => view.snapshotBundleId)).toEqual([input.preview.snapshotBundleId, input.target.snapshotBundleId])
}

describe('合并预览与交付分别恢复', () => {
  it('LAN 在同刻优先提供已安装的本机合并根和零日志观察，不发布预览或安装范围不符的根', async () => {
    const f = fixture()
    const jobs = f.open()
    try {
      const now = Date.now()
      const base = f.genesis.runPaged({ localAccountId: 1, syncSpaceId: 'space', now })
      f.genesis.snapshotOwners = jobs.spaceOwner
      f.installer.snapshotJobs = jobs
      const target = signedView(f, 'remote-only', { observation: 'remote-genesis', now })
      const session = { space: 'space', account: 1, peer: 'phone', lanes: new Set(['AUTH', 'CORE_META']) }
      const preview = await f.genesis.mergePagedRecoveryAsync({ localBundleId: base.snapshotBundleId, target, session, now })
      const latest = () => receive(f, 'latest', { method: 'GET', route: [], query: 'class=WORKING&lanes=AUTH,CORE_META' })
      const page = () => receive(f, preview.snapshotBundleId, { method: 'GET', route: ['CORE_META', '0'] })
      const original = await latest()
      expect(original).toMatchObject({ sourceSnapshotBundleId: base.snapshotBundleId })
      await expect(page()).rejects.toThrow('merge has no matching installation receipt')
      await jobs.install({ space: 'space', account: 1, peer: 'local:1', manifest: preview, now })
      expect(f.runtime.snapshots.findSnapshotBundle(preview.snapshotBundleId)).toMatchObject({ genesisSessionId: preview.snapshotBundleId })
      expect(await latest()).toMatchObject({ snapshotBundleId: preview.snapshotBundleId, rootHash: preview.rootHash })
      const body = await page() as { bytesBase64: string }
      expect(Buffer.from(body.bytesBase64, 'base64').toString('utf8')).toContain('remote-genesis')
      f.database.prepare(`UPDATE sync_recovery_capsule SET recovery_state_json=json_set(recovery_state_json,
        '$.installedLanes',json_array('AUTH')) WHERE capsule_id=?`).run('paged-install:space:' + preview.snapshotBundleId)
      expect(await latest()).toEqual(original)
      await expect(page()).rejects.toThrow('merge has no matching installation receipt')
      // 本轮尾部确认后，OWNER 维护沿用相同 now 重新切点，最新头必须推进至新切点。
      f.database.prepare(`UPDATE sync_recovery_capsule SET recovery_state_json=json_set(recovery_state_json,
        '$.installedLanes',json_array('AUTH','CORE_META')) WHERE capsule_id=?`).run('paged-install:space:' + preview.snapshotBundleId)
      f.installer.activateAfterTail(1, readSnapshotInstallReady(f.database, 'space')!, { now })
      const next = f.genesis.runPaged({ localAccountId: 1, syncSpaceId: 'space', now })
      expect(next.snapshotBundleId).not.toBe(base.snapshotBundleId)
      expect(await latest()).toMatchObject({ sourceSnapshotBundleId: next.snapshotBundleId })
    } finally { await jobs.close(); f.db.close() }
  })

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
        expect(connection.commit).toHaveBeenCalledWith(preview.snapshotBundleId, preview.rootHash)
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
        expect(connection.commit).toHaveBeenCalledWith(preview.snapshotBundleId, preview.rootHash)
        expect(reservations(sender, target.snapshotBundleId)).toEqual({ staged: 0, working: 0 })
        expect(reservations(sender, preview.snapshotBundleId)).toEqual({ staged: 0, working: 0 })
        for (const site of [sender, receiver]) {
          expect(site.runtime.snapshots.observedGenesisBaselinesByLane('space').CORE_META)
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
      const isolated = isolateInterruptedInstalls(f.runtime, jobs, f.store)
      expect(isolated).toEqual({ spaces: new Set(['space']), unbound: new Set([gone]) })
      expect(jobs.isInstalling(gone)).toBe(false)
      expect(jobs.isInstalling('space')).toBe(true)
      expect(() => f.database.prepare('SELECT * FROM llm_messages').all()).toThrow('SYNC_INSTALLING_RETRYABLE')
      await resumePagedInstall({ ...f, jobs }, { space: 'space', now })
      expect(jobs.isInstalling()).toBe(false)
      expect(isolateInterruptedInstalls(f.runtime, jobs, f.store)).toEqual({ spaces: new Set(), unbound: new Set([gone]) })
      expect(f.runtime.findBinding(1)?.syncSpaceId).toBe('space')
    } finally { await jobs.close(); f.db.close() }
  })

  it.each([false, true])('启动先隔离后恢复，baseline 已就绪：%s', async baselineReady => {
    const f = fixture()
    const manifest = signedView(f, 'legacy')
    const jobs = f.open()
    try {
      writePagedInstallJournal(f.database, { manifest, baselineReady, previous: emptySyncCoverageVector(), now: Date.now() })
      expect(isolateInterruptedInstalls(f.runtime, jobs, f.store)).toEqual({ spaces: new Set(['space']), unbound: new Set() })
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
      isolateInterruptedInstalls(f.runtime, jobs, f.store)
      await expect(resumePagedInstall({ ...f, jobs }, { space: 'space', now: Date.now() })).rejects.toThrow('original transport source missing')
      expect(jobs.isInstalling()).toBe(true)
      expect(jobs.pending('space')).toBeNull()
    } finally { await jobs.close(); f.db.close() }
  })
})

/** 超过单来源同时暂存的 16 个清单，不能靠增大上限才能连续接收。 */
const RECEIVED_ROOTS = 17
/** 由测试时钟跨过 LAN 续传窗口，不修改正式保留时长。 */
const TWO_DAYS = 2 * 24 * 60 * 60 * 1000
/** 跨过 SQLite 溢出页，释放后可由 freelist_count 直接观测。 */
const ORPHAN_BYTES = 256 * 1024

/** 使用真实合并、安装和投递完成回执，排除未结束的作业或正文预约替代回收资格保护。 */
async function installedMerge(f: Fixture, jobs: SyncSnapshotJobs, input: { localBundleId: string; now: number }) {
  const { localBundleId, now } = input
  const target = signedView(f, 'target:' + now, { observation: 'remote-genesis', library: true, now })
  const session = { space: 'space', account: 1, peer: 'phone', lanes: new Set(['AUTH', 'CORE_META', 'LIBRARY']) }
  const manifest = await f.genesis.mergePagedRecoveryAsync({ localBundleId, target, session, now })
  await jobs.install({ space: 'space', account: 1, peer: 'local:1', manifest, now })
  markMergePublished(f.runtime, session.peer, manifest)
  finishMergeDelivery({ runtime: f.runtime, store: f.store, downloads: new Map([[target.snapshotBundleId, target]]) },
    session.peer, manifest.snapshotBundleId)
  f.store.lifecycle.completed(target.snapshotBundleId)
  expect(reservations(f, manifest.snapshotBundleId)).toEqual({ staged: 0, working: 0 })
  return manifest
}

/** 另一名获授权成员签发相同范围、相同页面及零日志观察的后继。它是有效安装，但不能由本机转签。 */
function memberCopy(f: Fixture, previous: SyncPagedSnapshotManifest, input: { member: string; now: number }) {
  const unsigned = { ...previous, snapshotBundleId: 'snapshot:merge:stable-policy:member', capturedAt: input.now,
    authorDeviceId: input.member, rootHash: '', authorSignature: '' }
  const rooted = { ...unsigned, rootHash: pagedSnapshotRoot(unsigned) }
  const manifest = { ...rooted, authorSignature: f.keys.signBase64(input.member, pagedSnapshotSigningMaterial(rooted)) }
  f.store.copyScope({ sourceBundleId: previous.snapshotBundleId, manifest, now: input.now })
  return manifest
}

it('外来已安装头不能替代本机合并头；同源后继已安装也须等收窄租约到期才回收原根和逐域 READY', async () => {
  const f = fixture()
  const jobs = f.open()
  const now = Date.now() - TWO_DAYS
  const collect = (at: number) => f.store.lifecycle.collect({ space: 'space', now: at, protected: new Set() })
  const latest = () => receive(f, 'latest', { method: 'GET', route: [], query: 'class=WORKING&lanes=AUTH,CORE_META' })
  try {
    const member = 'other-device'
    grantMemberAuth(f, { syncSpaceId: 'space', memberDeviceId: member, memberPublicKeySpkiBase64: f.keys.publicKeySpkiBase64(member), now })
    const localBundleId = f.genesis.runPaged({ localAccountId: 1, syncSpaceId: 'space', now }).snapshotBundleId
    f.genesis.snapshotOwners = jobs.spaceOwner
    const first = await installedMerge(f, jobs, { localBundleId, now })
    const ready = () => f.runtime.snapshots.installedMerge('space', first.snapshotBundleId)
    const other = memberCopy(f, first, { member, now: now + 1 })
    await jobs.install({ space: 'space', account: 1, peer: member, manifest: other, now: now + 1 })
    expect(readSnapshotInstallReady(f.database, 'space')?.rootHash).toBe(other.rootHash)
    collect(Date.now())
    expect(ready()).toBe(true)
    const scoped = await latest() as SyncPagedSnapshotManifest
    expect(scoped.snapshotBundleId.startsWith(first.snapshotBundleId + ':scope:')).toBe(true)
    const next = await installedMerge(f, jobs, { localBundleId, now: now + 2 })
    collect(Date.now())
    expect(ready()).toBe(true)
    expect(await receive(f, scoped.snapshotBundleId, { method: 'GET', route: ['CORE_META', '0'] })).toMatchObject({ pageIndex: 0 })
    expect((await latest() as SyncPagedSnapshotManifest).snapshotBundleId.startsWith(next.snapshotBundleId + ':scope:')).toBe(true)
    collect(Date.now() + TWO_DAYS)
    expect(f.store.find(first.snapshotBundleId)).toBeNull()
    expect(f.database.prepare('SELECT 1 FROM sync_recovery_capsule WHERE capsule_id=?')
      .get('paged-install:space:' + first.snapshotBundleId)).toBeUndefined()
    expect(f.runtime.snapshots.installedMerge('space', next.snapshotBundleId)).toBe(true)
  } finally { await jobs.close(); f.db.close() }
})

/** 复现旧版已删完链接、尚未收走来源的现场，另一个来源仍有两条真实持久链接。 */
function prepareSourcePool(f: Fixture) {
  const pool = new SyncSnapshotSourcePool(f.database)
  // 为两个来源保存真实签名字节，重开后按池键复核完整内容。
  const encode = (payloadJson: string) => {
    const authorDeviceId = f.runtime.findDeviceIdentity()!.deviceId
    const encoded = canonicalJsonValue({ payloadJson, authorDeviceId, authorSignature: f.keys.signBase64(authorDeviceId, payloadJson) })
    return { key: sha256Hex(encoded), encoded }
  }
  const retained = encode('{"value":true}')
  const orphan = encode(JSON.stringify({ value: 'x'.repeat(ORPHAN_BYTES) }))
  f.runtime.writeTransaction(() => {
    for (const bundle of ['consumer-a', 'consumer-b']) {
      const record = { kind: 'FIELD_VERSION' as const, key: 'article:title', value: {} }
      pool.persist(pool.prepareCanonical({ bundle, lane: 'ARTICLE_STATE', record }, retained))
    }
    f.database.prepare('INSERT INTO sync_snapshot_source VALUES(?,?)').run(orphan.key, orphan.encoded)
  })
  return retained
}

/** 同时检查文件库真实工作预算与接收名额，不能只释放其中一个。 */
function reservations(f: Fixture, bundle: string) {
  return f.database.prepare(`SELECT
    (SELECT count(*) FROM sync_snapshot_reservation WHERE bundle_id=?) AS staged,
    (SELECT count(*) FROM sync_snapshot_resource_budget WHERE bundle=?) AS working`).get(bundle, bundle)
}

/** 使用真实分页接收和业务校验；目标未包含陌生 Genesis 时也必须消费完下载队列。 */
async function download(origin: Fixture, receiver: Fixture, manifest: SyncPagedSnapshotManifest) {
  const { snapshots } = await reconnect(receiver, link(origin, receiver, manifest))
  try {
    expect(await snapshots.latest(new Set(['AUTH', 'CORE_META']))).toEqual(manifest)
    await snapshots.flushLazyBlobs()
  } finally { snapshots.close() }
}

describe('分页工作集与安装证据退役', () => {
  it('已退役的本机目录拒绝相同 ID 的其他签名根，原始签名页仍可重新接收', async () => {
    const origin = fixture()
    const changed = fixture(origin)
    const receiver = fixture(origin)
    try {
      const now = Date.now()
      const previous = signedView(origin, 'fixed', { observation: 'observed', now })
      const next = signedView(origin, 'successor', { observation: 'observed', now: now + 1 })
      const other = signedView(changed, 'fixed', { observation: 'not-observed', now })
      const cut = receiver.runtime.snapshots.findSnapshotBundle(receiver.cut.snapshotBundleId)!
      for (const view of [previous, next]) {
        await download(origin, receiver, view)
        receiver.runtime.snapshots.upsertSnapshotBundle({ ...cut, snapshotBundleId: view.snapshotBundleId, policyHash: view.policyHash,
          rootHash: view.rootHash, capturedAt: view.capturedAt, createdAt: view.capturedAt })
      }
      expect(receiver.store.lifecycle.collect({ space: 'space', now: now + TWO_DAYS, protected: new Set() })).toBe(1)
      expect(receiver.store.find('fixed')).toBeNull()
      await expect(download(changed, receiver, other)).rejects.toThrow('SNAPSHOT_CONFLICT')
      expect(receiver.store.find('fixed')).toBeNull()
      expect(reservations(receiver, 'fixed')).toEqual({ staged: 0, working: 0 })
      await download(origin, receiver, previous)
      expect(receiver.store.reusable(previous)).toBe(true)
      expect(receiver.runtime.snapshots.observedGenesisBaselinesByLane('space').CORE_META).not.toContain('not-observed')
    } finally { receiver.db.close(); changed.db.close(); origin.db.close() }
  })

  it.each([true, false])('原合并输入升级中断，从冷启动入口恢复且只解除升级本身取得的预算：%s', async temporary => {
    const f = fixture()
    const manifest = signedView(f, 'upgrade')
    const pair = { local: manifest, target: signedView(f, 'remote') }
    const session = { space: 'space', account: 1, peer: 'phone', lanes: new Set(['AUTH', 'CORE_META']) }
    const first = f.open()
    try {
      if (temporary) f.store.lifecycle.completed('upgrade')
      const identity = claimMergeInputs({ ...f, owners: first.spaceOwner }, session, pair)
      first.spaceOwner.claim({ space: session.space, identity, phase: 'MERGE' })
      f.database.prepare('UPDATE sync_snapshot_index_receipt SET index_version=? WHERE bundle=?')
        .run(SNAPSHOT_INDEX_VERSION - 1, 'upgrade')
      f.database.exec(`CREATE TEMP TRIGGER pause_upgrade BEFORE INSERT ON sync_snapshot_batch_progress
        WHEN NEW.phase LIKE 'index:v2:%' BEGIN SELECT RAISE(ABORT,'stop-upgrade'); END`)
      const cold = new SyncPagedSnapshotStore(f.database)
      expect(() => cold.verifyAndPublish(manifest, Date.now())).toThrow('stop-upgrade')
      expect(cold.find('upgrade')?.state).toBe('INDEXING')
      expect(reservations(f, 'upgrade')).toEqual({ staged: 0, working: 1 })
    } finally { await first.close(); f.db.close() }
    const reopened = new DesktopDatabase(f.path)
    const jobs = f.open()
    try {
      const store = new SyncPagedSnapshotStore(reopened.connection)
      const runtime = new SyncRuntimeRepository(reopened.connection)
      const sources = { runtime, jobs, store, publicationWorkerUrl, policy: new SyncLocalLanePolicy(reopened.connection),
        state: new SyncStateRepository(reopened.connection) }
      const owners = jobs.spaceOwner
      expect(() => pausedMerge({ runtime, store, owners }, session)).toThrow('missing merge input')
      const interrupted = isolateInterruptedInstalls(runtime, jobs, store)
      expect(interrupted.spaces).toEqual(new Set([session.space]))
      const replace = reopened.connection.prepare('UPDATE sync_paged_snapshot SET manifest_json=? WHERE snapshot_bundle_id=?')
      const original = store.find('upgrade')!.manifestJson
      replace.run(canonicalJsonValue({ ...manifest, authorSignature: '' }), 'upgrade')
      await expect(resumePagedInstall(sources, { space: session.space, now: Date.now() })).rejects.toThrow('signature mismatch')
      expect(store.find('upgrade')?.state).toBe('INDEXING')
      replace.run(original, 'upgrade')
      const inline = vi.spyOn(store, 'verifyAndPublish')
      for (const space of interrupted.spaces) await resumePagedInstall(sources, { space, now: Date.now() })
      expect(inline).not.toHaveBeenCalled()
      expect(pausedMerge({ runtime, store, owners }, session)).toEqual(pair)
      expect(store.reusable(manifest)).toBe(true)
      expect(store.lifecycle.budget.reserved('upgrade')).toBe(!temporary)
      expect(isolateInterruptedInstalls(runtime, jobs, store).spaces.size).toBe(0)
    } finally { await jobs.close(); reopened.close() }
  })

  it('接收与恢复从不同连接加入同一发布，Worker 失败原样传播，退出后才允许接管', async () => {
    const f = fixture()
    const manifest = signedView(f, 'shared')
    const observer = new DesktopDatabase(f.path)
    const jobs = f.open()
    try {
      const database = observer.connection
      const store = new SyncPagedSnapshotStore(database)
      const sources = { runtime: new SyncRuntimeRepository(database), jobs, store, publicationWorkerUrl,
        policy: new SyncLocalLanePolicy(database), state: new SyncStateRepository(database) }
      const round = { space: 'space', now: Date.now() }
      const receivingStore = new SyncPagedSnapshotStore(f.database)
      const inlinePages = vi.spyOn(receivingStore, 'hasVerifiedPage')
      const transfer = createWorkerSnapshotTransfer({ database: f.database, store: receivingStore, workerUrl: publicationWorkerUrl })
      f.store.lifecycle.completed('shared')
      f.database.prepare('UPDATE sync_snapshot_index_receipt SET index_version=? WHERE bundle=?')
        .run(SNAPSHOT_INDEX_VERSION - 1, 'shared')
      f.database.exec(`CREATE TRIGGER stop_shared BEFORE INSERT ON sync_snapshot_batch_progress
        WHEN NEW.phase LIKE 'index:v2:%' BEGIN SELECT RAISE(ABORT,'shared-worker-failed'); END`)
      const receiving = transfer.receive({ manifest, session: link(f, f, manifest).session,
        now: round.now, authorize: () => f.installer.verifyPagedAuthor(manifest) })
      const restoring = resumePagedInstall(sources, round)
      const conflict = publishReceivedSnapshotInWorker({ database, store, workerUrl: publicationWorkerUrl,
        manifest: { ...manifest, rootHash: 'different' }, now: round.now })
      const [left, right, rejected] = await Promise.allSettled([receiving, restoring, conflict])
      expect(inlinePages).not.toHaveBeenCalled()
      expect(rejected).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('SNAPSHOT_CONFLICT') } })
      if (left.status !== 'rejected' || right.status !== 'rejected') throw new Error('发布与恢复必须共同失败')
      expect(left.reason.message).toContain('shared-worker-failed')
      expect(right.reason).toBe(left.reason)
      expect(store.find('shared')?.state).toBe('INDEXING')
      f.database.exec('DROP TRIGGER stop_shared')
      await resumePagedInstall(sources, round)
      expect(store.reusable(manifest)).toBe(true)
      expect(store.lifecycle.budget.reserved('shared')).toBe(false)
    } finally { await jobs.close(); observer.close(); f.db.close() }
  })

  it('单独取消加入者不影响原发布；按空间取消时执行者和加入者都等 Worker 退出', async () => {
    const f = fixture()
    const jobs = f.open()
    try {
      const manifest = signedView(f, 'cancel')
      const input = { database: f.database, store: f.store, manifest, workerUrl: publicationWorkerUrl, now: Date.now() }
      const cancellation = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
      const leader = publishReceivedSnapshotInWorker(input)
      const follower = withSnapshotCancellation(cancellation, () => publishReceivedSnapshotInWorker(input))
      Atomics.store(new Int32Array(cancellation), 0, 1)
      const done = await Promise.allSettled([leader, follower])
      expect(done[0].status).toBe('fulfilled')
      expect(done[1]).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
      const cancelled = [publishReceivedSnapshotInWorker(input), publishReceivedSnapshotInWorker(input)]
      jobs.cancelForSpace(manifest.syncSpaceId)
      const results = await Promise.allSettled(cancelled)
      for (const result of results) {
        expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('SNAPSHOT_JOB_CANCELLED') } })
      }
      await publishReceivedSnapshotInWorker(input)
      expect(f.store.reusable(manifest)).toBe(true)
    } finally { await jobs.close(); f.db.close() }
  })

  it('最后一根退役后来源回收中断，无新根重启仍释放空闲页且保留共享来源', () => {
    const f = fixture()
    const now = Date.now()
    const round = { space: 'space', now: now + TWO_DAYS, protected: new Set<string>() }
    const source = prepareSourcePool(f)
    try {
      for (const view of [signedView(f, 'first', { now }), signedView(f, 'last', { now: now + 1 })]) {
        f.store.lifecycle.completed(view.snapshotBundleId)
      }
      f.database.exec(`CREATE TEMP TRIGGER stop_source BEFORE DELETE ON sync_snapshot_source
        BEGIN SELECT RAISE(ABORT,'stop-source'); END`)
      expect(() => f.store.lifecycle.collect(round)).toThrow('stop-source')
      expect(f.store.find('first')).toBeNull()
      expect(f.store.find('last')?.state).toBe('VERIFIED')
    } finally { f.db.close() }
    const reopened = new DesktopDatabase(f.path)
    try {
      const store = new SyncPagedSnapshotStore(reopened.connection)
      // 统计 SQLite 可重新分配的物理页，而非按已删除的行数估计空间。
      const free = () => Number(reopened.connection.prepare('PRAGMA freelist_count').get()!.freelist_count)
      const before = free()
      expect(store.lifecycle.collect(round)).toBe(0)
      expect(free()).toBeGreaterThan(before)
      expect(reopened.connection.prepare('SELECT source_key FROM sync_snapshot_source').all()).toEqual([{ source_key: source.key }])
      expect(new SyncSnapshotSourcePool(reopened.connection).readCanonical(source.key)).toEqual(source)
      expect(store.find('last')?.state).toBe('VERIFIED')
    } finally { reopened.close() }
  })
  it('同一作者连续接收 17 个根，重复最后一个根和重开文件库后无残留预约', async () => {
    const origin = fixture()
    const receiver = fixture(origin)
    try {
      for (let index = 0; index < RECEIVED_ROOTS; index++) {
        const manifest = signedView(origin, 'received:' + index)
        origin.store.lifecycle.completed(manifest.snapshotBundleId)
        await download(origin, receiver, manifest)
        if (index === RECEIVED_ROOTS - 1) await download(origin, receiver, manifest)
        expect(reservations(receiver, manifest.snapshotBundleId)).toEqual({ staged: 0, working: 0 })
      }
      expect(receiver.database.prepare('SELECT count(*) AS n FROM sync_paged_snapshot').get()).toEqual({ n: RECEIVED_ROOTS })
    } finally { origin.db.close(); receiver.db.close() }
    const reopened = new DesktopDatabase(receiver.path)
    try {
      const store = new SyncPagedSnapshotStore(reopened.connection)
      expect(reopened.connection.prepare('SELECT count(*) AS n FROM sync_snapshot_resource_budget').get()).toEqual({ n: 0 })
      const now = Date.now() + TWO_DAYS
      expect(store.lifecycle.collect({ space: 'space', now, protected: new Set() })).toBe(RECEIVED_ROOTS - 1)
      expect(reopened.connection.prepare('SELECT count(DISTINCT snapshot_bundle_id) AS n FROM sync_paged_snapshot_page').get()).toEqual({ n: 1 })
    } finally { reopened.close() }
  })

  it('收窄复制批次中断后沿用签名和原始输入，独立发布后不占安装预约', () => {
    const f = fixture()
    try {
      const source = signedView(f, 'wide', { library: true })
      const request = { snapshotBundleId: source.snapshotBundleId, selectedLanes: new Set(['AUTH', 'CORE_META']) }
      f.database.exec(`CREATE TRIGGER stop_copy BEFORE INSERT ON sync_snapshot_batch_progress
        WHEN NEW.phase LIKE 'scope.records:%' BEGIN SELECT RAISE(ABORT,'stop-copy'); END`)
      expect(() => f.genesis.exportPagedManifest(request)).toThrow('stop-copy')
      f.database.exec('DROP TRIGGER stop_copy')
      const row = f.database.prepare("SELECT manifest_json FROM sync_paged_snapshot WHERE state='RECEIVING'").get()!
      const staged = JSON.parse(String(row.manifest_json)) as SyncPagedSnapshotManifest
      expect(f.store.lifecycle.inputs(staged.snapshotBundleId)).toEqual(['wide'])
      expect(reservations(f, staged.snapshotBundleId)).toEqual({ staged: 0, working: 1 })
      const replace = f.database.prepare('UPDATE sync_paged_snapshot SET manifest_json=? WHERE snapshot_bundle_id=?')
      replace.run(JSON.stringify({ ...staged, authorSignature: '' }), staged.snapshotBundleId)
      expect(() => f.genesis.exportPagedManifest(request)).toThrow('signature mismatch')
      replace.run(String(row.manifest_json), staged.snapshotBundleId)
      expect(f.genesis.exportPagedManifest(request)).toEqual(staged)
      expect(f.store.lifecycle.inputs(staged.snapshotBundleId)).toEqual([])
      expect(reservations(f, staged.snapshotBundleId)).toEqual({ staged: 0, working: 0 })
      expect(f.genesis.exportPagedManifest(request)).toEqual(staged)
    } finally { f.db.close() }
  })

  it('未提交接收断点跨库重开后从缺页继续；过期的孤立接收才释放其工作集', () => {
    const origin = fixture()
    const receiver = fixture(origin)
    const resumed = signedView(origin, 'resume')
    const expired = signedView(origin, 'expired')
    const now = Date.now()
    try {
      for (const manifest of [resumed, expired]) {
        receiver.store.stageTransfer(manifest, manifest.authorDeviceId, now)
        const first = origin.genesis.exportPagedPage({ snapshotBundleId: manifest.snapshotBundleId, lane: 'AUTH', pageIndex: 0 })
        receiver.store.receivePage(manifest, first)
      }
    } finally { receiver.db.close() }
    const reopened = new DesktopDatabase(receiver.path)
    try {
      const store = new SyncPagedSnapshotStore(reopened.connection)
      expect(store.pageStatus(resumed).receivedPages).toEqual({ AUTH: [0], CORE_META: [] })
      const owner = store.lifecycle.hold('resume')
      expect(store.lifecycle.collect({ space: 'space', now, protected: new Set() })).toBe(0)
      expect(store.lifecycle.collect({ space: 'space', now: now + TWO_DAYS, protected: new Set() })).toBe(1)
      expect(store.find('expired')).toBeNull()
      expect(reopened.connection.prepare("SELECT 1 FROM sync_snapshot_resource_budget WHERE bundle='expired'").get()).toBeUndefined()
      store.receivePage(resumed, origin.genesis.exportPagedPage({ snapshotBundleId: 'resume', lane: 'CORE_META', pageIndex: 0 }))
      store.verifyAndPublish(resumed, now)
      expect(store.reusable(resumed)).toBe(true)
      store.lifecycle.release('resume', owner)
    } finally { reopened.close(); origin.db.close() }
  })

  it('同域不可比较头、不同策略或扩大范围都不替代原根；物理回收中断只续删已退役内容', () => {
    const f = fixture()
    const now = Date.now()
    const prefix = { left: 1 }
    const collect = () => f.store.lifecycle.collect({ space: 'space', now: now + TWO_DAYS, protected: new Set() })
    try {
      const heads = [
        signedView(f, 'old', { prefix, now }),
        signedView(f, 'right', { prefix: { right: 1 } }),
        signedView(f, 'wide', { prefix, library: true }),
        signedView(f, 'other', { prefix, policy: 'other' })
      ]
      for (const head of heads) f.store.lifecycle.completed(head.snapshotBundleId)
      expect(collect()).toBe(0)
      const next = signedView(f, 'next', { prefix, now: now + 1 })
      f.store.lifecycle.completed(next.snapshotBundleId)
      f.database.exec(`CREATE TRIGGER stop_gc BEFORE DELETE ON sync_paged_snapshot_page
        WHEN OLD.snapshot_bundle_id='old' BEGIN SELECT RAISE(ABORT,'stop-gc'); END`)
      expect(collect).toThrow('stop-gc')
      expect(f.store.find('old')?.state).toBe('RETIRING')
      f.database.exec('DROP TRIGGER stop_gc')
      expect(collect()).toBe(1)
      expect(f.store.find('old')).toBeNull()
      expect(f.store.find('next')?.state).toBe('VERIFIED')
      expect(collect()).toBe(0)
    } finally { f.db.close() }
  })

  it('过期 READY 仅由同域已观察后继替换，未安装的同头和活跃读取均不能退役旧证据', async () => {
    const f = fixture()
    const jobs = f.open()
    const session = { space: 'space', peer: 'local:1', account: 1 }
    const collect = () => f.store.lifecycle.collect({ space: 'space', now: Date.now() + TWO_DAYS, protected: new Set() })
    try {
      const previous = signedView(f, 'previous', { observation: 'zero' })
      await jobs.install({ ...session, manifest: previous, now: Date.now() })
      const different = signedView(f, 'different')
      await jobs.install({ ...session, manifest: different, now: Date.now() })
      const candidate = signedView(f, 'candidate', { observation: 'zero' })
      f.store.lifecycle.completed(candidate.snapshotBundleId)
      collect()
      expect(f.store.find('previous')?.state).toBe('VERIFIED')
      const owner = f.store.lifecycle.hold('previous')
      await jobs.install({ ...session, manifest: candidate, now: Date.now() })
      collect()
      expect(f.store.find('previous')?.state).toBe('VERIFIED')
      f.store.lifecycle.release('previous', owner)
      expect(collect()).toBe(1)
      expect(f.store.find('previous')).toBeNull()
      expect(f.store.find('different')?.state).toBe('VERIFIED')
      expect(f.runtime.snapshots.observedGenesisBaselinesByLane('space').CORE_META).toContain('zero')
      expect(f.database.prepare('SELECT 1 FROM sync_recovery_capsule WHERE target_snapshot_bundle_id=?').get('previous')).toBeUndefined()
    } finally { await jobs.close(); f.db.close() }
  })
})
