import type { SyncAuthProtocolObject, SyncCoverage, SyncReplicationPolicy, SyncSnapshotBundleWire } from '../../../shared/sync-protocol'
import { coverageDominates, normalizeSyncCoverage } from '../../../shared/sync-protocol'
import { canonicalJson, sha256Hex } from '../sync-operation-canonicalizer'
import { validateSyncAuthProtocolObject, verifySyncAuthSignature } from '../sync-auth-wire'
import { assertSnapshotIntegrity, verifySnapshotSignature } from '../sync-snapshot-wire'
import type { ServerAuthLedger } from './server-auth-ledger'
import { parseAuthPayload, parseCoverage } from './server-auth-policy'
import { SyncServerError } from './server-error'

type SnapshotAuthority = Pick<ServerAuthLedger, 'findMember' | 'authLedger'>

export interface SnapshotRules {
  classes: readonly SyncSnapshotBundleWire['snapshotClass'][]
  policy: Readonly<Record<string, SyncReplicationPolicy>>
  retained(space: string): SyncCoverage
}

/** 完整性、分片与范围校验不访问数据库，避免在持有写锁时重算内容哈希。 */
export function requireManifest(snapshot: SyncSnapshotBundleWire, rules: SnapshotRules): void {
  if (!snapshot.snapshotBundleId.trim() || !snapshot.syncSpaceId.trim() || !snapshot.rootHash.trim() || !snapshot.policyHash.trim()) {
    throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot manifest is missing an identity or commitment')
  }
  if (!rules.classes.includes(snapshot.snapshotClass)) {
    throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Unknown Snapshot class')
  }
  requireShards(snapshot, rules)
  try {
    assertSnapshotIntegrity(snapshot)
  } catch (error) {
    // 完整性失败与版本不兼容沿用不同的 v1 错误码。
    const message = error instanceof Error ? error.message : String(error)
    const code = message.includes('CORRUPTED') ? 'SNAPSHOT_CORRUPTED' : 'SNAPSHOT_INCOMPATIBLE'
    throw new SyncServerError(400, code, message)
  }
}

/** 只允许启用的泳道，每个泳道须有且仅有一个完整分片。 */
function requireShards(snapshot: SyncSnapshotBundleWire, rules: SnapshotRules): void {
  const lanes = new Set<string>()
  for (const shard of snapshot.shards) {
    if (!shard.replicationLaneId || lanes.has(shard.replicationLaneId) || !shard.contentHash?.trim()) {
      throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot shards must have unique lanes and hashes')
    }
    lanes.add(shard.replicationLaneId)

    if (rules.policy[shard.replicationLaneId] !== 'ENABLED' ||
      [shard.frontierJson, shard.entityStateJson, shard.fieldVersionStateJson,
        shard.causalMetadataJson, shard.genesisCoverageJson, shard.deletionGenerationSummaryJson]
        .some((value) => typeof value !== 'string')) {
      throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot requires complete enabled shard payloads')
    }
  }
}

/** 使用服务器已绑定的活跃设备公钥核对完整清单签名。 */
function requireAuthor(snapshot: SyncSnapshotBundleWire, auth: SnapshotAuthority): void {
  if (!snapshot.authorDeviceId || !snapshot.authorSignature) {
    throw new SyncServerError(403, 'AUTH_FAILED', 'Snapshot requires an author signature')
  }
  const authorMember = auth.findMember(snapshot.syncSpaceId, snapshot.authorDeviceId)
  if (!authorMember || authorMember.status !== 'ACTIVE') {
    throw new SyncServerError(403, 'AUTH_FAILED', 'Snapshot author is not an active member')
  }
  if (!verifySnapshotSignature(snapshot, authorMember.publicKeySpkiBase64)) {
    throw new SyncServerError(400, 'SNAPSHOT_CORRUPTED', 'Snapshot author signature verification failed')
  }
}

/** 稳定或恢复基线不能超出当前 OWNER 已签名的稳定前缀。 */
function requireStableCoverage(snapshot: SyncSnapshotBundleWire, auth: SnapshotAuthority, enabled: SyncCoverage): void {
  const ledger = auth.authLedger(snapshot.syncSpaceId)
  if (!snapshot.authStabilityCheckpoint || snapshot.authStabilityCheckpoint !== ledger.authStabilityCheckpointId) {
    throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Stable/Recovery Snapshot must reference the current AuthStabilityCheckpoint')
  }
  const checkpoint = ledger.objects.find(object => object.authObjectId === snapshot.authStabilityCheckpoint)
  if (!checkpoint || checkpoint.objectType !== 'AUTH_STABILITY_CHECKPOINT') {
    throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Referenced AuthStabilityCheckpoint is unavailable')
  }
  const stable = parseCoverage(parseAuthPayload(checkpoint.payloadJson).acceptedPrefixByActorLane)
  if (!coverageDominates(stable, enabled)) {
    throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot coverage exceeds stable authorized history')
  }
}

/** 工作快照和 GC 基线均需真实 retained；只有恢复候选允许日志缺失，且仍须单独晋升。 */
export function snapshotAdmission(snapshot: SyncSnapshotBundleWire, auth: SnapshotAuthority, rules: SnapshotRules) {
  requireAuthor(snapshot, auth)
  const enabled = Object.fromEntries(Object.entries(normalizeSyncCoverage(snapshot.coverage))
    .filter(([lane]) => rules.policy[lane] === 'ENABLED'))
  if (snapshot.snapshotClass !== 'WORKING') requireStableCoverage(snapshot, auth, enabled)
  if (snapshot.snapshotClass === 'BOOTSTRAP_RECOVERY') {
    if (snapshot.coverageCommitment !== sha256Hex(canonicalJson(JSON.stringify(enabled)))) {
      throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Bootstrap recovery coverage commitment is missing or invalid')
    }
    return 'CANDIDATE'
  }
  if (!coverageDominates(rules.retained(snapshot.syncSpaceId), enabled)) {
    const message = snapshot.snapshotClass === 'WORKING'
      ? 'Normal Snapshot coverage exceeds the server retained history'
      : 'GC baseline cannot claim history the server has never retained'
    throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', message)
  }
  return 'ACCEPTED'
}

/** 只有当前 OWNER 签署并明确点名该候选的最新检查点，才能作为恢复接受证明。 */
export function requireRecoveryAcceptance(
  target: { syncSpaceId: string; snapshotBundleId: string },
  acceptance: SyncAuthProtocolObject,
  auth: SnapshotAuthority
): void {
  const { syncSpaceId, snapshotBundleId } = target
  validateSyncAuthProtocolObject(acceptance)
  if (acceptance.syncSpaceId !== syncSpaceId || acceptance.objectType !== 'AUTH_STABILITY_CHECKPOINT') throw new SyncServerError(400, 'SNAPSHOT_INCOMPATIBLE', 'Recovery acceptance must be an AUTH stability checkpoint')
  const ledger = auth.authLedger(syncSpaceId)
  if (acceptance.authorDeviceId !== ledger.ownerDeviceId || acceptance.authObjectId !== ledger.authStabilityCheckpointId) throw new SyncServerError(403, 'AUTH_FAILED', 'Recovery acceptance is not signed by the current owner checkpoint')
  const owner = auth.findMember(syncSpaceId, acceptance.authorDeviceId)
  if (!owner || owner.status !== 'ACTIVE' || !verifySyncAuthSignature(acceptance, owner.publicKeySpkiBase64)) throw new SyncServerError(403, 'AUTH_FAILED', 'Recovery acceptance signature is invalid')
  const payload = parseAuthPayload(acceptance.payloadJson)
  if (payload.acceptedSnapshotBundleId !== snapshotBundleId) throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Owner acceptance does not name this Snapshot candidate')
}
