import type { SyncBlobManifest, SyncSnapshotShardWire } from '../../shared/sync-protocol'
import type { SyncBlobReferenceRecord } from './sync-blob-state'
import { SnapshotCorruptedError, type InstallDependencies, type InstallScope, type PagedSource } from './sync-snapshot-install-model'
import { applySnapshotRecords, snapshotInstallOnce } from './sync-snapshot-install-batches'

type BlobOwner = Pick<InstallDependencies, 'database' | 'blobs'>

/** 只恢复引用，字节可用性仍由实际 Blob 存储判断。 */
function addReference(deps: BlobOwner, scope: InstallScope, ref: SyncBlobReferenceRecord): void {
  deps.blobs.addReference(scope.syncSpaceId, ref.replicationLaneId, ref.ownerEntityType, ref.ownerEntitySyncId,
    ref.ownerEntityGeneration, ref.referenceKind, ref.hash, scope.now)
}

/** 引用清理每个域只执行一次；清单、引用各自持有可恢复的稳定键断点。 */
export function installPagedBlobs(deps: BlobOwner, input: InstallScope & PagedSource, lane: string): void {
  const { manifest, store, now } = input
  const filter = { snapshotBundleId: manifest.snapshotBundleId, lane, stableKeyOrder: true }
  const base = { manifest, budget: store.lifecycle.budget }
  snapshotInstallOnce(deps.database, { ...base, name: `blob-clear:${lane}` },
    () => deps.blobs.clearMaterializedLaneReferences(input.syncSpaceId, lane))
  applySnapshotRecords(deps.database, { ...base, name: `blob-manifests:${lane}` }, {
    records: store.records({ ...filter, kind: 'BLOB_MANIFEST' }),
    write(batch) {
      for (const item of batch) deps.blobs.registerManifest(item.value as unknown as SyncBlobManifest, 'BLOB_MISSING', now)
    }
  })
  applySnapshotRecords(deps.database, { ...base, name: `blob-references:${lane}` }, {
    records: store.records({ ...filter, kind: 'BLOB_REFERENCE' }),
    write(batch) {
      for (const item of batch) addReference(deps, input, item.value as unknown as SyncBlobReferenceRecord)
    }
  })
}

/** 兼容缺少可选元数据的旧清单，摘要及长度仍交给 Blob 仓库校验。 */
function legacyManifest(row: Partial<SyncBlobManifest>): SyncBlobManifest {
  return {
    hash: String(row.hash ?? ''),
    totalBytes: Number(row.totalBytes ?? -1),
    mediaType: row.mediaType ?? null,
    compression: row.compression ?? null,
    encryptionInfoJson: row.encryptionInfoJson ?? null,
    availabilityPolicy: row.availabilityPolicy ?? 'LAZY',
    durability: row.durability as SyncBlobManifest['durability'],
    referenceCount: Number(row.referenceCount ?? 0)
  }
}

/** 旧分片未启用正文索引时允许空清单；结构损坏不能按空索引处理。 */
function legacyIndexes(shard: SyncSnapshotShardWire) {
  try {
    const manifests = JSON.parse(shard.blobManifestIndexJson || '[]')
    const references = JSON.parse(shard.blobReferenceIndexJson || '[]')
    if (!Array.isArray(manifests) || !Array.isArray(references)) throw new Error('Blob indexes must be arrays')
    return { manifests: manifests.map(legacyManifest), references: references as SyncBlobReferenceRecord[] }
  } catch (error) {
    // 解析失败必须报告原始分片，而不是开始清理已有引用。
    throw new SnapshotCorruptedError(`Failed to parse Blob indexes for lane ${shard.replicationLaneId}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Operation 引用由日志所有，旧包只能替换当前分片内的实体引用。 */
export function installLegacyBlobs(deps: BlobOwner, scope: InstallScope, shard: SyncSnapshotShardWire): void {
  const { manifests, references } = legacyIndexes(shard)
  const { now, syncSpaceId } = scope
  const lane = shard.replicationLaneId
  const manifestHashes = new Set(manifests.map((manifest) => manifest.hash))
  if (references.some((reference) => reference.ownerEntityType === '__operation__')) {
    throw new SnapshotCorruptedError('Snapshot Blob index must not contain Operation-owned references')
  }
  for (const reference of references) {
    if (reference.replicationLaneId !== lane) {
      throw new SnapshotCorruptedError(
        `Blob reference lane ${reference.replicationLaneId} does not match shard ${lane}`
      )
    }
    if (!manifestHashes.has(reference.hash)) {
      throw new SnapshotCorruptedError(`Blob reference ${reference.hash} has no manifest in the same shard`)
    }
  }
  deps.blobs.clearMaterializedLaneReferences(syncSpaceId, lane)
  for (const manifest of [...manifests].sort((a, b) => a.hash.localeCompare(b.hash))) {
    deps.blobs.registerManifest(manifest, 'BLOB_MISSING', now)
  }
  for (const ref of references) addReference(deps, scope, ref)
}
