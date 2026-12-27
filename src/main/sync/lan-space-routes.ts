import type { ServerResponse } from 'node:http'
import { SYNC_COMPATIBILITY_VERSION, SYNC_PROTOCOL_VERSION, type SyncAuthProtocolObject,
  type SyncOperationEnvelope, type SyncRange } from '../../shared/sync-protocol'
import { requireSyncCompatibility } from './sync-compatibility'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import { LAN_BATCH_SIZE, receiveLanOperations } from './lan-operation-receiver'
import { readLanRelay } from './lan-operation-relay'
import { recordLanCoverage } from './lan-coverage'
import type { LanBlobRoutes } from './lan-blob-routes'
import { snapshotRoute, type LanSnapshots } from './lan-snapshot-routes'
import type { LanSpaceRequest } from './lan-peer-auth'
import { LanFailure, parseBody, type LanReply } from './lan-http'

/** 会话协商建议的 Blob 块大小，区别于传输层可接受的请求上限。 */
const LAN_CHUNK_BYTES = 1024 * 1024

export interface SpaceServices extends LanSnapshots {
  readonly signer: DesktopSyncOperationSigner
  readonly apply: SyncApplyCoordinator
  readonly blobs: LanBlobRoutes
}

/** 保留原协商字段和顺序，只有可用的后台安装器才声明异步提交能力。 */
export function lanCapabilities(jobs: boolean) {
  const lanes = ['CORE_META', 'AUTH', 'LIBRARY', 'ARTICLE_STATE', 'CONFIG', 'AI_HISTORY']
  return {
    syncCompatibilityVersion: SYNC_COMPATIBILITY_VERSION,
    protocolVersion: SYNC_PROTOCOL_VERSION,
    protocolVersions: [SYNC_PROTOCOL_VERSION],
    replicationLanes: lanes,
    supportedReplicationLanes: [...lanes],
    snapshotClasses: ['WORKING', 'GC_BASELINE', 'BOOTSTRAP_RECOVERY'],
    blobTransfer: true,
    maxOperationBatch: LAN_BATCH_SIZE,
    maxBlobChunkBytes: LAN_CHUNK_BYTES,
    supportsRangeResume: true,
    streamingSnapshots: true,
    pagedSnapshots: true,
    snapshotCommitJobsV1: jobs,
    snapshotJobCancelV1: jobs,
    blobRangeRequests: true,
    authStabilityCheckpoints: true,
    blobUploadReservations: true
  }
}

/** 仅接收已通过 TLS、版本、签名与防重放的请求。返回 void 表示文件流独占响应。 */
export function routeSpace(services: SpaceServices, input: LanSpaceRequest, response: ServerResponse): LanReply | Promise<LanReply> | void {
  const { method, segments } = input
  switch (segments[3]) {
    case 'snapshots': return snapshotRoute(services, input)
    case 'blobs': return services.blobs.route(input, response)
    case 'auth': return authLedger(services, input)
    case 'operations':
      if (method === 'POST') return ingestOperations(services, input)
      break
    case 'session':
      if (method === 'POST') return negotiate(services, input)
      break
    case 'coverage':
      if (method === 'POST') return recordLanCoverage(services.runtime.databaseHandle(), input)
      break
  }
  return relayPage(services, input)
}

/** 双向协商时 local 和 remote 以发起方为准。 */
function negotiate(services: SpaceServices, input: LanSpaceRequest): LanReply {
  requireSyncCompatibility(parseBody<{ syncCompatibilityVersion?: unknown }>(input.body).syncCompatibilityVersion)
  return { status: 200, body: {
    syncSpaceId: input.syncSpaceId, localDeviceId: input.remoteDeviceId, remoteDeviceId: input.localDeviceId,
    capabilities: lanCapabilities(services.snapshotInstaller?.snapshotJobs != null)
  } }
}

/** 公告与取页共用同一事务内的可见性；取页未声明区间时只返回覆盖信息。 */
function relayPage({ runtime, state, policy }: SpaceServices, input: LanSpaceRequest): LanReply {
  const route = input.segments[3]
  if (input.method !== 'GET' || (route !== 'state' && route !== 'operations')) {
    throw new LanFailure(404, 'NOT_FOUND', 'Unknown endpoint')
  }
  const raw = input.url.searchParams.get('ranges')
  const ranges: SyncRange[] | undefined = route === 'operations' ? JSON.parse(raw || '[]') : undefined
  return readLanRelay(runtime, state, { space: input.syncSpaceId, policy, ranges })
}

/** 批量上限与协商一致。接收回执只使用本端持有前缀，不复用公告中的可转发范围。 */
function ingestOperations(services: SpaceServices, { body, syncSpaceId }: LanSpaceRequest): LanReply {
  const { operations } = parseBody<{ operations?: SyncOperationEnvelope[] }>(body)
  if (!Array.isArray(operations)) throw new LanFailure(400, 'INVALID_OPERATIONS', 'Expected an operations array')
  if (operations.length > LAN_BATCH_SIZE) {
    throw new LanFailure(413, 'PAYLOAD_TOO_LARGE',
      `Operation batch exceeds maximum allowed limit of ${LAN_BATCH_SIZE} (received: ${operations.length})`)
  }
  const batch = { space: syncSpaceId, policy: services.policy.read(syncSpaceId), operations }
  return { status: 200, body: receiveLanOperations(batch, services) }
}

/** 兼容单条和批量 AUTH 对象；响应始终来自追加后的真实账本。 */
function authLedger({ runtime, ledger }: SpaceServices, input: LanSpaceRequest): LanReply {
  const { method, syncSpaceId, segments } = input
  if (segments[4] !== 'ledger' || (method !== 'GET' && method !== 'POST')) {
    throw new LanFailure(404, 'NOT_FOUND', 'Unknown endpoint')
  }
  if (method === 'POST') {
    const body = parseBody<{ objects?: SyncAuthProtocolObject[]; object?: SyncAuthProtocolObject }>(input.body)
    ledger.append(syncSpaceId, Array.isArray(body.objects) ? body.objects : body.object ? [body.object] : [])
  }
  const objects = runtime.listAuthObjects(syncSpaceId)
  const latest = objects.at(-1)
  return { status: 200, body: { objects, authEpoch: latest?.authEpoch ?? 0, ownerDeviceId: latest?.ownerDeviceId ?? null } }
}
