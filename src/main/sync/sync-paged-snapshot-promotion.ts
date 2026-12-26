import { requirePromotionProof } from './sync-genesis-authority'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { canonicalJson, sha256Hex } from './sync-operation-canonicalizer'
import { snapshotCoverageCommitment } from './sync-snapshot-wire'
import { pagedSnapshotRoot, pagedSnapshotSigningMaterial, reuseSignedScope } from './sync-paged-snapshot-wire'

interface Dependencies {
  runtime: SyncRuntimeRepository
  store: SyncPagedSnapshotStore
  sign(deviceId: string, material: string): string
  publicKey(deviceId: string): string
}
interface Promotion {
  source: SyncPagedSnapshotManifest
  snapshotClass: 'GC_BASELINE' | 'BOOTSTRAP_RECOVERY'
  checkpointId: string
  now: number
}

/** 固定恢复身份可在 OWNER acceptance 之前确定，不依赖后来生成的 checkpoint ID。 */
export function pagedPromotionId(source: SyncPagedSnapshotManifest, snapshotClass: Promotion['snapshotClass']): string {
  return 'snapshot:variant:' + sha256Hex(canonicalJson(JSON.stringify({ sourceSnapshotBundleId: source.snapshotBundleId,
    policyHash: source.policyHash, snapshotClass })))
}

/** 原页复制到新不可变身份，类别、checkpoint 和 coverage commitment 一并重新签署。 */
export function promotePagedSnapshot(deps: Dependencies, input: Promotion): SyncPagedSnapshotManifest {
  if (input.source.snapshotClass !== 'WORKING') throw new Error('REBASE_UNSAFE: promotion requires an immutable WORKING source')
  const bundleId = pagedPromotionId(input.source, input.snapshotClass)
  requirePromotionProof(deps.runtime, { ...input, bundleId })
  const unsigned = { ...input.source, snapshotBundleId: bundleId, snapshotClass: input.snapshotClass,
    authStabilityCheckpoint: input.checkpointId,
    coverageCommitment: input.snapshotClass === 'BOOTSTRAP_RECOVERY' ? snapshotCoverageCommitment(input.source.coverage) : null,
    rootHash: '', authorSignature: '' }
  const rooted = { ...unsigned, rootHash: pagedSnapshotRoot(unsigned) }
  const existing = deps.store.find(bundleId)
  const signed = reuseSignedScope({ rooted, existing, publicKey: deps.publicKey })
  if (signed && existing?.state === 'VERIFIED' && deps.runtime.snapshots.findSnapshotBundle(bundleId)) return signed
  const manifest = signed ?? { ...rooted, authorSignature: deps.sign(rooted.authorDeviceId, pagedSnapshotSigningMaterial(rooted)) }
  const origin = deps.runtime.snapshots.findSnapshotBundle(input.source.sourceSnapshotBundleId)
  if (!origin) throw new Error('SNAPSHOT_INCOMPATIBLE: promotion source has no published bundle')
  // 私有复制先按批完成；即使在登记前中断，也能从已验证的不可变页恢复。
  deps.store.copyScope({ sourceBundleId: input.source.snapshotBundleId, manifest, now: input.now })
  deps.runtime.transaction(() => {
    requirePromotionProof(deps.runtime, { ...input, bundleId })
    deps.runtime.snapshots.upsertSnapshotBundle({ ...origin, snapshotBundleId: bundleId, snapshotClass: input.snapshotClass,
      authStabilityCheckpointId: input.checkpointId, rootHash: manifest.rootHash, policyHash: manifest.policyHash, createdAt: input.now })
  })
  return manifest
}
