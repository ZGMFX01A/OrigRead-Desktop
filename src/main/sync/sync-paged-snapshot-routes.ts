import type { SyncPagedSnapshotManifest, SyncSnapshotBytePage } from '../../shared/sync-paged-snapshot'
import { SYNC_REPLICATION_LANES } from '../../shared/sync-runtime'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import { canonicalJson } from './sync-operation-canonicalizer'
import { parseSyncJson } from './sync-strict-json'
import { verifyPagedSnapshotManifest } from './sync-paged-snapshot-wire'
import { pagedMergeRoot } from './sync-paged-export-catalog'
import type { SnapshotJobIdentity } from './sync-snapshot-jobs'

interface Dependencies {
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  genesis: DesktopGenesisSnapshotService
  installer: DesktopSnapshotInstallService
  localAccountId(): number
  policy(syncSpaceId: string): Readonly<Record<string, string>>
}

interface RouteRequest {
  method: string
  segments: readonly string[]
  url: URL
  body: Buffer
  syncSpaceId: string
  remoteDeviceId: string
}

interface RouteResponse { status: number; body: unknown }

/** 该入口仅在 listener 完成 TLS、签名、Space 与兼容号认证后调用。 */
export async function handlePagedSnapshotRoute(dependencies: Dependencies, request: RouteRequest): Promise<RouteResponse> {
  if (request.method === 'GET' && request.segments[4] === 'latest') return latest(dependencies, request)
  const action = request.segments[6]
  if (action === 'job-status' || action === 'job-cancel') return control(dependencies, request)
  const route = request.method + ':' + action
  if (route === 'PUT:manifest') return stageManifest(dependencies, request)
  if (route === 'POST:commit') return commit(dependencies, request)
  if (route === 'GET:status') return pageStatus(dependencies, request)
  if (request.segments[7] && ['GET', 'PUT'].includes(request.method)) return page(dependencies, request)
  throw new Error('REQUEST_ERROR: unknown paged Snapshot route')
}

/** 断点页号只对原始传输方返回，重新确认当前作者和策略。 */
function pageStatus(dependencies: Dependencies, request: RouteRequest): RouteResponse {
  const manifest = staged(dependencies, request)
  requireAuthor(dependencies, manifest)
  requirePolicy(dependencies, manifest)
  return { status: 200, body: dependencies.genesis.pagedSnapshotStore.pageStatus(manifest) }
}

/** 页清单按已协商 lane 读取；暂停域不通过另一个 Snapshot 入口重新公开。 */
function latest(dependencies: Dependencies, request: RouteRequest): RouteResponse {
  const snapshotClass = request.url.searchParams.get('class')
  if (snapshotClass && !['WORKING', 'GC_BASELINE', 'BOOTSTRAP_RECOVERY'].includes(snapshotClass)) throw new Error('REQUEST_ERROR: unknown Snapshot class')
  const requested = request.url.searchParams.get('lanes')?.split(',').filter(Boolean)
  const policy = dependencies.policy(request.syncSpaceId)
  const available: string[] = SYNC_REPLICATION_LANES.filter(lane => enabled(policy, lane))
  const lanes = requested?.length ? requested : available
  if (!lanes.includes('AUTH') || !lanes.includes('CORE_META') || lanes.some(lane => !available.includes(lane))) {
    return { status: 200, body: null }
  }
  const selected = dependencies.genesis.pagedExport.latest({ space: request.syncSpaceId, snapshotClass,
    enabled: available, requested: requested?.length ? requested : undefined })
  if (!selected) return { status: 200, body: null }
  // 拉取没有显式 commit，签名清单与后续每页请求都只续期当前 transport peer 的租约。
  dependencies.genesis.pagedSnapshotStore.lifecycle.pin(selected.snapshotBundleId, request.remoteDeviceId)
  return { status: 200, body: selected }
}

/** 同一 ID 绑定作者清单和 transport peer，续传不得改写来源或固定视图。 */
function stageManifest(dependencies: Dependencies, request: RouteRequest): RouteResponse {
  const manifest = parseSyncJson<SyncPagedSnapshotManifest>(request.body.toString('utf8'))
  requireIdentity(manifest, request)
  requireAuthor(dependencies, manifest)
  requirePolicy(dependencies, manifest)
  const existing = dependencies.runtime.snapshots.findSnapshotStreamStage(request.syncSpaceId, manifest.snapshotBundleId)
  const encoded = canonicalJson(JSON.stringify(manifest))
  if (existing && (existing.transportPeerDeviceId !== request.remoteDeviceId || canonicalJson(existing.manifestJson) !== encoded)) {
    throw new Error('SNAPSHOT_CONFLICT: Snapshot manifest has another transport source')
  }
  // 旧断点若已丢失传输凭据，不允许后来者通过补发清单冒充原始来源。
  if (!existing && dependencies.runtime.databaseHandle().prepare(`SELECT 1 FROM sync_recovery_capsule
    WHERE sync_space_id=? AND target_snapshot_bundle_id=? AND capsule_id LIKE 'paged-install:%'
    AND reason IN ('SNAPSHOT_INSTALL_STARTED','SNAPSHOT_BASELINE_READY')`).get(request.syncSpaceId, manifest.snapshotBundleId)) {
    throw new Error('SNAPSHOT_CONFLICT: unfinished Snapshot has no original transport stage')
  }
  const now = Date.now()
  dependencies.runtime.writeTransaction(() => {
    const store = dependencies.genesis.pagedSnapshotStore
    store.stageTransfer(manifest, request.remoteDeviceId, now)
    store.lifecycle.pin(manifest.snapshotBundleId, request.remoteDeviceId, now)
    dependencies.runtime.snapshots.upsertSnapshotStreamStage({ syncSpaceId: request.syncSpaceId, snapshotBundleId: manifest.snapshotBundleId,
      sourceSnapshotBundleId: manifest.sourceSnapshotBundleId, transportPeerDeviceId: request.remoteDeviceId, manifestJson: encoded,
      state: existing?.state ?? 'RECEIVING', createdAt: existing?.createdAt ?? now, updatedAt: now })
  })
  return { status: 200, body: { accepted: true } }
}

/** 页身份由 URL 与签名索引共同确定，接收顺序不影响持久页面主键。 */
function page(dependencies: Dependencies, request: RouteRequest): RouteResponse {
  const bundleId = request.segments[4]!
  const lane = request.segments[6]!
  const indexText = request.segments[7]!
  if (!/^(0|[1-9][0-9]*)$/.test(indexText)) throw new Error('REQUEST_ERROR: invalid Snapshot page index')
  const pageIndex = Number(indexText)
  if (request.method === 'GET') {
    const body = dependencies.genesis.pagedExport.page({ snapshotBundleId: bundleId, lane, pageIndex }, manifest => {
      if (manifest.syncSpaceId !== request.syncSpaceId) throw new Error('SPACE_MISMATCH: Snapshot is outside requested Space')
      requirePageOrigin(dependencies.runtime, manifest)
      requirePolicy(dependencies, { ...manifest, lanes: manifest.lanes.filter(item => item.replicationLaneId === lane) })
    })
    dependencies.genesis.pagedSnapshotStore.lifecycle.pin(bundleId, request.remoteDeviceId)
    return { status: 200, body }
  }
  const manifest = staged(dependencies, request)
  requireAuthor(dependencies, manifest)
  requirePolicy(dependencies, manifest)
  const value = parseSyncJson<SyncSnapshotBytePage>(request.body.toString('utf8'))
  if (value.replicationLaneId !== lane || value.pageIndex !== pageIndex) throw new Error('SNAPSHOT_CORRUPTED: Snapshot page URL and body disagree')
  dependencies.genesis.pagedSnapshotStore.receivePage(manifest, value)
  return { status: 200, body: { accepted: true, pageIndex } }
}

/** 收窄不会改变原始切点；仅持有清单 ID 不能让未安装的本机合并预览变成对外快照。 */
function requirePageOrigin(runtime: SyncRuntimeRepository, manifest: SyncPagedSnapshotManifest): void {
  const { syncSpaceId, snapshotBundleId, sourceSnapshotBundleId } = manifest
  const origin = runtime.snapshots.findSnapshotBundle(sourceSnapshotBundleId)
  const session = origin && runtime.snapshots.findGenesisSession(origin.genesisSessionId)
  if (session?.stage !== 'ACTIVE' || session.syncSpaceId !== syncSpaceId || origin?.syncSpaceId !== syncSpaceId ||
      origin.genesisBaselineId !== manifest.genesisBaselineId || session.genesisBaselineId !== manifest.genesisBaselineId ||
      session.crossDbCutId !== manifest.crossDbCutId) {
    throw new Error('SNAPSHOT_INCOMPATIBLE: Snapshot source is not exportable')
  }
  const merge = pagedMergeRoot(snapshotBundleId)
  if (merge && !runtime.snapshots.installedMerge(syncSpaceId, merge)) {
    throw new Error('SNAPSHOT_INCOMPATIBLE: merge has no matching installation receipt')
  }
}

/** 提交前再次验证授权/策略及全部页面，错误不允许进入业务安装事务。 */
async function commit(dependencies: Dependencies, request: RouteRequest): Promise<RouteResponse> {
  const manifest = staged(dependencies, request)
  requireAuthor(dependencies, manifest)
  requirePolicy(dependencies, manifest)
  const jobs = dependencies.installer.snapshotJobs
  if (!jobs) throw new Error('SNAPSHOT_WORKER_REQUIRED')
  const stage = dependencies.runtime.snapshots.findSnapshotStreamStage(request.syncSpaceId, manifest.snapshotBundleId)!
  if (!['RECEIVING','COMMITTING','READY'].includes(stage.state)) throw new Error('SNAPSHOT_CONFLICT: invalid Snapshot commit state')
  const account = dependencies.localAccountId()
  if (dependencies.runtime.findBinding(account)?.syncSpaceId !== request.syncSpaceId) throw new Error('SPACE_MISMATCH: Snapshot account changed')
  const submissionId = request.url.searchParams.get('jobs') === 'v1' ? submission(request.body, manifest.rootHash) : undefined
  dependencies.genesis.prepareInstallTail(request.syncSpaceId)
  const input = { space: request.syncSpaceId, peer: request.remoteDeviceId, account, manifest, now: Date.now(), submissionId }
  const status = jobs.submit(input)
  if (status.state !== 'COMPLETED') dependencies.runtime.snapshots.upsertSnapshotStreamStage({ ...stage, state: 'COMMITTING', updatedAt: input.now })
  if (request.url.searchParams.get('jobs') === 'v1') return { status: status.state === 'COMPLETED' ? 200 : 202, body: status }
  // 旧请求只改变等待和响应形状，不能绕过正式执行者、持久围栏或原始 peer。
  const result = await jobs.install(input)
  return { status: 200, body: { accepted: true, snapshotBundleId: result.snapshotBundleId,
    materializedEntities: result.materializedEntities, lifecycleState: 'STAGING' } }
}

/** 控制操作不读取页、Reader/Chat 或业务路由锁，只核对控制库中的认证来源。 */
function control(dependencies: Dependencies, request: RouteRequest): RouteResponse {
  const jobs = dependencies.installer.snapshotJobs
  if (!jobs) throw new Error('SNAPSHOT_WORKER_REQUIRED')
  const input = { space: request.syncSpaceId, peer: request.remoteDeviceId, manifest: { snapshotBundleId: request.segments[4]! } }
  if (request.method === 'GET' && request.segments[6] === 'job-status') return { status: 200, body: jobs.status(input) }
  if (request.method === 'POST' && request.segments[6] === 'job-cancel') return { status: 200, body: jobs.cancel(input, cancellation(request.body)) }
  throw new Error('REQUEST_ERROR: invalid job control method')
}

/** 只有原协议的空对象不携带身份；残缺或重复的字段不允许被当作旧请求。 */
function jobBody(body: Buffer): Record<string, unknown> | null {
  const value = parseSyncJson<Record<string, unknown>>(body.toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('REQUEST_ERROR: invalid job body')
  if (!Object.keys(value).length) return null
  if (Object.keys(value).length !== JOB_IDENTITY_FIELDS) throw new Error('REQUEST_ERROR: invalid job fields')
  return value
}

/** 受理时将原请求标识绑定到执行器，重领、进程重启均不转交给后继。 */
function submission(body: Buffer, root: string): string | undefined {
  const value = jobBody(body)
  if (!value) return
  if (typeof value.submissionId !== 'string' || !SUBMISSION_ID.test(value.submissionId)) {
    throw new Error('REQUEST_ERROR: invalid submission ID')
  }
  if (value.rootHash !== root) throw new Error('SNAPSHOT_JOB_CONFLICT: submitted root changed')
  return value.submissionId
}

/** 取消身份与签名路径中的空间、来源、包共同确定唯一执行器。 */
function cancellation(body: Buffer): SnapshotJobIdentity | null {
  const value = jobBody(body)
  if (!value) return null
  const { rootHash, generation } = value
  if (typeof rootHash !== 'string' || !rootHash.trim() || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0) {
    throw new Error('REQUEST_ERROR: invalid job identity')
  }
  return { rootHash, generation }
}

/** 新版请求包含根及一个操作标识（提交 ID 或执行代次）。 */
const JOB_IDENTITY_FIELDS = 2
/** 两端统一使用标准小写 UUID 表示一次提交。 */
const SUBMISSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

/** 每个页/commit 都必须持有同一已认证来源的清单，不能只靠 bundle ID 访问别人的 stage。 */
function staged(dependencies: Dependencies, request: RouteRequest): SyncPagedSnapshotManifest {
  const stage = dependencies.runtime.snapshots.findSnapshotStreamStage(request.syncSpaceId, request.segments[4]!)
  if (!stage || stage.transportPeerDeviceId !== request.remoteDeviceId) throw new Error('SNAPSHOT_CONFLICT: Snapshot stage has no matching transport source')
  const manifest = JSON.parse(stage.manifestJson) as SyncPagedSnapshotManifest
  requireIdentity(manifest, request)
  dependencies.genesis.pagedSnapshotStore.lifecycle.pin(manifest.snapshotBundleId, request.remoteDeviceId)
  return manifest
}

/** 清单属于 URL 声明的同一个 Space/bundle，避免跨空间安装。 */
function requireIdentity(manifest: SyncPagedSnapshotManifest, request: RouteRequest): void {
  if (manifest.syncSpaceId !== request.syncSpaceId || manifest.snapshotBundleId !== request.segments[4]) throw new Error('SPACE_MISMATCH: paged Snapshot endpoint identity mismatch')
}

/** 作者必须仍有有效签名权限，传输 peer 的授权不能替代原作者的授权。 */
function requireAuthor(dependencies: Dependencies, manifest: SyncPagedSnapshotManifest): void {
  const author = dependencies.state.findPeer(manifest.syncSpaceId, manifest.authorDeviceId)
  if (!author || author.status !== 'ACTIVE' || !dependencies.runtime.findActiveGrant(manifest.syncSpaceId, manifest.authorDeviceId)) {
    throw new Error('AUTH_REVOKED: paged Snapshot author is not authorized')
  }
  verifyPagedSnapshotManifest(manifest, author.publicKeySpkiBase64)
}

/** 政策在请求时重新读取；已预约页面不能绕过后来暂停的 lane。 */
function requirePolicy(dependencies: Dependencies, manifest: SyncPagedSnapshotManifest): void {
  const policy = dependencies.policy(manifest.syncSpaceId)
  if (manifest.lanes.some(lane => !enabled(policy, lane.replicationLaneId))) throw new Error('LANE_POLICY_BLOCKED: Snapshot contains a disabled lane')
}

/** lane 是否参与当前端点同步由现有策略决定，不由快照传输格式决定。 */
function enabled(policy: Readonly<Record<string, string>>, lane: string): boolean { return !['PAUSED','LOCAL_PURGE','UNSUPPORTED'].includes(policy[lane] ?? 'ENABLED') }
