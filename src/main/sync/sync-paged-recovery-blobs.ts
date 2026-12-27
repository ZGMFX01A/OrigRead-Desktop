import type { RecoveryIndex } from './sync-paged-recovery-entities'
import { SyncBufferedSnapshotCapture } from './sync-buffered-snapshot-capture'
import { syncPayloadBlobRefs } from './sync-blob-payload'
import { canonicalJson } from './sync-operation-canonicalizer'
import { snapshotRecordKey } from './sync-snapshot-records'

/** 只保留当前 winner 的正文拥有者引用，淘汰候选值不能继续增加引用数。 */
export function mergePagedBlobs(input: RecoveryIndex): void {
  const buffered = new SyncBufferedSnapshotCapture(input.database, input.store)
  for (const lane of input.lanes) {
    for (const entity of input.store.records({ snapshotBundleId: input.workId, lane, kind: 'ENTITY' })) {
      const fields = entity.value.fields as Record<string, unknown>
      const hashes = new Set(syncPayloadBlobRefs(JSON.stringify(fields)).map(ref => ref.manifest.hash))
      if (entity.value.entityType === 'article' && typeof fields.fullContentHash === 'string') hashes.add(fields.fullContentHash)
      retainReferences(input, buffered, { lane, entity, hashes })
    }
    buffered.flushCapture()
    appendManifests(input, buffered, lane)
    buffered.flushCapture()
  }
}

/** 来源引用必须匹配当前实体代次和当前字段实际使用的 hash，不复制整个 Blob 索引数组。 */
function retainReferences(input: RecoveryIndex, buffered: SyncBufferedSnapshotCapture, owner: { lane: string;
  entity: import('../../shared/sync-paged-snapshot').SyncSnapshotRecord; hashes: Set<string> }): void {
  const filter = { lane: owner.lane, kind: 'BLOB_REFERENCE' as const, entityType: String(owner.entity.value.entityType),
    entitySyncId: String(owner.entity.value.entitySyncId), generation: Number(owner.entity.value.generation) }
  const found = new Set<string>()
  for (const id of [input.localId, input.targetId]) for (const record of input.store.records({ snapshotBundleId: id, ...filter })) {
    const hash = String(record.value.hash)
    if (!owner.hashes.has(hash)) continue
    found.add(hash)
    buffered.writeRecord({ snapshotBundleId: input.workId, lane: owner.lane, record })
  }
  if ([...owner.hashes].some(hash => !found.has(hash))) throw new Error('SNAPSHOT_CORRUPTED: recovery winner has no matching Blob reference')
}

/** 按合并后实际拥有者分批统计引用数，记录入队后才推进当前域的游标。 */
function appendManifests(input: RecoveryIndex, buffered: SyncBufferedSnapshotCapture, lane: string): void {
  let after = ''
  for (;;) {
    const hashes = input.database.prepare(`SELECT blob_hash,COUNT(*) AS references_count FROM sync_paged_snapshot_record
      WHERE snapshot_bundle_id=? AND replication_lane_id=? AND kind='BLOB_REFERENCE' AND blob_hash>?
      GROUP BY blob_hash ORDER BY blob_hash LIMIT ${MANIFEST_ROWS}`).all(input.workId, lane, after)
    if (!hashes.length) return
    for (const row of hashes) {
      const hash = String(row.blob_hash)
      const value = mergedManifest(input, lane, { hash, referenceCount: Number(row.references_count) })
      buffered.writeRecord({ snapshotBundleId: input.workId, lane,
        record: { kind: 'BLOB_MANIFEST', key: snapshotRecordKey('BLOB_MANIFEST', value), value } })
      after = hash
    }
  }
}

/** 同一 hash 至少一侧要有清单；两侧都有时，除引用数外必须完全一致。 */
function mergedManifest(input: RecoveryIndex, lane: string, blob: { hash: string; referenceCount: number }): Record<string, unknown> {
  let selected: Record<string, unknown> | undefined
  for (const id of [input.localId, input.targetId]) {
    const record = input.store.records({ snapshotBundleId: id, lane, kind: 'BLOB_MANIFEST', blobHash: blob.hash }).next().value
    if (!record) continue
    const value = { ...record.value, referenceCount: blob.referenceCount }
    if (selected && canonicalJson(JSON.stringify(selected)) !== canonicalJson(JSON.stringify(value))) {
      throw new Error('SNAPSHOT_CORRUPTED: recovery Blob manifest collision')
    }
    selected = value
  }
  if (!selected) throw new Error('SNAPSHOT_CORRUPTED: recovery Blob reference has no manifest')
  return selected
}

/** 只预取当前正文 hash 的轻量身份。 */
const MANIFEST_ROWS = 256
