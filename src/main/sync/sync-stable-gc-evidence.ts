import { statSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { coverageDominates, normalizeSyncCoverage, type SyncCoverage } from '../../shared/sync-protocol'
import type { SyncSnapshotBundleRecord } from '../../shared/sync-runtime'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { computeActiveGrant } from './sync-active-grant'
import type { SyncStateRepository } from './sync-state-repository'
import { verifySyncAuthSignature } from './sync-auth-wire'
import { verifySnapshotStreamSignature } from './sync-snapshot-wire'
import { pagedGcCoverage } from './sync-paged-gc-coverage'

export interface StableSources {
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  genesis: DesktopGenesisSnapshotService
  installer: DesktopSnapshotInstallService
  blobs: DesktopSyncLocalBlobStore
}

interface Authority {
  device: string
  key: string
  checkpointId: string
  accepted: SyncCoverage
  revision: number
}

/** 压缩依赖的是可恢复的本地发布，不依赖其他端点在线或回执。 */
export function prepareGc(sources: StableSources, bundle: SyncSnapshotBundleRecord, paged: boolean) {
  const { runtime, genesis, installer, blobs } = sources
  const authority = requireAuthority(sources, bundle)
  const confirm = paged
    ? pagedGcCoverage(bundle, { genesis, installer, device: authority.device, requireBlob: value => requireBlob(blobs, value) })
    : legacyCoverage(sources, bundle, authority)
  // 大文件摘要、签名和历史证明均已在事务外完成，事务内锁定同一发布、身份和权限修订。
  return {
    checkpointId: authority.checkpointId,
    confirm(): SyncCoverage {
      if (!isDeepStrictEqual(runtime.snapshots.findSnapshotBundle(bundle.snapshotBundleId), bundle) ||
          runtime.findDeviceIdentity()?.deviceId !== authority.device ||
          revision(runtime, bundle.syncSpaceId) !== authority.revision) {
        throw new Error('REVALIDATION_REQUIRED: GC authority or published bundle changed')
      }
      requireBinding(runtime, bundle)
      const coverage = normalizeSyncCoverage(confirm())
      if (!coverageDominates(authority.accepted, coverage)) throw new Error('GC baseline exceeds stable authorized coverage')
      return coverage
    }
  }
}

/** 身份、绑定、成员、授权、隔离和 lane 政策的变更与修订号在同一事务提交。 */
function revision(runtime: SyncRuntimeRepository, space: string): number {
  const row = runtime.databaseHandle().prepare('SELECT revision FROM sync_snapshot_authority_revision WHERE space=?').get(space)
  return Number(row?.revision ?? 0)
}

/** 未完成的 Genesis 或来自其他空间的目录条目不能成为本机压缩依据。 */
function requireBinding(runtime: SyncRuntimeRepository, bundle: SyncSnapshotBundleRecord): void {
  const binding = runtime.findBindingBySpace(bundle.syncSpaceId)
  const session = runtime.snapshots.findGenesisSession(bundle.genesisSessionId)
  if (binding?.lifecycleState !== 'ACTIVE' || session?.stage !== 'ACTIVE' ||
      session.syncSpaceId !== bundle.syncSpaceId || session.genesisBaselineId !== bundle.genesisBaselineId) {
    throw new Error('REBASE_UNSAFE: GC baseline needs an active local publication')
  }
}

/** 只采纳当前 OWNER 的本机基线和账本中最新有效的稳定证明。 */
function requireAuthority(sources: StableSources, bundle: SyncSnapshotBundleRecord): Authority {
  const { runtime, state } = sources
  const space = bundle.syncSpaceId
  const before = revision(runtime, space)
  requireBinding(runtime, bundle)
  const device = runtime.findDeviceIdentity()?.deviceId
  const history = runtime.listAuthObjects(space)
  if (!device || !computeActiveGrant(history, device)?.isOwner) throw new Error('AUTH_REVOKED: GC requires the local OWNER')
  const peer = state.findPeer(space, device)
  if (peer?.status !== 'ACTIVE') throw new Error('AUTH_REVOKED: local GC author is not active')
  const checkpoint = history.filter(row => row.objectType === 'AUTH_STABILITY_CHECKPOINT').at(-1)
  if (!checkpoint || checkpoint.authObjectId !== bundle.authStabilityCheckpointId || checkpoint.syncSpaceId !== space) {
    throw new Error('GC baseline does not reference the current AuthStabilityCheckpoint')
  }
  const author = state.findPeer(space, checkpoint.authorDeviceId)
  if (!author || !verifySyncAuthSignature(checkpoint, author.publicKeySpkiBase64)) {
    throw new Error('AUTH_FAILED: GC checkpoint signature is invalid')
  }
  const accepted = normalizeSyncCoverage(JSON.parse(checkpoint.payloadJson).acceptedPrefixByActorLane)
  return { device, key: peer.publicKeySpkiBase64, checkpointId: checkpoint.authObjectId, accepted, revision: before }
}

/** 单包与流式共享正式导出器。它先重算已持久化根，再逐分片重算内容承诺；验签同时核对附件索引。 */
function legacyCoverage(sources: StableSources, bundle: SyncSnapshotBundleRecord, authority: Authority): () => SyncCoverage {
  const { genesis, runtime, blobs } = sources
  const { snapshotBundleId } = bundle
  const manifest = genesis.exportStreamManifest(snapshotBundleId)
  if (manifest.rootHash !== bundle.rootHash || manifest.snapshotBundleId !== snapshotBundleId ||
      manifest.authorDeviceId !== authority.device || manifest.syncSpaceId !== bundle.syncSpaceId) {
    throw new Error('SNAPSHOT_CORRUPTED: legacy GC baseline differs from published bundle')
  }
  let required: Record<string, unknown>[] = []
  const valid = verifySnapshotStreamSignature(manifest, authority.key, lane => {
    const shard = genesis.exportStreamShard(snapshotBundleId, lane)
    if (lane === 'AI_HISTORY') required = requiredIndex(shard.blobManifestIndexJson)
    return shard
  })
  if (!valid) throw new Error('SNAPSHOT_CORRUPTED: legacy GC signing proof or shard is invalid')
  for (const item of required) requireBlob(blobs, item)
  return () => {
    if (!isDeepStrictEqual(runtime.snapshots.listSnapshotShardDescriptors(snapshotBundleId), manifest.shardDescriptors)) {
      throw new Error('REVALIDATION_REQUIRED: GC shard descriptors changed')
    }
    return manifest.coverage
  }
}

/** 历史格式省略字段代表没有附件；非数组索引不是有效证明。 */
function requiredIndex(raw: string | null | undefined): Record<string, unknown>[] {
  if (raw == null || !raw.trim()) return []
  const index = JSON.parse(raw)
  if (!Array.isArray(index)) throw new Error('SNAPSHOT_CORRUPTED: invalid AI Blob index')
  return index
}

/** 必需附件以本机当前物理文件的长度和摘要为准，READY 与历史远端回执均不能替代。 */
function requireBlob(store: DesktopSyncLocalBlobStore, value: Record<string, unknown>): void {
  const hash = value.hash
  if (typeof hash !== 'string') throw new Error('SNAPSHOT_CORRUPTED: invalid AI Blob identity')
  const path = store.getBlobPath(hash)
  if (!path || statSync(path).size !== value.totalBytes || !store.verifyFile(hash, path, true)) {
    throw new Error('SNAPSHOT_BODY_CORRUPTED: required AI_HISTORY Blob is missing or changed: ' + hash)
  }
}
