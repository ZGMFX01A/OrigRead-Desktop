import { frozenSnapshotDatabase } from './sync-frozen-database-context'
import type { DatabaseSync } from 'node:sqlite'
import type {
  SyncBlobAvailabilityState,
  SyncBlobManifest,
  SyncBlobPersistedAck,
  SyncBlobUploadReservation
} from '../../shared/sync-protocol'
import { canonicalJson } from './sync-operation-canonicalizer'
import { SYNC_ARTICLE_FULL_CONTENT_FIELD, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND } from './sync-blob-payload'

/** 与上传预约使用同一条引用身份，空间由调用方单独绑定。 */
export type SyncBlobReferenceRecord = SyncBlobUploadReservation['references'][number]
type BlobOwner = Omit<SyncBlobReferenceRecord, 'referenceKind' | 'hash'>

/** 只保存有界的失败摘要，完整异常仍传给会话。 */
const FAILURE_REASON_LENGTH = 500
/** 每次补件按最早访问时间选取的默认清单数。 */
const DEFAULT_RETRY_BATCH = 100

export interface SyncBlobSnapshotIndexes {
  manifestIndexJson: string
  referenceIndexJson: string
}

export interface SyncBlobRetryCandidate {
  manifest: SyncBlobManifest
  references: SyncBlobReferenceRecord[]
}

interface BlobManifestRow {
  hash: string
  total_bytes: number
  media_type: string | null
  compression: string | null
  encryption_info_json: string | null
  availability_policy: string
  durability: SyncBlobManifest['durability']
  availability_state: SyncBlobAvailabilityState
  failure_reason: string | null
  reference_count: number
  persisted_at: number | null
  last_accessed_at: number | null
}

/** R10 client-side Blob metadata, availability and durability state. */
export class DesktopSyncBlobStateService {
  /** 冻结转换只读取当前 cut 的副本，正常业务使用注入的数据库。 */
  private readonly liveDatabase: DatabaseSync
  private get database(): DatabaseSync { return frozenSnapshotDatabase(this.liveDatabase) }
  constructor(database: DatabaseSync) {
    this.liveDatabase = database
  }

  /** 补件时核对实体代次、用途及实际下载摘要，保持原有跨域引用查询语义。 */
  isCurrentReference(space: string, ref: SyncBlobReferenceRecord): boolean {
    return Boolean(this.database.prepare(`SELECT 1 FROM sync_blob_reference
      WHERE sync_space_id=? AND owner_entity_type=? AND owner_entity_sync_id=?
        AND owner_entity_generation=? AND reference_kind=? AND hash=?`)
      .get(space, ref.ownerEntityType, ref.ownerEntitySyncId, ref.ownerEntityGeneration, ref.referenceKind, ref.hash))
  }

  /** 同摘要只更新元数据和更高的持久性要求，不覆盖本地下载状态。 */
  registerManifest(
    manifest: SyncBlobManifest,
    initialState: SyncBlobAvailabilityState = 'METADATA_READY',
    now = Date.now()
  ): void {
    const existing = this.validateManifest(manifest)
    const durability = strongestDurability(existing?.durability, manifest.durability)
    this.database.prepare(`
      INSERT INTO sync_blob_manifest(
        hash,total_bytes,media_type,durability,reference_count,persisted_at,last_accessed_at,
        compression,encryption_info_json,availability_policy,availability_state,failure_reason
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(hash) DO UPDATE SET
        media_type=COALESCE(excluded.media_type,sync_blob_manifest.media_type),
        durability=excluded.durability,
        last_accessed_at=excluded.last_accessed_at,
        compression=COALESCE(excluded.compression,sync_blob_manifest.compression),
        encryption_info_json=COALESCE(excluded.encryption_info_json,sync_blob_manifest.encryption_info_json),
        availability_policy=excluded.availability_policy
    `).run(
      manifest.hash,
      manifest.totalBytes,
      manifest.mediaType,
      durability,
      existing?.reference_count ?? manifest.referenceCount ?? 0,
      existing?.persisted_at ?? null,
      now,
      manifest.compression ?? null,
      manifest.encryptionInfoJson ?? null,
      manifest.availabilityPolicy?.trim() || 'LAZY',
      existing?.availability_state ?? initialState,
      existing?.failure_reason ?? null
    )
  }

  markMissing(hash: string, now = Date.now()): void {
    this.setAvailability(hash, 'BLOB_MISSING', { now, failureReason: null })
  }

  /** 仅主进程冷启动调用。保留磁盘前缀和已有字节，交给原补件流程重新校验或续传。 */
  recoverInterruptedDownloads(): void {
    this.liveDatabase.prepare(`UPDATE sync_blob_manifest SET availability_state='BLOB_MISSING'
      WHERE availability_state='BLOB_FETCHING'`).run()
  }

  markFetching(hash: string, now = Date.now()): void {
    this.setAvailability(hash, 'BLOB_FETCHING', { now, failureReason: null })
  }

  markFailed(hash: string, reason: string, now = Date.now()): void {
    this.setAvailability(hash, 'BLOB_FAILED', { now, failureReason: reason.slice(0, FAILURE_REASON_LENGTH) })
  }

  /** 仅在实际字节长度与摘要都已验证后调用。 */
  markReadyVerified(hash: string, totalBytes: number, now = Date.now()): void {
    const manifest = this.requireManifest(hash)
    if (Number(manifest.total_bytes) !== totalBytes) throw new Error('Blob size does not match manifest')
    this.setAvailability(hash, 'READY', { now, failureReason: null })
  }

  /** 日志和业务实体独立持有引用；重复登记后仍以实际记录数为准。 */
  addReference(syncSpaceId: string, ref: SyncBlobReferenceRecord, now = Date.now()): void {
    const { replicationLaneId, ownerEntityType, ownerEntitySyncId, ownerEntityGeneration, referenceKind, hash } = ref
    this.requireManifest(hash)
    this.database.prepare(`
      INSERT OR IGNORE INTO sync_blob_reference(
        sync_space_id,replication_lane_id,owner_entity_type,owner_entity_sync_id,
        owner_entity_generation,reference_kind,hash,created_at
      ) VALUES(?,?,?,?,?,?,?,?)
    `).run(syncSpaceId, replicationLaneId, ownerEntityType, ownerEntitySyncId, ownerEntityGeneration, referenceKind, hash, now)
    this.refreshReferenceCount(hash)
  }

  /** 只替换同域、同一代实体的同一用途，不影响共用摘要的其他持有者。 */
  replaceOwnerReference(syncSpaceId: string, ref: SyncBlobReferenceRecord, now = Date.now()): void {
    const { replicationLaneId, ownerEntityType, ownerEntitySyncId, ownerEntityGeneration, referenceKind } = ref
    const rows = this.database.prepare(
      'SELECT hash FROM sync_blob_reference WHERE sync_space_id=? AND replication_lane_id=? ' +
      'AND owner_entity_type=? AND owner_entity_sync_id=? AND owner_entity_generation=? AND reference_kind=?'
    ).all(syncSpaceId, replicationLaneId, ownerEntityType, ownerEntitySyncId, ownerEntityGeneration, referenceKind) as unknown as Array<{ hash: string }>
    for (const row of rows) {
      if (row.hash !== ref.hash) this.removeReference(syncSpaceId, { ...ref, hash: row.hash })
    }
    this.addReference(syncSpaceId, ref, now)
  }

  /** 精确解除一条引用，再更新全空间共享的内容计数。 */
  removeReference(syncSpaceId: string, ref: SyncBlobReferenceRecord): void {
    const { replicationLaneId, ownerEntityType, ownerEntitySyncId, ownerEntityGeneration, referenceKind, hash } = ref
    this.database.prepare(`
      DELETE FROM sync_blob_reference
      WHERE sync_space_id=? AND replication_lane_id=? AND owner_entity_type=? AND owner_entity_sync_id=?
        AND owner_entity_generation=? AND reference_kind=? AND hash=?
    `).run(syncSpaceId, replicationLaneId, ownerEntityType, ownerEntitySyncId, ownerEntityGeneration, referenceKind, hash)
    this.refreshReferenceCount(hash)
  }

  recordPersistedAck(ack: SyncBlobPersistedAck): void {
    if (ack.protocolVersion !== 1 || !ack.syncSpaceId.trim() || !ack.replicaId.trim()) {
      throw new Error('Invalid BlobPersistedAck')
    }
    const manifest = this.requireManifest(ack.hash)
    if (Number(manifest.total_bytes) !== ack.totalBytes) throw new Error('Persisted ACK size does not match Blob manifest')
    this.database.prepare(`
      INSERT INTO sync_blob_persisted_ack(sync_space_id,hash,replica_id,total_bytes,persisted_at,storage_generation,custody_state)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,hash,replica_id) DO UPDATE SET
        total_bytes=excluded.total_bytes,persisted_at=excluded.persisted_at,
        storage_generation=excluded.storage_generation,custody_state=excluded.custody_state
    `).run(ack.syncSpaceId, ack.hash, ack.replicaId, ack.totalBytes, ack.persistedAt, ack.storageGeneration ?? null, ack.custodyState ?? null)
  }

  canAutoGc(syncSpaceId: string, hash: string, localReplicaId: string): boolean {
    const manifest = this.findManifest(hash)
    if (!manifest) return true
    const references = this.database.prepare('SELECT COUNT(*) AS count FROM sync_blob_reference WHERE hash=?')
      .get(hash) as { count: number }
    if (Number(references.count) > 0) return false
    if (manifest.durability !== 'SYNC_DURABLE') return true
    // HOLDING 只证明某次持有，不是可验证的责任转交，不能据此释放最后保管责任。
    return false
  }

  transferAllowed(syncSpaceId: string, hash: string, policyByLane: Record<string, string>): boolean {
    const rows = this.database.prepare(
      'SELECT replication_lane_id FROM sync_blob_reference WHERE sync_space_id=? AND hash=?'
    ).all(syncSpaceId, hash) as unknown as Array<{ replication_lane_id: string }>
    if (!rows.length) return true
    return rows.some((row) =>
      !['PAUSED', 'UNSUPPORTED', 'LOCAL_PURGE'].includes(policyByLane[row.replication_lane_id] ?? 'ENABLED')
    )
  }

  /** 正文可由多个文章共享；只按实时的引用、代次、墓碑与本机清理记录确定可回填者。 */
  articleOwners(space: string, hash: string): SyncBlobReferenceRecord[] {
    const rows = this.database.prepare(`SELECT r.owner_entity_sync_id AS ownerEntitySyncId,
      r.owner_entity_generation AS ownerEntityGeneration, r.replication_lane_id AS replicationLaneId,
      r.owner_entity_type AS ownerEntityType, r.reference_kind AS referenceKind, r.hash
      FROM sync_blob_reference r WHERE r.sync_space_id=? AND r.hash=? AND r.owner_entity_type='article'
        AND r.replication_lane_id='ARTICLE_STATE' AND r.reference_kind=?
        AND NOT EXISTS(SELECT 1 FROM sync_entity_tombstone t WHERE t.sync_space_id=r.sync_space_id
          AND t.entity_type='article' AND t.entity_sync_id=r.owner_entity_sync_id AND t.generation>=r.owner_entity_generation)
        AND NOT EXISTS(SELECT 1 FROM sync_local_eviction e WHERE e.sync_space_id=r.sync_space_id
          AND e.entity_type='article' AND e.entity_sync_id=r.owner_entity_sync_id
          AND e.entity_generation=r.owner_entity_generation AND e.resource_kind=r.reference_kind)
        AND NOT EXISTS(SELECT 1 FROM sync_identity_mapping i WHERE i.sync_space_id=r.sync_space_id
          AND i.entity_type='article' AND i.sync_id=r.owner_entity_sync_id AND i.generation>r.owner_entity_generation)
        AND NOT EXISTS(SELECT 1 FROM sync_field_version v WHERE v.sync_space_id=r.sync_space_id
          AND v.entity_type='article' AND v.entity_sync_id=r.owner_entity_sync_id AND v.field_id=?
          AND (v.entity_generation>r.owner_entity_generation OR
            (v.entity_generation=r.owner_entity_generation AND json_extract(v.value_json,'$') IS NOT r.hash)))`)
      .all(space, hash, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND, SYNC_ARTICLE_FULL_CONTENT_FIELD)
    return rows as unknown as SyncBlobReferenceRecord[]
  }

  listRetryableReferencedBlobs(syncSpaceId: string, limit = DEFAULT_RETRY_BATCH): SyncBlobRetryCandidate[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Blob retry limit must be positive')
    const manifests = this.database.prepare(`
      SELECT DISTINCT m.*
      FROM sync_blob_manifest m
      INNER JOIN sync_blob_reference r ON r.hash=m.hash
      WHERE r.sync_space_id=?
        AND m.availability_state IN ('BLOB_MISSING','BLOB_FAILED')
      ORDER BY COALESCE(m.last_accessed_at,0) ASC,m.hash ASC
      LIMIT ?
    `).all(syncSpaceId, limit) as unknown as BlobManifestRow[]
    return manifests.map(row => ({ manifest: asManifest(row), references: this.referencesForHash(syncSpaceId, row.hash) }))
  }

  /** 传输期间归属可能改变；只读取当前空间仍持有该摘要的引用。 */
  referencesForHash(space: string, hash: string): SyncBlobReferenceRecord[] {
    return this.database.prepare(`SELECT replication_lane_id AS replicationLaneId,owner_entity_type AS ownerEntityType,
      owner_entity_sync_id AS ownerEntitySyncId,owner_entity_generation AS ownerEntityGeneration,
      reference_kind AS referenceKind,hash FROM sync_blob_reference
      WHERE sync_space_id=? AND hash=?
      ORDER BY replication_lane_id,owner_entity_type,owner_entity_sync_id,reference_kind`)
      .all(space, hash) as unknown as SyncBlobReferenceRecord[]
  }

  /** 删除实体时只释放本代次的各用途引用。 */
  removeOwnerReferences(syncSpaceId: string, owner: BlobOwner): void {
    const { replicationLaneId, ownerEntityType, ownerEntitySyncId, ownerEntityGeneration } = owner
    const rows = this.database.prepare(
      'SELECT reference_kind,hash FROM sync_blob_reference WHERE sync_space_id=? AND replication_lane_id=? ' +
      'AND owner_entity_type=? AND owner_entity_sync_id=? AND owner_entity_generation=? ORDER BY reference_kind,hash'
    ).all(syncSpaceId, replicationLaneId, ownerEntityType, ownerEntitySyncId, ownerEntityGeneration) as unknown as Array<{
      reference_kind: string
      hash: string
    }>
    for (const row of rows) {
      this.removeReference(syncSpaceId, { ...owner, referenceKind: row.reference_kind, hash: row.hash })
    }
  }

  /** 整域清理时同时解除日志引用。 */
  clearLaneReferences(syncSpaceId: string, lane: string): void {
    this.clearReferences(syncSpaceId, lane, 'ALL')
  }

  /** 安装业务投影时保留仍由日志持有的附件。 */
  clearMaterializedLaneReferences(syncSpaceId: string, lane: string): void {
    this.clearReferences(syncSpaceId, lane, 'MATERIALIZED')
  }

  /** 按清理范围锁定要删除的引用，再逐条维护相应的摘要计数。 */
  private clearReferences(syncSpaceId: string, lane: string, scope: 'ALL' | 'MATERIALIZED'): void {
    const query = 'SELECT owner_entity_type,owner_entity_sync_id,owner_entity_generation,reference_kind,hash ' +
      'FROM sync_blob_reference WHERE sync_space_id=? AND replication_lane_id=?'
    const rows = this.database.prepare(scope === 'ALL' ? query : query + " AND owner_entity_type<>'__operation__'")
      .all(syncSpaceId, lane) as unknown as Array<{
        owner_entity_type: string
        owner_entity_sync_id: string
        owner_entity_generation: number
        reference_kind: string
        hash: string
      }>
    for (const row of rows) {
      this.removeReference(syncSpaceId, {
        replicationLaneId: lane, ownerEntityType: row.owner_entity_type, ownerEntitySyncId: row.owner_entity_sync_id,
        ownerEntityGeneration: Number(row.owner_entity_generation), referenceKind: row.reference_kind, hash: row.hash
      })
    }
  }

  snapshotIndexes(syncSpaceId: string, lane: string): SyncBlobSnapshotIndexes {
    const rows = this.database.prepare(`
      SELECT replication_lane_id,owner_entity_type,owner_entity_sync_id,owner_entity_generation,reference_kind,hash
      FROM sync_blob_reference
      WHERE sync_space_id=? AND replication_lane_id=? AND owner_entity_type<>'__operation__'
      ORDER BY owner_entity_type,owner_entity_sync_id,owner_entity_generation,reference_kind,hash
    `).all(syncSpaceId, lane) as unknown as Array<{
      replication_lane_id: string
      owner_entity_type: string
      owner_entity_sync_id: string
      owner_entity_generation: number
      reference_kind: string
      hash: string
    }>
    const references: SyncBlobReferenceRecord[] = rows.map((row) => ({
      replicationLaneId: row.replication_lane_id,
      ownerEntityType: row.owner_entity_type,
      ownerEntitySyncId: row.owner_entity_sync_id,
      ownerEntityGeneration: Number(row.owner_entity_generation),
      referenceKind: row.reference_kind,
      hash: row.hash
    }))
    const manifests = [...new Set(references.map((reference) => reference.hash))].sort().map((hash) => {
      const row = this.requireManifest(hash)
      return asManifest(row)
    })
    return {
      manifestIndexJson: canonicalJson(JSON.stringify(manifests)),
      referenceIndexJson: canonicalJson(JSON.stringify(references))
    }
  }

  /** 重新胜出的旧正文沿用原清单，不以当前到达操作的另一份正文推断长度或持久性。 */
  manifest(hash: string): SyncBlobManifest | null {
    const row = this.findManifest(hash)
    return row ? asManifest(row) : null
  }

  /** 清单入库前核对内容身份，同一摘要不得改变已经承诺的长度。 */
  private validateManifest(manifest: SyncBlobManifest): BlobManifestRow | null {
    if (!/^[a-f0-9]{64}$/.test(manifest.hash)) throw new Error('Blob hash must be lowercase SHA-256 hex')
    if (!Number.isSafeInteger(manifest.totalBytes) || manifest.totalBytes < 0) throw new Error('Blob size must be a non-negative safe integer')
    if (manifest.availabilityPolicy != null && !manifest.availabilityPolicy.trim()) throw new Error('Blob availability policy must not be blank')
    const existing = this.findManifest(manifest.hash)
    if (existing && Number(existing.total_bytes) !== manifest.totalBytes) {
      throw new Error('Blob total size cannot change for the same content hash')
    }
    return existing
  }

  private findManifest(hash: string): BlobManifestRow | null {
    return (this.database.prepare('SELECT * FROM sync_blob_manifest WHERE hash=? LIMIT 1').get(hash) as BlobManifestRow | undefined) ?? null
  }

  private requireManifest(hash: string): BlobManifestRow {
    const manifest = this.findManifest(hash)
    if (!manifest) throw new Error(`Unknown Blob manifest ${hash}`)
    return manifest
  }

  /** 仅 READY 状态记录本次落盘时间；进入缺件、下载中或失败时清除旧的落盘标记。 */
  private setAvailability(
    hash: string,
    state: SyncBlobAvailabilityState,
    { now, failureReason }: { now: number; failureReason: string | null }
  ): void {
    this.requireManifest(hash)
    const persistedAt = state === 'READY' ? now : null
    const result = this.database.prepare(`
      UPDATE sync_blob_manifest
      SET availability_state=?,failure_reason=?,persisted_at=?,last_accessed_at=?
      WHERE hash=?
    `).run(state, failureReason, persistedAt, now, hash)
    if (Number(result.changes) !== 1) throw new Error('Blob availability update was lost')
  }

  private refreshReferenceCount(hash: string): void {
    const row = this.database.prepare('SELECT COUNT(*) AS count FROM sync_blob_reference WHERE hash=?').get(hash) as { count: number }
    this.database.prepare('UPDATE sync_blob_manifest SET reference_count=? WHERE hash=?').run(Number(row.count), hash)
  }
}

function strongestDurability(
  existing: SyncBlobManifest['durability'] | undefined,
  incoming: SyncBlobManifest['durability']
): SyncBlobManifest['durability'] {
  if (!existing) return incoming
  const rank: Record<SyncBlobManifest['durability'], number> = { CACHE: 0, REHYDRATABLE: 1, SYNC_DURABLE: 2 }
  return rank[incoming] > rank[existing] ? incoming : existing
}

/** 协议、重试和历史重放使用相同的持久清单字段。 */
function asManifest(row: BlobManifestRow): SyncBlobManifest {
  return {
    hash: row.hash, totalBytes: Number(row.total_bytes), mediaType: row.media_type,
    compression: row.compression, encryptionInfoJson: row.encryption_info_json,
    availabilityPolicy: row.availability_policy, durability: row.durability, referenceCount: Number(row.reference_count)
  }
}
