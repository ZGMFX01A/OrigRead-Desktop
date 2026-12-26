import type { SyncAuthProtocolObject } from '../../shared/sync-protocol'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import type { DesktopAuthLedgerService } from './sync-auth-ledger'
import type { SyncLocalLanePolicy } from './sync-local-lane-policy'
import { canonicalJson } from './sync-operation-canonicalizer'
import { handlePagedSnapshotRoute } from './sync-paged-snapshot-routes'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import { LanFailure, parseBody, type LanReply } from './lan-http'
import type { LanSpaceRequest } from './lan-peer-auth'

export interface LanSnapshots {
  readonly runtime: SyncRuntimeRepository
  readonly state: SyncStateRepository
  readonly ledger: DesktopAuthLedgerService
  readonly genesis?: DesktopGenesisSnapshotService
  readonly snapshotInstaller?: DesktopSnapshotInstallService
  readonly policy: SyncLocalLanePolicy
  readonly localAccountId: () => number
  readonly changed?: (space: string) => void
}

/** LAN 兼容协议只允许分页传输。OWNER 接受恢复候选是独立授权，不能借 /accept 安装整包。 */
export async function snapshotRoute(services: LanSnapshots, request: LanSpaceRequest): Promise<LanReply> {
  const action = request.segments[5]
  if (action === 'accept' && request.method === 'POST') return acceptRecovery(services, request)
  if (action !== 'pages') throw new LanFailure(409, 'SNAPSHOT_INCOMPATIBLE', 'LAN requires paged Snapshot routes')
  const { runtime, state, genesis, snapshotInstaller: installer, localAccountId, policy } = services
  if (!genesis || !installer) throw new Error('SNAPSHOT_UNAVAILABLE: paged Snapshot services are not configured')
  const result = await handlePagedSnapshotRoute({
    runtime, state, genesis, installer, localAccountId, policy: space => policy.read(space)
  }, request)
  if (result.status === 200 && request.segments[6] === 'commit') services.changed?.(request.syncSpaceId)
  return result
}

/** 候选和确认必须互相引用，且确认为当前 OWNER 的稳定检查点。 */
function acceptRecovery(services: LanSnapshots, request: LanSpaceRequest): LanReply {
  const { syncSpaceId, segments, body } = request
  const { acceptance } = parseBody<{ acceptance?: SyncAuthProtocolObject }>(body)
  if (!acceptance) throw new LanFailure(400, 'SNAPSHOT_INCOMPATIBLE', 'Recovery acceptance is required')
  const snapshotBundleId = segments[4]!
  const bundle = services.runtime.snapshots.findSnapshotBundle(snapshotBundleId)
  if (!bundle || bundle.syncSpaceId !== syncSpaceId || bundle.snapshotClass !== 'BOOTSTRAP_RECOVERY') {
    throw new LanFailure(409, 'SNAPSHOT_INCOMPATIBLE', 'BOOTSTRAP_RECOVERY Snapshot candidate was not found in this Sync Space')
  }
  if (acceptance.syncSpaceId !== syncSpaceId || acceptance.objectType !== 'AUTH_STABILITY_CHECKPOINT') {
    throw new LanFailure(400, 'SNAPSHOT_INCOMPATIBLE', 'Recovery acceptance must be an AUTH stability checkpoint for this Sync Space')
  }
  if (bundle.authStabilityCheckpointId !== acceptance.authObjectId) {
    throw new LanFailure(409, 'SNAPSHOT_INCOMPATIBLE', 'Recovery Snapshot references a different AUTH checkpoint')
  }
  if (JSON.parse(acceptance.payloadJson).acceptedSnapshotBundleId !== snapshotBundleId) {
    throw new LanFailure(409, 'SNAPSHOT_INCOMPATIBLE', 'OWNER acceptance does not name this Snapshot candidate')
  }
  recordAcceptance(services, acceptance)
  return { status: 200, body: { accepted: true, snapshotBundleId, authStabilityCheckpointId: acceptance.authObjectId } }
}

/** 仅允许重放完全相同的当前检查点；新检查点交由正式账本验签后再核对最终位置。 */
function recordAcceptance({ runtime, ledger }: LanSnapshots, acceptance: SyncAuthProtocolObject): void {
  const { syncSpaceId, authObjectId } = acceptance
  const history = runtime.listAuthObjects(syncSpaceId)
  const owner = history.at(-1)?.ownerDeviceId
  if (!owner || acceptance.authorDeviceId !== owner || acceptance.ownerDeviceId !== owner) {
    throw new LanFailure(403, 'AUTH_FAILED', 'Recovery acceptance is not issued by the current OWNER')
  }
  const existing = history.find(entry => entry.authObjectId === authObjectId)
  if (existing) {
    const same = canonicalJson(JSON.stringify(existing)) === canonicalJson(JSON.stringify(acceptance))
    if (!same || latestCheckpoint(history) !== authObjectId) {
      throw new LanFailure(409, 'SNAPSHOT_INCOMPATIBLE', 'Recovery acceptance is stale or collides with different AUTH content')
    }
    return
  }
  ledger.append(syncSpaceId, [acceptance])
  if (latestCheckpoint(runtime.listAuthObjects(syncSpaceId)) !== authObjectId) {
    throw new LanFailure(409, 'SNAPSHOT_INCOMPATIBLE', 'Recovery acceptance did not become the current AUTH checkpoint')
  }
}

/** 账本末项可能是其他授权事件，只比较最后一个稳定检查点。 */
function latestCheckpoint(history: SyncAuthProtocolObject[]): string | undefined {
  return [...history].reverse().find(entry => entry.objectType === 'AUTH_STABILITY_CHECKPOINT')?.authObjectId
}
