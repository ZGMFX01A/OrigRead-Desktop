import type { SyncBlobManifest, SyncBlobUploadReservation, SyncOperationEnvelope, SyncPayloadBlobRef } from '../../shared/sync-protocol'
import type { SyncBlobReferenceRecord } from './sync-blob-state'
import { SYNC_ARTICLE_FULL_CONTENT_FIELD, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND, syncPayloadBlobRefs } from './sync-blob-payload'
import type { SnapshotBlobIndex } from './sync-paged-session-snapshots'
import { laneIsEnabled, type SessionScope } from './sync-session-scope'
import type { BlobSources, SessionBlobIO } from './sync-session-blob-io'

/** 当前业务实现只能解释这些操作携带的附件索引。 */
const BLOB_OPERATIONS = new Set(['UPSERT', 'FIELD_SET', 'RELATION_SET', 'GLOBAL_DELETE'])
/** 操作与 payload 的附件索引版本独立于 LAN 兼容号。 */
const BLOB_SCHEMA = 1

type IndexedOperation = { operation: SyncOperationEnvelope; refs: SyncPayloadBlobRef[] }
type Direction = 'send' | 'receive'

/** 每轮只缓存可延后操作的已解析引用，分页快照仍逐索引消费，不收集整份正文。 */
export class SessionBlobs {
  private readonly materialized = new Set<string>()
  private readonly lazy = { send: new Map<string, IndexedOperation>(), receive: new Map<string, IndexedOperation>() }

  constructor(private readonly io: SessionBlobIO, private readonly business: BlobSources['business'],
    private readonly scope: Pick<SessionScope, 'policy'>) {}

  /** 必需引用随操作处理；只有全部引用都能独立应用的操作才进入延迟队列。 */
  async operations(direction: Direction, operations: readonly SyncOperationEnvelope[]): Promise<void> {
    const immediate: IndexedOperation[] = []
    for (const operation of operations) {
      if (!laneIsEnabled(this.scope.policy, operation.replicationLaneId)) continue
      if (direction === 'receive' && !supportsReferences(operation)) continue
      const refs = syncPayloadBlobRefs(operation.payloadJson)
      if (!refs.length) continue
      if (refs.every(ref => this.business?.canApplyWithoutBlob(operation.entityType, ref.referenceKind))) {
        this.lazy[direction].set(operation.operationId, { operation, refs })
      } else {
        immediate.push({ operation, refs })
      }
    }
    await this.transfer(direction, immediate)
  }

  /** 消费完成再清除，使维护后的第二次收尾仅处理新增引用。 */
  async flush(direction: Direction): Promise<void> {
    const queue = this.lazy[direction]
    await this.transfer(direction, queue.values())
    queue.clear()
  }

  /** 同一批按 hash 合并字节请求，仍保留每个 owner 的权限和必需性。 */
  private async transfer(direction: Direction, batch: Iterable<IndexedOperation>): Promise<void> {
    const groups = new Map<string, SyncBlobUploadReservation>()
    for (const { operation, refs } of batch) {
      if (!laneIsEnabled(this.scope.policy, operation.replicationLaneId)) continue
      for (const ref of refs) {
        if (direction === 'receive' && !this.shouldFetch(operation, ref)) continue
        const { manifest } = ref
        const item = groups.get(manifest.hash) ?? { manifest, references: [] }
        item.references.push(operationOwner(operation, ref))
        groups.set(manifest.hash, item)
      }
    }
    for (const item of groups.values()) {
      if (direction === 'send') await this.io.uploadOperation(item)
      else await this.io.fetch(item, this.optional(item.references), 'Remote endpoint or local runtime does not support required Blob transfer')
    }
  }

  /** 已主动清理的正文不能因重新拉取操作而复活。 */
  private shouldFetch(operation: SyncOperationEnvelope, ref: SyncPayloadBlobRef): boolean {
    return !this.business || this.business.shouldFetchBlob(operation.syncSpaceId, operation.entityType,
      operation.entitySyncId, operation.entityGeneration, ref)
  }

  /** 每个分片独立验证引用归属，不能让其他分片的相同 hash 代替授权。 */
  async snapshot(direction: Direction | 'materialize', space: string, shard: SnapshotBlobIndex): Promise<void> {
    for (const item of snapshotItems(shard)) {
      if (direction === 'send') {
        await this.io.uploadSnapshot(item)
        continue
      }
      if (direction === 'materialize' && isArticleContent(item)) {
        // 单 owner 索引可能重复同一 hash，实际物化按本机全部有效引用一次完成。
        await this.materialize(item.manifest)
        continue
      }
      const references = item.references.filter(owner => !this.business ||
        this.business.shouldFetchBlob(space, owner.ownerEntityType, owner.ownerEntitySyncId,
          owner.ownerEntityGeneration, {
            field: owner.referenceKind === SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND
              ? SYNC_ARTICLE_FULL_CONTENT_FIELD : owner.referenceKind,
            referenceKind: owner.referenceKind, manifest: item.manifest
          }))
      if (item.references.length && !references.length) continue
      await this.io.fetch({ manifest: item.manifest, references }, this.optional(references),
        'REBASE_UNSAFE: required Snapshot Blob transfer is unavailable')
    }
  }

  /** 防止 N 个相同正文的引用重复物化 N 次。 */
  private async materialize(manifest: SyncBlobManifest): Promise<void> {
    if (this.materialized.has(manifest.hash)) return
    await this.io.article(manifest)
    this.materialized.add(manifest.hash)
  }

  /** 共享字节只有所有 owner 都允许缺件时才能延迟。 */
  private optional(references: SyncBlobReferenceRecord[]): boolean {
    return references.length > 0 && references.every(owner =>
      this.business?.canApplyWithoutBlob(owner.ownerEntityType, owner.referenceKind))
  }
}

/** 只有文章正文索引在安装后物化，不能将缩略图等其他文件写入正文列。 */
function isArticleContent(item: SyncBlobUploadReservation): boolean {
  return item.references.some(owner => owner.ownerEntityType === 'article' &&
    owner.referenceKind === SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND)
}

/** 未知版本操作交由业务接收器处理，不提前解释其附件布局。 */
function supportsReferences(operation: SyncOperationEnvelope): boolean {
  return operation.schemaVersion === BLOB_SCHEMA && operation.payloadSchemaVersion === BLOB_SCHEMA &&
    BLOB_OPERATIONS.has(operation.operationType)
}

/** 从作者签名的实体代次构造本次预约的真实归属。 */
function operationOwner(operation: SyncOperationEnvelope, ref: SyncPayloadBlobRef): SyncBlobReferenceRecord {
  return {
    replicationLaneId: operation.replicationLaneId, ownerEntityType: operation.entityType,
    ownerEntitySyncId: operation.entitySyncId, ownerEntityGeneration: operation.entityGeneration,
    referenceKind: ref.referenceKind, hash: ref.manifest.hash
  }
}

/** 旧单包索引可省略；提供时必须是数组且每个引用都由本分片清单覆盖。 */
function snapshotItems(shard: SnapshotBlobIndex): Iterable<SyncBlobUploadReservation> {
  const groups = new Map<string, SyncBlobUploadReservation>()
  try {
    const manifests = JSON.parse(shard.blobManifestIndexJson ?? '[]') as SyncBlobManifest[]
    const references = JSON.parse(shard.blobReferenceIndexJson ?? '[]') as SyncBlobReferenceRecord[]
    if (!Array.isArray(manifests) || !Array.isArray(references)) throw new Error('Snapshot Blob indexes must be arrays')
    for (const manifest of manifests) groups.set(manifest.hash, { manifest, references: [] })
    for (const owner of references) {
      const item = groups.get(owner.hash)
      if (owner.replicationLaneId !== shard.replicationLaneId || !item) {
        throw new Error('Snapshot Blob reference is not covered by its shard manifest')
      }
      item.references.push(owner)
    }
  } catch (cause) {
    // 保留底层编码或归属错误，并附上无法恢复的域。
    throw new Error('REBASE_UNSAFE: invalid Snapshot Blob indexes in lane ' + shard.replicationLaneId + ': ' + cause, { cause })
  }
  return groups.values()
}
