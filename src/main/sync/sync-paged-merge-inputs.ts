import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncSnapshotSpaceOwner } from './sync-snapshot-space-owner'
import { recoveryBundle } from './sync-paged-recovery-merge'
import { pagedSnapshotRoot } from './sync-paged-snapshot-wire'

export interface MergeSession {
  space: string
  account: number
  peer: string
  lanes: ReadonlySet<string>
}

interface Sources {
  runtime: SyncRuntimeRepository
  store: SyncPagedSnapshotStore
  owners: SyncSnapshotSpaceOwner
}

export interface Pair { local: SyncPagedSnapshotManifest; target: SyncPagedSnapshotManifest }

/** 新作业另记传输来源和账户，不能用作者身份代替转发这份签名清单的设备。 */
function ownerIdentity(roots: string, session: MergeSession): string {
  return roots + ':' + JSON.stringify([session.account, session.peer])
}

/** 固定根已承诺策略、作者及清单 ID；先核对目录身份，再由正式 Worker 重验授权、签名与完整索引。 */
export function readInput(store: SyncPagedSnapshotStore, id: string, space: string): SyncPagedSnapshotManifest {
  const stored = store.find(id)
  if (stored?.state !== 'VERIFIED' || stored.syncSpaceId !== space) throw new Error('SNAPSHOT_JOB_CONFLICT: missing merge input')
  const manifest = JSON.parse(stored.manifestJson) as SyncPagedSnapshotManifest
  if (manifest.syncSpaceId !== space || manifest.snapshotBundleId !== id || pagedSnapshotRoot(manifest) !== manifest.rootHash) {
    throw new Error('SNAPSHOT_JOB_CONFLICT: merge input commitment changed')
  }
  return manifest
}

/** 不允许对已暂停的原根再次收窄，也不能扩张为新协商的范围。 */
function requireScope(manifest: SyncPagedSnapshotManifest, session: MergeSession): void {
  const lanes = manifest.lanes.map(lane => lane.replicationLaneId)
  if (manifest.syncSpaceId !== session.space || new Set(lanes).size !== session.lanes.size ||
    lanes.some(lane => !session.lanes.has(lane))) throw new Error('SNAPSHOT_JOB_CONFLICT: merge scope changed')
}

/** 本地输入必须来自本机在此账户发布的 WORKING 视图，而不是对端同空间的另一个已验证根。 */
function requireLocal(runtime: SyncRuntimeRepository, local: SyncPagedSnapshotManifest, session: MergeSession): void {
  const source = runtime.snapshots.findSnapshotBundle(local.sourceSnapshotBundleId)
  if (source?.syncSpaceId !== session.space || runtime.findBinding(session.account)?.syncSpaceId !== session.space ||
      local.authorDeviceId !== runtime.findDeviceIdentity()?.deviceId || local.snapshotClass !== 'WORKING') {
    throw new Error('SNAPSHOT_JOB_CONFLICT: local merge account, origin or author changed')
  }
}

/** 从 owner 原根派生唯一作业键，读取原依赖而非查询当前最新快照。旧 owner 只有两枚根，续领时保持原键。 */
export function pausedMerge(sources: Sources, session: MergeSession): Pair | null {
  const saved = sources.owners.pending(session.space)
  if (!saved?.identity.startsWith('merge:')) return null
  if (['RUNNING', 'CANCELLING'].includes(saved.state)) throw new Error('SNAPSHOT_JOB_BUSY: merge is still running')
  const [, left, right] = saved.identity.split(':')
  if (!left || !right) throw new Error('SNAPSHOT_JOB_CONFLICT: missing merge roots')
  const roots = `merge:${left}:${right}`
  if (saved.identity !== roots && saved.identity !== ownerIdentity(roots, session)) throw new Error('SNAPSHOT_JOB_CONFLICT: merge source changed')
  const job = recoveryBundle(left, right, [...session.lanes])
  const ids = sources.store.lifecycle.inputs(job)
  if (ids.length !== new Set([left, right]).size) throw new Error('SNAPSHOT_JOB_CONFLICT: merge inputs or scope changed')
  const inputs = ids.map(id => {
    const manifest = readInput(sources.store, id, session.space)
    requireScope(manifest, session)
    return manifest
  })
  const local = inputs.find(item => item.rootHash === left)
  const target = inputs.find(item => item.rootHash === right)
  if (!local || !target) throw new Error('SNAPSHOT_JOB_CONFLICT: original merge roots missing')
  requireLocal(sources.runtime, local, session)
  return { local, target }
}

/** 新作业在启动 Worker 前固定输入；重领只读校验原依赖，不能把缺失依赖重新补成另一份输入。 */
export function claimMergeInputs(sources: Sources, session: MergeSession, pair: Pair): string {
  const { local, target } = pair
  const roots = `merge:${local.rootHash}:${target.rootHash}`
  const saved = sources.owners.pending(session.space)
  if (saved) {
    const previous = pausedMerge(sources, session)
    if (previous?.local.rootHash !== local.rootHash || previous.target.rootHash !== target.rootHash) {
      throw new Error('SNAPSHOT_JOB_CONFLICT: resume original merge before changing input')
    }
    return saved.identity
  }
  requireLocal(sources.runtime, local, session)
  requireScope(local, session)
  requireScope(target, session)
  const job = recoveryBundle(local.rootHash, target.rootHash, [...session.lanes])
  sources.store.lifecycle.protectInputs(job, new Set([local.snapshotBundleId, target.snapshotBundleId]))
  return ownerIdentity(roots, session)
}
