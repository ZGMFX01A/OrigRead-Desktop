import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncSnapshotJobs } from './sync-snapshot-jobs'
import { readPagedInstallJournal } from './sync-paged-install-journal'
import { verifyPagedSnapshotManifest } from './sync-paged-snapshot-wire'
import { activeIndexUpgrades, publishReceivedSnapshotInWorker } from './sync-snapshot-publication-executor'
import { canonicalJson } from './sync-operation-canonicalizer'
import { laneIsEnabled } from './sync-session-scope'
import { requireLanMember } from './sync-session-auth'
import type { SyncLocalLanePolicy } from './sync-local-lane-policy'

interface Sources {
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  jobs?: SyncSnapshotJobs
  store?: SyncPagedSnapshotStore
  publicationWorkerUrl?: URL
  policy: SyncLocalLanePolicy
}
interface Round {
  space: string
  now: number
  session?: { account?: number; peer: string; lanes: ReadonlySet<string> }
}

/** 一个空间只允许一个未完成 baseline；有两条记录时不能用更新时间猜测原始输入。 */
function journalBundle(runtime: SyncRuntimeRepository, space: string): string | null {
  const rows = runtime.databaseHandle().prepare(`SELECT target_snapshot_bundle_id FROM sync_recovery_capsule
    WHERE sync_space_id=? AND capsule_id LIKE 'paged-install:%'
    AND reason IN ('SNAPSHOT_INSTALL_STARTED','SNAPSHOT_BASELINE_READY')`).all(space)
  if (rows.length > 1) throw new Error('REBASE_UNSAFE: multiple unfinished paged installs')
  return rows.length ? String(rows[0]!.target_snapshot_bundle_id) : null
}

/** 老版本没有 Worker 控制行；窗口和全局聊天查询之前，根据真实业务断点恢复持久可见性隔离。 */
export function isolateInterruptedInstalls(runtime: SyncRuntimeRepository, jobs: SyncSnapshotJobs, store: SyncPagedSnapshotStore) {
  const spaces = new Set<string>()
  const unbound = new Set<string>()
  const rows = runtime.databaseHandle().prepare(`SELECT sync_space_id,recovery_state_json FROM sync_recovery_capsule
    WHERE capsule_id LIKE 'paged-install:%' AND reason IN ('SNAPSHOT_INSTALL_STARTED','SNAPSHOT_BASELINE_READY')`).all()
  for (const row of rows) {
    const space = String(row.sync_space_id)
    const account = runtime.findBindingBySpace(space)?.localAccountId
    // 删除账户可能留下旧 capsule，原样保留供排查；不绑定当前窗口，也不能阻断其他账户建立围栏。
    if (account == null) {
      unbound.add(space)
      continue
    }
    const state = JSON.parse(String(row.recovery_state_json)) as { rootHash: string; installedLanes: string[] }
    if (jobs.isolateJournal({ space, account, root: state.rootHash, scope: [...state.installedLanes].sort().join(',') })) spaces.add(space)
  }
  // 尚未写业务断点或已提交 READY 时，控制库仍可能保留上次中断的安装。
  for (const space of jobs.restartedSpaces()) {
    if (runtime.findBindingBySpace(space)) spaces.add(space)
    else unbound.add(space)
  }
  // 独立导出和暂停合并没有安装记录。已显式暂停的安装仍由下一次会话恢复，不能借升级自动续装。
  for (const { space } of store.interruptedUpgrades()) {
    if (!runtime.findBindingBySpace(space)) unbound.add(space)
    else if (!jobs.pending(space)) spaces.add(space)
  }
  return { spaces, unbound }
}

/** 缺少传输 stage 不代表来自本机。旧版仅允许本机签名且确有原始 Genesis 切点的视图。 */
function requireLocalOrigin(runtime: SyncRuntimeRepository, manifest: SyncPagedSnapshotManifest): void {
  const source = runtime.snapshots.findSnapshotBundle(manifest.sourceSnapshotBundleId)
  const cut = runtime.databaseHandle().prepare(`SELECT 1 FROM sync_genesis_session
    WHERE sync_space_id=? AND genesis_baseline_id=? AND cross_db_cut_id=?`)
    .get(manifest.syncSpaceId, manifest.genesisBaselineId, manifest.crossDbCutId)
  if (!cut || source?.syncSpaceId !== manifest.syncSpaceId || source.genesisBaselineId !== manifest.genesisBaselineId ||
    manifest.authorDeviceId !== runtime.findDeviceIdentity()?.deviceId) {
    throw new Error('SNAPSHOT_JOB_CONFLICT: original transport source missing')
  }
}

/** 旧同步提交没有控制作业，必须以真实接收 stage 识别 peer；本地 Worker 使用原有 local:账户 标识。 */
function originalPeer(sources: Sources, round: Round, input: {
  manifest: SyncPagedSnapshotManifest; account: number; peer?: string
}): string {
  const { runtime, state } = sources
  const { manifest, account } = input
  const stage = runtime.snapshots.findSnapshotStreamStage(round.space, manifest.snapshotBundleId)
  const local = 'local:' + account
  if (input.peer === local) return local
  const peer = input.peer ?? stage?.transportPeerDeviceId
  if (peer == null) {
    requireLocalOrigin(runtime, manifest)
    return local
  }
  if (round.session && round.session.peer !== peer) throw new Error('SNAPSHOT_JOB_CONFLICT: install belongs to another transport peer')
  if (stage?.transportPeerDeviceId !== peer || canonicalJson(stage.manifestJson) !== canonicalJson(JSON.stringify(manifest))) {
    throw new Error('SNAPSHOT_JOB_CONFLICT: original transport stage changed')
  }
  requireLanMember({ runtime, state }, round.space, peer)
  return peer
}

/** 非 VERIFIED 只可能是尚未写业务的接收作业；已有业务断点必须仍持有完整的原清单。 */
function originalManifest(store: SyncPagedSnapshotStore, round: Round, input: {
  bundle: string; started: boolean; policy: SyncLocalLanePolicy
}): SyncPagedSnapshotManifest {
  const stored = store.find(input.bundle)
  const allowed = input.started ? ['VERIFIED'] : ['RECEIVING', 'INDEXING', 'VERIFIED']
  if (!stored || stored.syncSpaceId !== round.space || !allowed.includes(stored.state)) {
    throw new Error('REBASE_UNSAFE: unfinished paged Snapshot missing')
  }
  const manifest = JSON.parse(stored.manifestJson) as SyncPagedSnapshotManifest
  if (manifest.snapshotBundleId !== input.bundle || manifest.syncSpaceId !== round.space) {
    throw new Error('SNAPSHOT_JOB_CONFLICT: persisted install manifest changed')
  }
  requireAllowedLanes(manifest, round, input.policy)
  return manifest
}

/** 旧作业允许原范围是协商范围的子集，但不得恢复已暂停的域。 */
function requireAllowedLanes(manifest: SyncPagedSnapshotManifest, round: Round, local: SyncLocalLanePolicy): void {
  const policy = local.read(round.space)
  for (const { replicationLaneId: lane } of manifest.lanes) {
    if (!laneIsEnabled(policy, lane) || (round.session && !round.session.lanes.has(lane))) {
      throw new Error('LANE_POLICY_BLOCKED: cannot resume a paused install lane')
    }
  }
}

/** 等待 Worker 时设备、授权或账户可能变化。加入者不能继承其他端点的访问权限。 */
function requireUpgradeAuthority(sources: Sources, round: Round, manifest: SyncPagedSnapshotManifest): void {
  const { runtime, state } = sources
  boundAccount(runtime, round)
  if (round.session) requireLanMember({ runtime, state }, round.space, round.session.peer)
  const author = state.findPeer(round.space, manifest.authorDeviceId)
  if (author?.status !== 'ACTIVE' || !runtime.findActiveGrant(round.space, manifest.authorDeviceId)) {
    throw new Error('AUTH_REVOKED: Snapshot upgrade author is no longer authorized')
  }
  verifyPagedSnapshotManifest(manifest, author.publicKeySpkiBase64)
}

/** 已发布根的派生索引先恢复，再让原安装或合并 owner 读它。活跃写入者清掉断点后仍须等它退出。 */
async function resumeIndexUpgrades(sources: Sources, round: Round): Promise<void> {
  const { store, jobs, runtime } = sources
  if (!store) return
  const database = runtime.databaseHandle()
  const upgrades = new Map(activeIndexUpgrades(database, round.space).map(view => [view.snapshotBundleId, view]))
  for (const { bundle, space } of store.interruptedUpgrades(round.space)) {
    if (!upgrades.has(bundle)) upgrades.set(bundle, store.upgradeManifest(bundle, space))
  }
  if (!upgrades.size) return
  const owner = jobs?.spaceOwner.pending(round.space)
  if (owner && ['RUNNING', 'CANCELLING'].includes(owner.state)) {
    throw new Error('SNAPSHOT_JOB_BUSY: original Snapshot executor is still running')
  }
  for (const manifest of upgrades.values()) {
    requireUpgradeAuthority(sources, round, manifest)
    await publishReceivedSnapshotInWorker({ database, store, manifest, now: round.now, workerUrl: sources.publicationWorkerUrl })
    requireUpgradeAuthority(sources, round, manifest)
  }
}

/** 重启和已授权会话只解析原始输入；验签、恢复实体批次、尾部和解除围栏统一由正式作业完成。 */
export async function resumePagedInstall(sources: Sources, round: Round): Promise<void> {
  const { runtime, jobs, store } = sources
  await resumeIndexUpgrades(sources, round)
  const journal = journalBundle(runtime, round.space)
  const pending = jobs?.pending(round.space)
  const bundle = pending?.bundle ?? journal
  if (!bundle) return requireNoFence(jobs, round.space)
  if (journal && journal !== bundle) throw new Error('SNAPSHOT_JOB_CONFLICT: install journal and job disagree')
  if (!jobs || !store) throw new Error('SNAPSHOT_WORKER_REQUIRED: unfinished paged installer is unavailable')
  const account = boundAccount(runtime, round)
  const manifest = originalManifest(store, round, { bundle, started: !!journal || jobs.isInstalling(round.space), policy: sources.policy })
  if (journal && !readPagedInstallJournal(runtime.databaseHandle(), manifest)) throw new Error('SNAPSHOT_JOB_CONFLICT: install journal identity changed')
  const peer = originalPeer(sources, round, { manifest, account, peer: pending?.peer })
  await jobs.install({ space: round.space, peer, account, manifest, now: round.now })
}

/** 使用空间的真实本地绑定，不能把当前窗口切换到的账户当成旧作业账户。 */
function boundAccount(runtime: SyncRuntimeRepository, round: Round): number {
  const account = runtime.findBindingBySpace(round.space)?.localAccountId
  if (account == null || (round.session?.account != null && account !== round.session.account)) {
    throw new Error('SPACE_MISMATCH: unfinished paged install account changed')
  }
  return account
}

/** 无业务断点也无控制任务时，残留围栏不能被静默当成已完成。 */
function requireNoFence(jobs: SyncSnapshotJobs | undefined, space: string): void {
  if (jobs?.isInstalling(space)) throw new Error('SNAPSHOT_JOB_CONFLICT: orphan install fence')
}
