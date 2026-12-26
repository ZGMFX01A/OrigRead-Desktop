import { coverageDominates, type SyncAuthProtocolObject, type SyncCoverage, type SyncSnapshotBundleWire,
  type SyncSnapshotStreamManifestWire, type SyncSnapshotShardWire } from '../../shared/sync-protocol'
import type { LegacyEntity } from './sync-legacy-alias-fields'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { canonicalAuthObjectContent } from './sync-auth-wire'
import { SnapshotCorruptedError, SyncRebaseUnsafeError, type InstallRepositories } from './sync-snapshot-install-model'
import { legacyLanes } from './sync-snapshot-selection'
import {
  assertSnapshotIntegrity,
  assertSnapshotStreamIntegrity,
  snapshotBundleFromStreamManifest,
  snapshotCoverageCommitment,
  verifySnapshotSignature,
  verifySnapshotStreamSignature
} from './sync-snapshot-wire'

type Input = SyncSnapshotBundleWire | SyncSnapshotStreamManifestWire

/** 设备公钥仍可能留在本机；必须同时存在当前有效的 OWNER 或成员授权。 */
export function activeSnapshotAuthor(deps: InstallRepositories, space: string, device: string) {
  const author = deps.state.findPeer(space, device)
  if (author?.status !== 'ACTIVE' || !deps.runtime.findActiveGrant(space, device)) return null
  return author
}

/** 旧快照沿用本机账本的活跃设备公钥，不接受载荷自行提供的公钥。 */
function legacyAuthor(deps: InstallRepositories, bundle: Input): string {
  if (!bundle.snapshotBundleId || !bundle.syncSpaceId) {
    const kind = 'shards' in bundle ? 'bundle' : 'stream manifest'
    throw new SnapshotCorruptedError('Invalid snapshot ' + kind + ': missing bundleId or syncSpaceId')
  }
  if (!bundle.rootHash || !bundle.policyHash) {
    throw new SyncRebaseUnsafeError('Cannot rebase onto snapshot with empty rootHash or policyHash')
  }
  if (!bundle.authorDeviceId || !bundle.authorSignature) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: snapshot author signature is missing')
  }
  const author = activeSnapshotAuthor(deps, bundle.syncSpaceId, bundle.authorDeviceId)
  if (!author) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: snapshot author is not active in the AUTH ledger')
  }
  return author.publicKeySpkiBase64
}

/** 只把协议校验器报告的损坏归入 CORRUPTED，保留其他版本或能力拒绝。 */
function integrity(check: () => void): void {
  try {
    check()
  } catch (error) {
    // 旧 wire 校验器通过错误前缀区分内容损坏与协议不兼容。
    if (error instanceof Error && error.message.includes('CORRUPTED')) throw new SnapshotCorruptedError(error.message)
    throw new SyncRebaseUnsafeError(error instanceof Error ? error.message : String(error))
  }
}

/** 整包直接按原字段验签，不能重建会补齐可选字段的流式 manifest。 */
export function trustedBundle(deps: InstallRepositories, bundle: SyncSnapshotBundleWire) {
  const key = legacyAuthor(deps, bundle)
  if (!verifySnapshotSignature(bundle, key)) throw new SnapshotCorruptedError('Snapshot author signature verification failed')
  requireLegacyProof(deps.runtime, bundle)
  const lanes = legacyLanes(bundle.shards.map(shard => shard.replicationLaneId))
  integrity(() => assertSnapshotIntegrity(bundle))
  const shards = new Map(bundle.shards.map(shard => [shard.replicationLaneId, shard]))
  return { bundle, lanes, load: (lane: string) => shards.get(lane)! }
}

/** 富分片按原描述符顺序验签，不为签名拼装整个业务库。 */
export function trustedStream(deps: InstallRepositories, manifest: SyncSnapshotStreamManifestWire,
  load: (lane: string) => SyncSnapshotShardWire) {
  const key = legacyAuthor(deps, manifest)
  const lanes = legacyLanes(manifest.shardDescriptors.map(row => row.replicationLaneId))
  const bundle = snapshotBundleFromStreamManifest(manifest, [])
  requireLegacyProof(deps.runtime, bundle)
  integrity(() => assertSnapshotStreamIntegrity(manifest, load))
  if (!verifySnapshotStreamSignature(manifest, key, load)) throw new SnapshotCorruptedError('Snapshot author signature verification failed')
  return { bundle, lanes, load }
}

/** 旧恢复包和 GC 基线都必须点名具体的历史检查点。 */
function requireLegacyProof(runtime: SyncRuntimeRepository, bundle: SyncSnapshotBundleWire): void {
  if (bundle.snapshotClass === 'GC_BASELINE' && !bundle.authStabilityCheckpoint) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: GC baseline has no AuthStabilityCheckpoint')
  }
  if (bundle.snapshotClass === 'BOOTSTRAP_RECOVERY' &&
    (!bundle.coverageCommitment || !bundle.authStabilityCheckpoint)) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: recovery snapshot proof is incomplete')
  }
  requireStabilityProof(runtime, bundle)
}

/** 校验命名检查点的已接受前缀，不能改用当前最新的授权范围。 */
export function requireStabilityProof(runtime: SyncRuntimeRepository, bundle: SyncSnapshotBundleWire): void {
  if (bundle.snapshotClass !== 'GC_BASELINE' && bundle.snapshotClass !== 'BOOTSTRAP_RECOVERY') return
  const history = runtime.listAuthObjects(bundle.syncSpaceId)
  const checkpoint = history.find((object) => object.objectType === 'AUTH_STABILITY_CHECKPOINT' &&
    object.authObjectId === bundle.authStabilityCheckpoint && object.syncSpaceId === bundle.syncSpaceId)
  if (!checkpoint) {
    throw new SyncRebaseUnsafeError(
      'REBASE_UNSAFE: stable Snapshot has no verified local AuthStabilityCheckpoint'
    )
  }
  const payload = checkpointPayload(checkpoint.payloadJson)
  if (!coverageDominates(payload.acceptedPrefixByActorLane as SyncCoverage, bundle.coverage)) {
    throw new SyncRebaseUnsafeError(
      'REBASE_UNSAFE: Snapshot coverage exceeds the current stable authorization proof'
    )
  }
  if (bundle.snapshotClass === 'BOOTSTRAP_RECOVERY') {
    if (payload.acceptedSnapshotBundleId !== bundle.snapshotBundleId) {
      throw new SyncRebaseUnsafeError(
        'REBASE_UNSAFE: OWNER recovery acceptance does not name this Snapshot'
      )
    }
    if (bundle.coverageCommitment !== snapshotCoverageCommitment(bundle.coverage)) {
      throw new SyncRebaseUnsafeError(
        'REBASE_UNSAFE: recovery Snapshot coverage commitment is invalid'
      )
    }
  }
}

/** 解析 OWNER 证明，未签入接受向量的检查点不能为 GC 或回退背书。 */
function checkpointPayload(json: string): Record<string, unknown> {
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(json) as Record<string, unknown>
  } catch {
    // 错误需明确指向授权检查点，不能解释为空向量。
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: AuthStabilityCheckpoint payload is invalid')
  }
  const accepted = payload.acceptedPrefixByActorLane
  if (!accepted || typeof accepted !== 'object' || Array.isArray(accepted)) {
    throw new SyncRebaseUnsafeError(
      'REBASE_UNSAFE: AuthStabilityCheckpoint accepted coverage is missing'
    )
  }
  return payload
}

/** 旧包的 AUTH 实体必须是唯一的非空账本。 */
export function legacyAuthObjects(entities: LegacyEntity[]): SyncAuthProtocolObject[] {
  const ledgerEntities = entities.filter((entity) => entity.entityType === 'auth_ledger')
  if (ledgerEntities.length !== 1) {
    throw new SnapshotCorruptedError('AUTH Snapshot must contain exactly one auth_ledger entity')
  }
  const rawObjects = ledgerEntities[0]!.fields.objects
  if (!Array.isArray(rawObjects) || rawObjects.length === 0) {
    throw new SnapshotCorruptedError('AUTH Snapshot is missing signed ledger objects')
  }

  const ids = new Set<string>()
  return rawObjects.map((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new SnapshotCorruptedError('AUTH Snapshot contains an invalid protocol object')
    }
    const row = value as SyncAuthProtocolObject
    if (!row.authObjectId || ids.has(row.authObjectId)) {
      throw new SnapshotCorruptedError('AUTH Snapshot contains duplicate or empty authObjectId')
    }
    ids.add(row.authObjectId)
    return row
  })
}

/** 账本与页面批量核对，不让单次查询装载整个空间的授权历史。 */
const AUTH_BATCH_ROWS = 256

/** 两种格式都只能引用本机已验证对象。AUTH 本身不授予快照安装者任何权限。 */
export function requireLedger(runtime: SyncRuntimeRepository, syncSpaceId: string, objects: Iterable<SyncAuthProtocolObject>): void {
  const read = runtime.databaseHandle().prepare(`SELECT auth_object_id,auth_object_json FROM sync_auth_ledger
    WHERE sync_space_id=? AND auth_object_id IN (SELECT value FROM json_each(?))`)
  let root = false
  let pending: SyncAuthProtocolObject[] = []
  for (const snapshot of objects) {
    if (snapshot.syncSpaceId !== syncSpaceId) throw new SnapshotCorruptedError('AUTH Snapshot contains an object from another Sync Space')
    root ||= snapshot.objectType === 'SPACE_ROOT'
    pending.push(snapshot)
    if (pending.length === AUTH_BATCH_ROWS) {
      checkAuthObjects(read, syncSpaceId, pending)
      pending = []
    }
  }
  if (pending.length) checkAuthObjects(read, syncSpaceId, pending)
  if (!root) throw new SnapshotCorruptedError('AUTH Snapshot has no SPACE_ROOT')
}

/** 省略可选字段与显式 null 沿用现有授权签名规范化规则。 */
function checkAuthObjects(read: import('node:sqlite').StatementSync, space: string, rows: readonly SyncAuthProtocolObject[]): void {
  const local = read.all(space, JSON.stringify(rows.map(row => row.authObjectId)))
  const byId = new Map(local.map(row => [String(row.auth_object_id), String(row.auth_object_json)]))
  for (const snapshot of rows) {
    const found = byId.get(snapshot.authObjectId)
    if (!found || canonicalAuthObjectContent(JSON.parse(found)) !== canonicalAuthObjectContent(snapshot)) {
      throw new SyncRebaseUnsafeError('REBASE_UNSAFE: Snapshot AUTH history is not present in the verified local ledger')
    }
  }
}
