import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import { verifyPagedSnapshotManifest } from './sync-paged-snapshot-wire'
import { activeSnapshotAuthor } from './sync-snapshot-install-auth'
import { laneIsEnabled } from './sync-session-scope'
import { pendingPagedInstall, readSnapshotInstallReady, type SnapshotInstallReady } from './sync-snapshot-install-journal'
import { type InstallDependencies, SyncRebaseUnsafeError } from './sync-snapshot-install-model'

/** 只有真正缺失作者证据时才允许旧端点重新取回原签名，撤销和损坏必须原样失败。 */
export class SnapshotAuthorEvidenceRequired extends SyncRebaseUnsafeError {}

export interface ActivationOptions {
  readonly now?: number
  readonly pausedLanes?: string[]
  authorize?(): void
}

/** ID 可以在扩域时复用，必须核对同一空间内的签名根和精确安装范围。 */
function requireReady(deps: InstallDependencies, target: SnapshotInstallReady): SnapshotInstallReady {
  const { syncSpaceId, snapshotBundleId, rootHash, installedLanes } = target
  const ready = readSnapshotInstallReady(deps.database, syncSpaceId)
  const catalog = deps.runtime.snapshots.findSnapshotBundle(snapshotBundleId)
  if (!ready || ready.snapshotBundleId !== snapshotBundleId || ready.rootHash !== rootHash ||
    catalog?.syncSpaceId !== syncSpaceId || catalog.rootHash !== rootHash) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: Snapshot activation no longer matches the installed root')
  }
  if (ready.installedLanes.length !== installedLanes.length || !ready.installedLanes.every(lane => installedLanes.includes(lane))) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: Snapshot activation scope changed')
  }
  return ready
}

/** 旧分页回执没有作者；只能从同一已发布清单恢复，传输设备和调用者传入的作者都不是证明。 */
function originalManifest(deps: InstallDependencies, ready: SnapshotInstallReady): SyncPagedSnapshotManifest {
  const row = deps.database.prepare(`SELECT manifest_json FROM sync_paged_snapshot
    WHERE sync_space_id=? AND snapshot_bundle_id=? AND state='VERIFIED'`).get(ready.syncSpaceId, ready.snapshotBundleId)
  if (!row) throw new SnapshotAuthorEvidenceRequired('REBASE_UNSAFE: original signed Snapshot required for activation')
  const manifest = JSON.parse(String(row.manifest_json)) as SyncPagedSnapshotManifest
  if (manifest.syncSpaceId !== ready.syncSpaceId || manifest.snapshotBundleId !== ready.snapshotBundleId ||
      manifest.rootHash !== ready.rootHash || !ready.installedLanes.every(lane => manifest.lanes.some(row => row.replicationLaneId === lane))) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: verified Snapshot no longer matches the installed root or scope')
  }
  return manifest
}

/** 当前策略优先于先前的协商结果，已暂停域不能通过旧回执重新开放。 */
function authorizeLanes(deps: InstallDependencies, ready: SnapshotInstallReady, paused: string[]): void {
  const { syncSpaceId, installedLanes } = ready
  const local = deps.policy.read(syncSpaceId)
  if (installedLanes.some(lane => paused.includes(lane) || !laneIsEnabled(local, lane))) {
    throw new Error('LANE_POLICY_BLOCKED: installed Snapshot scope is paused')
  }
}

/** 旧 ACTIVE 只确认已完成的状态；STAGING 必须由能核验的原作者和当前授权共同证明。 */
function authorizeAuthor(deps: InstallDependencies, ready: SnapshotInstallReady, input: {
  active: boolean; expected: SnapshotInstallReady
}): void {
  if (!ready.authorDeviceId && input.active) return
  const manifest = ready.authorDeviceId ? undefined : originalManifest(deps, ready)
  const device = ready.authorDeviceId ?? manifest?.authorDeviceId
  if (!device || (input.expected.authorDeviceId && device !== input.expected.authorDeviceId)) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: Snapshot activation author changed')
  }
  const author = activeSnapshotAuthor(deps, ready.syncSpaceId, device)
  if (!author) throw new Error('AUTH_REVOKED: Snapshot author is no longer active')
  if (manifest) verifyPagedSnapshotManifest(manifest, author.publicKeySpkiBase64)
}

/** STARTED 和 REBASE_PREPARE 都不具备发布资格；完成同一根的重复确认不再写绑定。 */
export function activateInstalledSnapshot(deps: InstallDependencies, expected: SnapshotInstallReady,
  input: ActivationOptions & { localAccountId: number }): void {
  const { localAccountId, now = Date.now(), pausedLanes = [] } = input
  const binding = deps.runtime.findBinding(localAccountId)
  if (!binding || binding.syncSpaceId !== expected.syncSpaceId || !['STAGING', 'ACTIVE'].includes(binding.lifecycleState)) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: Snapshot binding is not ready for activation')
  }
  if (pendingPagedInstall(deps.database, binding.syncSpaceId)) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: paged Snapshot installation still in progress')
  }
  const ready = requireReady(deps, expected)
  input.authorize?.()
  const active = binding.lifecycleState === 'ACTIVE'
  authorizeLanes(deps, ready, pausedLanes)
  authorizeAuthor(deps, ready, { active, expected })
  if (active) return
  if (deps.state.listPendingInbox(binding.syncSpaceId, { limit: 1, pausedLanes }).length) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: Snapshot Tail still has unapplied operations')
  }
  deps.runtime.upsertBinding({ ...binding, lifecycleState: 'ACTIVE', genesisSessionId: null, updatedAt: now })
}
