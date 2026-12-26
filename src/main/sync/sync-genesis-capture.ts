import { SYNC_REPLICATION_LANES, type SyncGenesisSessionRecord, type SyncSnapshotBundleRecord } from '../../shared/sync-runtime'
import { PAGED_SNAPSHOT_FORMAT, type SyncPagedSnapshotManifest, type SyncSnapshotLanePages } from '../../shared/sync-paged-snapshot'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { buildFrozenSnapshotPages } from './sync-frozen-snapshot-pages'
import { genesisAuthor } from './sync-genesis-authority'
import { prepareGenesisArticleBlobs } from './sync-genesis-blob-preparation'
import { encodeGenesisFrontiers } from './sync-genesis-codec'
import { captureGenesis, type GenesisLifecycle, type GenesisRun, publishGenesis, restoreGenesis, signGenesisOperations } from './sync-genesis-journal'
import { type FixedGenesis, type GenesisSource, GENESIS_POLICY, stableJson } from './sync-genesis-model'
import { projectGenesis } from './sync-genesis-projection'
import { legacyHeader } from './sync-legacy-genesis-export'
import { legacyGenesisShards, persistedShard } from './sync-legacy-genesis-shards'
import { SyncSnapshotPageWriter } from './sync-snapshot-page-writer'
import { SyncStateRepository } from './sync-state-repository'
import { SyncPagedSnapshotCapture } from './sync-paged-snapshot-capture'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { pagedSnapshotRoot, pagedSnapshotSigningMaterial, verifyPagedSnapshotManifest } from './sync-paged-snapshot-wire'
import { SyncRawSnapshotFreeze } from './sync-raw-snapshot-freeze'
import { snapshotCheckpoint } from './sync-snapshot-execution'
import { freezeObservations, requireFrozenFrontiers } from './sync-genesis-observations'
import { snapshotTracePhase } from './sync-snapshot-trace'
import type { GenesisIdentityBackfillService } from './genesis-identity-backfill-service'

export interface PagedGenesisDependencies {
  mergeRecovery?(input: { local: SyncPagedSnapshotManifest; target: SyncPagedSnapshotManifest; now: number },
    sign: (device: string, material: string) => string): Promise<SyncPagedSnapshotManifest>
  convertCapture?(input: FixedGenesis): Promise<void>
  readonly pageWorkerUrl?: URL
  readonly store: SyncPagedSnapshotStore
}

export interface CaptureSources extends GenesisLifecycle, GenesisSource {
  readonly identityBackfill: GenesisIdentityBackfillService
}

interface Capture {
  readonly run: GenesisRun
  readonly session: SyncGenesisSessionRecord
}

/** 真实切点前建立稳定映射；缺失身份不能以本机 ID 代替。 */
function backfill(source: CaptureSources, run: GenesisRun): void {
  const report = source.identityBackfill.backfill(run.syncSpaceId, run.localAccountId, run.now)
  if (report.conflicts.length) throw new Error('Genesis identity conflicts require resolution')
}

/** 目录只记录实际签名视图的根、策略与固定时刻，不采用恢复时的系统时间替代 capturedAt。 */
function catalog(fixed: FixedGenesis, rootHash: string): SyncSnapshotBundleRecord {
  const { cut, bundleId, now } = fixed
  return { snapshotBundleId: bundleId, syncSpaceId: cut.syncSpaceId, genesisSessionId: cut.genesisSessionId,
    genesisBaselineId: cut.genesisBaselineId, snapshotClass: 'WORKING', rootHash, policyHash: GENESIS_POLICY,
    capturedAt: cut.capturedAt, createdAt: now }
}

/** 单包与同步分页在同一次写屏障内获取前沿、投影并登记；中断时整笔回滚。 */
export function captureDirect(source: CaptureSources, input: Capture, paged?: PagedGenesisDependencies): FixedGenesis {
  const { run, session } = input
  const id = 'snapshot:' + session.genesisBaselineId
  const prior = source.runtime.snapshots.findSnapshotBundle(id)
  if (prior) {
    const fixed = restoreGenesis(run, session)
    if (paged) verifiedCapture(source, paged.store, fixed)
    else if (!source.runtime.snapshots.listSnapshotShardDescriptors(id).length) throw new Error('Genesis session has no legacy Snapshot')
    return fixed
  }
  if (session.stage === 'ACTIVE') throw new Error('Genesis snapshot is missing for session ' + session.genesisSessionId)
  return source.runtime.writeTransaction(() => {
    backfill(source, run)
    const fixed = captureGenesis(source, run, session)
    source.coordinator.withGenesisBarrier(run.localAccountId, () => {
      if (paged) publishDirectPages(source, paged, fixed)
      else publishShards(source, fixed)
    })
    return fixed
  })
}

/** 旧分片已完成摘要计算，只用轻量描述符取得根，不反序列化正文。 */
function publishShards(source: CaptureSources, fixed: FixedGenesis): void {
  const shards = legacyGenesisShards(source, fixed)
  const { rootHash } = legacyHeader(catalog(fixed, ''), fixed.cut.crossDbCutId, shards)
  publishGenesis(source, fixed, catalog(fixed, rootHash))
  for (const shard of shards) source.runtime.snapshots.upsertSnapshotShard(persistedShard({
    bundleId: fixed.bundleId, space: fixed.cut.syncSpaceId, now: fixed.now
  }, shard))
}

/** 显式同步导出保留单事务写页，不使用异步转换的私有中间库。 */
function publishDirectPages(source: CaptureSources, paged: PagedGenesisDependencies, fixed: FixedGenesis): void {
  const { cut, bundleId: snapshotBundleId, now } = fixed
  paged.store.beginCapture({ snapshotBundleId, syncSpaceId: cut.syncSpaceId, now })
  const writer = new SyncSnapshotPageWriter({ snapshotBundleId, storage: paged.store })
  const database = source.runtime.databaseHandle()
  const capture = new SyncPagedSnapshotCapture({ database, runtime: source.runtime, state: new SyncStateRepository(database),
    cut, writer, store: paged.store, snapshotBundleId })
  projectGenesis(source, fixed, capture)
  const manifest = signPages(source, fixed, writer.finish(frontiers(fixed)))
  paged.store.publish(manifest, now)
  publishGenesis(source, fixed, catalog(fixed, manifest.rootHash))
}

/** 页描述符逐域编码既定前沿；空域也必须显式在签名集合中出现。 */
function frontiers({ cut }: FixedGenesis) {
  return Object.fromEntries(SYNC_REPLICATION_LANES.map(lane => [lane, encodeGenesisFrontiers({ [lane]: cut.laneFrontiers[lane] ?? {} })]))
}

/** 私钥只在主进程；页摘要、策略和固定前沿一并签署。 */
function signPages(source: CaptureSources, fixed: FixedGenesis, lanes: SyncSnapshotLanePages[]): SyncPagedSnapshotManifest {
  const { cut, bundleId } = fixed
  const authorDeviceId = genesisAuthor(source, cut.syncSpaceId)
  const unsigned: SyncPagedSnapshotManifest = { formatVersion: PAGED_SNAPSHOT_FORMAT, snapshotBundleId: bundleId,
    sourceSnapshotBundleId: bundleId, syncSpaceId: cut.syncSpaceId, snapshotClass: 'WORKING', genesisBaselineId: cut.genesisBaselineId,
    crossDbCutId: cut.crossDbCutId, policyHash: GENESIS_POLICY, capturedAt: cut.capturedAt, lanes, coverage: cut.laneFrontiers,
    requiredCoreShardIds: ['AUTH', 'CORE_META'], authStabilityCheckpoint: null, coverageCommitment: null,
    authorDeviceId, rootHash: '', authorSignature: '' }
  const rooted = { ...unsigned, rootHash: pagedSnapshotRoot(unsigned) }
  return { ...rooted, authorSignature: source.signingKeys.signBase64(authorDeviceId, pagedSnapshotSigningMaterial(rooted)) }
}

/** 已冻结的来源不再回填身份、准备 Blob 或重估当前库容量。真实源、前沿及历史观察同事务固定。 */
async function freezeSource(source: CaptureSources, input: Capture, store: SyncPagedSnapshotStore) {
  const { run, session } = input
  const database = source.runtime.databaseHandle()
  const freeze = new SyncRawSnapshotFreeze(database)
  const bundleId = 'snapshot:' + session.genesisBaselineId
  if (freeze.discarding(session.crossDbCutId)) {
    discardRejectedSource(store, freeze, restoreGenesis(run, session))
  }
  const staged = store.find(bundleId)
  if (staged?.state === 'VERIFIED') {
    return { fixed: restoreGenesis(run, session), freeze }
  }
  if (staged?.state === 'FROZEN' || freeze.complete(session.crossDbCutId)) {
    const fixed = restoreGenesis(run, session)
    source.runtime.writeTransaction(() => freezeObservations(source, store, { ...fixed, previous: freeze }))
    return { fixed, freeze }
  }
  if (staged || source.runtime.snapshots.findSnapshotBundle(bundleId) || session.stage === 'ACTIVE') {
    throw new Error('SNAPSHOT_JOB_CONFLICT: missing original frozen capture')
  }
  backfill(source, run)
  await prepareGenesisArticleBlobs({ database, state: new DesktopSyncBlobStateService(database), blobs: source.localBlobStore,
    accountId: run.localAccountId, space: run.syncSpaceId, now: run.now })
  snapshotCheckpoint()
  // 大批量签名在 raw 写锁之外完成，预算必须包含实际构建出的日志；锁内只收尾其间新增的 Dot。
  signGenesisOperations(source, run.syncSpaceId, run.now)
  store.lifecycle.budget.capture(bundleId)
  const fixed = snapshotTracePhase('capture.raw', () => source.runtime.writeTransaction(() => {
    const view = captureGenesis(source, run, session)
    source.coordinator.withGenesisBarrier(run.localAccountId, () => {
      freezeObservations(source, store, view)
      freeze.capture(view.cut.crossDbCutId)
    })
    return view
  }))
  return { fixed, freeze }
}

/** 先删私有索引再回收 raw。回收完成前 DISCARDING 始终持久化，重启不得误用半份来源。 */
function discardRejectedSource(store: SyncPagedSnapshotStore, freeze: SyncRawSnapshotFreeze, fixed: FixedGenesis): void {
  store.discardCapture(fixed.bundleId)
  freeze.retire(fixed.cut.crossDbCutId)
}

/** 只有确定性的配置错误才能作废尚未发布的私有输入。恢复实际操作日志不依赖这些派生记录。 */
function rejectConfiguration(source: CaptureSources, store: SyncPagedSnapshotStore,
  prepared: { fixed: FixedGenesis; freeze: SyncRawSnapshotFreeze }): void {
  const { fixed, freeze } = prepared
  const staged = store.find(fixed.bundleId)
  if (staged?.state !== 'CAPTURING' || staged.syncSpaceId !== fixed.cut.syncSpaceId || source.runtime.snapshots.findSnapshotBundle(fixed.bundleId)) return
  freeze.reject(fixed.cut.crossDbCutId)
  discardRejectedSource(store, freeze, fixed)
}

/** 重启后只接纳原切点的已签清单；不能用同名目录或被替换的远端根激活本机账户。 */
function verifiedCapture(source: CaptureSources, store: SyncPagedSnapshotStore, fixed: FixedGenesis) {
  const { cut, bundleId } = fixed
  const stored = store.find(bundleId)
  if (stored?.state !== 'VERIFIED' || stored.syncSpaceId !== cut.syncSpaceId) throw new Error('SNAPSHOT_INCOMPATIBLE: no verified paged Snapshot')
  const manifest = JSON.parse(stored.manifestJson) as SyncPagedSnapshotManifest
  if (manifest.snapshotBundleId !== bundleId || manifest.sourceSnapshotBundleId !== bundleId ||
      manifest.genesisBaselineId !== cut.genesisBaselineId || manifest.crossDbCutId !== cut.crossDbCutId ||
      manifest.authorDeviceId !== genesisAuthor(source, cut.syncSpaceId) || manifest.syncSpaceId !== cut.syncSpaceId ||
      stableJson(manifest.coverage) !== stableJson(cut.laneFrontiers)) throw new Error('SNAPSHOT_CONFLICT: original Genesis cut changed')
  verifyPagedSnapshotManifest(manifest, source.signingKeys.publicKeySpkiBase64(manifest.authorDeviceId))
  store.verifyAndPublish(manifest, fixed.now)
  return manifest
}

/** Worker 抛出的异常跨线程后可能只保留 message，不使用本地 Error 原型判断。 */
function configurationRefused(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('message' in error)) return false
  return typeof error.message === 'string' && /^(CREDENTIAL_REQUIRED|CONFIG_INVALID):/.test(error.message)
}

/** 私有记录转换与生成签名页各有真实持久断点；重启只执行尚未完成的阶段。 */
async function publishFrozenPages(source: CaptureSources, paged: PagedGenesisDependencies,
  prepared: { fixed: FixedGenesis; freeze: SyncRawSnapshotFreeze }) {
  const { fixed } = prepared
  const { store, convertCapture } = paged
  const { bundleId, now } = fixed
  const staged = store.find(bundleId)
  if (staged?.state === 'VERIFIED') return verifiedCapture(source, store, fixed)
  if (staged?.state !== 'FROZEN') {
    if (!convertCapture) throw new Error('SNAPSHOT_WORKER_REQUIRED: fixed-source conversion is not configured')
    try {
      await convertCapture(fixed)
    } catch (error) {
      // 只有确定性配置拒绝需要用户修正后另取切点。普通故障和取消保留固定来源及其签名日志。
      if (configurationRefused(error)) rejectConfiguration(source, store, prepared)
      throw error
    }
  }
  requireFrozenFrontiers(store, fixed)
  const publication = await buildFrozenSnapshotPages({ database: source.runtime.databaseHandle(), bundle: bundleId, now,
    blobRoot: source.localBlobStore?.getRoot(), frontiers: frontiers(fixed), createManifest: lanes => signPages(source, fixed, lanes) },
    paged.pageWorkerUrl)
  store.acceptPublication(publication)
  return publication.manifest
}

/** 只有真实 Worker 完成验证才写入覆盖；回收失败仍可用原 VERIFIED 继续，不会重新生成快照。 */
export async function captureFrozen(source: CaptureSources, input: Capture, paged: PagedGenesisDependencies): Promise<FixedGenesis> {
  const { fixed, freeze } = await freezeSource(source, input, paged.store)
  const manifest = await publishFrozenPages(source, paged, { fixed, freeze })
  snapshotCheckpoint()
  if (input.session.stage !== 'ACTIVE') {
    source.runtime.writeTransaction(() => publishGenesis(source, fixed, catalog(fixed, manifest.rootHash)))
  }
  const budget = paged.store.lifecycle.budget
  freeze.retire(fixed.cut.crossDbCutId)
  if (budget.reserved(fixed.bundleId)) budget.sourceRetired(fixed.bundleId)
  return fixed
}
