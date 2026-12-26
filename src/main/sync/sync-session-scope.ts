import { lanDeviceId } from './sync-lan-endpoint'
import {
  SYNC_PROTOCOL_VERSION, type SyncCoverage, type SyncEndpointSession, type SyncPeerCapabilities,
  type SyncPolicyByLane, type SyncSessionNegotiation, type SyncStateVectorResponse
} from '../../shared/sync-protocol'
import { SYNC_REPLICATION_LANES, type SyncReplicationLane } from '../../shared/sync-runtime'
import { requireSyncCompatibility } from './sync-compatibility'
import type { SyncSessionRunOptions } from './sync-session-progress'

/** 两端都必须支持身份和核心元数据。 */
const REQUIRED = ['CORE_META', 'AUTH'] as const
/** 端点未额外收窄时的本地日志批量。 */
const DEFAULT_OPERATIONS = 500
/** 单阶段的批次预算。 */
const DEFAULT_BATCHES = 20
/** 端点给出上限后，单次传输仍不超过本地块预算。 */
const LOCAL_CHUNK_BYTES = 1024 * 1024

export interface RoundLimits {
  readonly maxOperations: number
  readonly maxBatches: number
  readonly maxBlobChunkBytes: number
}

/** 未显式暂停且受支持的域可以交换操作。 */
export function laneIsEnabled(policy: SyncPolicyByLane, lane: string): boolean {
  return policy[lane] !== 'PAUSED' && policy[lane] !== 'UNSUPPORTED' && policy[lane] !== 'LOCAL_PURGE'
}

/** 块和操作批量必须是双方准确表示的正整数。 */
function positive(value: number, message: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(message)
  return value
}

/** 核心域不能通过覆盖配置或对端策略被关闭。 */
function checkCorePolicy(policy: SyncPolicyByLane, message: string): void {
  for (const lane of REQUIRED) {
    if (policy[lane] != null && policy[lane] !== 'ENABLED') throw new Error(message + lane)
  }
}

/** 协商先绑定空间、双端设备和 LAN 兼容号，不把不兼容的 LAN 误当单包服务器。 */
function verifyIdentities(hello: SyncSessionNegotiation, expected: {
  space: string; localDeviceId?: string; endpointId?: string
}): boolean {
  if (hello.syncSpaceId !== expected.space) throw new Error('Sync session negotiated a different Sync Space')
  if (!expected.localDeviceId) throw new Error('Sync Device Identity is not initialized')
  if (hello.localDeviceId !== expected.localDeviceId) throw new Error('Sync session reflected a different local device identity')
  if (!hello.remoteDeviceId || hello.remoteDeviceId === hello.localDeviceId) {
    throw new Error('Sync session negotiated an invalid remote device identity')
  }
  return verifyLan(hello, expected.endpointId)
}

/** LAN 身份必须与端点登记一致，不能因缺少版本或分页能力而切换成旧传输。 */
function verifyLan(hello: SyncSessionNegotiation, endpointId?: string): boolean {
  const device = lanDeviceId(hello.syncSpaceId, endpointId)
  const lan = device !== null
  const version = hello.capabilities.syncCompatibilityVersion
  if (!lan && version == null) return false
  requireSyncCompatibility(version)
  if (hello.capabilities.pagedSnapshots !== true) throw new Error('SNAPSHOT_INCOMPATIBLE: LAN requires paged Snapshot support')
  if (lan && hello.remoteDeviceId !== device) {
    throw new Error('LAN endpoint identity does not match the negotiated remote device')
  }
  return true
}

/** 明确协商批量；不接受声明缺失核心域的端点。 */
function negotiateLimits(caps: SyncPeerCapabilities, maxOperations: number, maxBatches: number): RoundLimits {
  if (!caps.protocolVersions.includes(SYNC_PROTOCOL_VERSION)) throw new Error('Unsupported sync protocol')
  for (const lane of REQUIRED) {
    if (!caps.replicationLanes.includes(lane)) throw new Error('Remote endpoint does not support required Sync core lane: ' + lane)
  }
  return {
    maxOperations: Math.min(maxOperations, positive(caps.maxOperationBatch, 'Invalid remote operation batch limit')),
    maxBlobChunkBytes: Math.min(LOCAL_CHUNK_BYTES, positive(caps.maxBlobChunkBytes, 'Invalid remote Blob chunk limit')),
    maxBatches
  }
}

/** 本轮能力固定；向量只能在授权、发布或回退后由 Scope 整体刷新。 */
export async function negotiate(session: SyncEndpointSession, options: SyncSessionRunOptions, local: {
  space: string; deviceId(): string | undefined; policy: SyncPolicyByLane
}) {
  const policy = { ...local.policy, ...options.localPolicyByLane }
  checkCorePolicy(policy, 'Required Sync core lane cannot be disabled by local policy: ')
  const operations = positive(options.maxOperations ?? DEFAULT_OPERATIONS, 'Invalid sync batch limit')
  const batches = positive(options.maxBatches ?? DEFAULT_BATCHES, 'Invalid sync batch limit')
  await options.onProgress?.({ stage: 'NEGOTIATING' })
  const hello = await session.negotiateProtocolAndCapabilities()
  const paged = verifyIdentities(hello, { space: local.space, localDeviceId: local.deviceId(), endpointId: options.endpointId })
  const limits = negotiateLimits(hello.capabilities, operations, batches)
  return { ...hello, paged, policy, limits }
}

export type Contract = Awaited<ReturnType<typeof negotiate>>

/** 合并双方策略，所有日志和快照共用同一份生效范围。 */
export class SessionScope {
  private vector: SyncStateVectorResponse
  private history = 0

  private constructor(private readonly session: SyncEndpointSession, private readonly contract: Contract,
    state: SyncStateVectorResponse) {
    this.vector = this.combine(state)
  }

  /** 初始向量必须来自已完成 AUTH 交换的对端。 */
  static async read(session: SyncEndpointSession, contract: Contract): Promise<SessionScope> {
    return new SessionScope(session, contract, await session.getRemoteStateVector())
  }

  /** 同一历史的普通向量刷新保留稀疏回执；显式回退或代次变化才使其失效。 */
  async refresh(rewound = false): Promise<void> {
    const next = this.combine(await this.session.getRemoteStateVector())
    const previous = this.vector.serverCursor?.serverEpoch
    const current = next.serverCursor?.serverEpoch
    if (rewound || (previous != null && current != null && previous !== current)) this.history++
    this.vector = next
  }

  /** 协商时已与本地设备身份核对；转发日志的原始作者不一定是当前设备。 */
  get localDeviceId(): string { return this.contract.localDeviceId }

  get historyVersion(): number { return this.history }

  get policy(): SyncPolicyByLane { return this.vector.policyByLane }
  get coverage() { return this.vector.coverage }
  get paused(): string[] { return Object.keys(this.policy).filter(lane => !laneIsEnabled(this.policy, lane)) }

  /** 快照只选取双方理解且未暂停的逻辑域，保持对端协商顺序。 */
  get lanes(): ReadonlySet<SyncReplicationLane> {
    return new Set(this.contract.capabilities.replicationLanes.filter((lane): lane is SyncReplicationLane =>
      SYNC_REPLICATION_LANES.includes(lane as SyncReplicationLane) && laneIsEnabled(this.policy, lane)))
  }

  /** 不以暂停域的远端高水位制造本轮恢复需求。 */
  enabled(coverage: SyncCoverage): SyncCoverage {
    return Object.fromEntries(Object.entries(coverage).filter(([lane]) => laneIsEnabled(this.policy, lane)))
  }

  /** 本地关闭优先，未知能力绝不假装为支持。 */
  private combine(vector: SyncStateVectorResponse): SyncStateVectorResponse {
    const policyByLane = { ...vector.policyByLane }
    checkCorePolicy(policyByLane, 'Remote endpoint disabled required Sync core lane: ')
    for (const [lane, policy] of Object.entries(this.contract.policy)) {
      if (policy !== 'ENABLED') policyByLane[lane] = policy
    }
    for (const lane of SYNC_REPLICATION_LANES) {
      if (!this.contract.capabilities.replicationLanes.includes(lane)) policyByLane[lane] = 'PAUSED'
    }
    return { ...vector, policyByLane }
  }
}
