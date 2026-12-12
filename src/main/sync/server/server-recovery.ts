import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, copyFileSync, statSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SERVER_SCHEMA } from './server-schema'
import { mark, prepareVolume, requireVolume, rotateHistory, type Volume } from './server-volume'
import { ServerAuthLedger } from './server-auth-ledger'
import { canonicalAuthObjectContent } from '../sync-auth-wire'
import { SyncServerStore } from './sync-server-store'
import { assertSnapshotIntegrity } from '../sync-snapshot-wire'
import { syncPayloadBlobRefs } from '../sync-blob-payload'
import { sha256Hex } from '../sync-operation-canonicalizer'
import type { SyncBlobManifest, SyncSnapshotBundleWire } from '../../../shared/sync-protocol'

/** 离线卷归档时每次完整读取文件，不复用在线进程的校验索引。 */
const ARCHIVE_BLOCK_BYTES = 64 * 1024

/** 独占卷恢复期间同步校验快照数据库和附件。 */
function sha256FileHex(path: string): string {
  const fd = openSync(path, 'r')
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(ARCHIVE_BLOCK_BYTES)
    let read: number
    while ((read = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, read))
    return hash.digest('hex')
  } finally { closeSync(fd) }
}

interface Archive {
  backupId: string
  instance: string
  schema: number
  runtime: string
  metadata: string
  history: string
  replica: string
  auth: string[]
  snapshots: string[]
  files: string[]
}

/** 同一空间必须持有自己的受托管附件；可重新抓取的缓存不构成备份义务。 */
function requireReferences(db: DatabaseSync, files: Set<string>): void {
  const check = (space: string, manifest: SyncBlobManifest) => {
    if (manifest.durability === 'SYNC_DURABLE' && !files.has(sha256Hex(space) + ':' + manifest.hash)) {
      throw new Error('Missing durable reference: ' + manifest.hash)
    }
  }
  const operations = db.prepare("SELECT sync_space_id,operation_json FROM sync_server_operations WHERE state='ACCEPTED'")
  for (const row of operations.iterate()) {
    const operation = JSON.parse(String(row.operation_json))
    for (const ref of syncPayloadBlobRefs(operation.payloadJson)) check(String(row.sync_space_id), ref.manifest)
  }
  for (const row of db.prepare('SELECT snapshot_json FROM sync_server_snapshots').iterate()) {
    const snapshot = JSON.parse(String(row.snapshot_json)) as SyncSnapshotBundleWire
    assertSnapshotIntegrity(snapshot)
    for (const shard of snapshot.shards) {
      const manifests: SyncBlobManifest[] = JSON.parse(shard.blobManifestIndexJson ?? '[]')
      for (const manifest of manifests) check(snapshot.syncSpaceId, manifest)
    }
  }
}

/** 附件路径只由数据库中的两个摘要确定，不接受清单提供的任意相对路径。 */
function transferFiles(db: DatabaseSync, source: string, destination: string): string[] {
  const files = new Set<string>()
  for (const row of db.prepare('SELECT hash,expected_bytes FROM sync_server_blob_manifest WHERE complete=1 ORDER BY hash').iterate()) {
    const key = String(row.hash)
    if (!/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(key)) throw new Error('Invalid Blob key')
    const [scope, digest] = key.split(':') as [string, string]
    mkdirSync(join(destination, scope), { recursive: true })
    const path = join(destination, scope, digest)
    copyFileSync(join(source, scope, digest), path)
    if (statSync(path).size !== row.expected_bytes || sha256FileHex(path) !== digest) throw new Error('Corrupt Blob: ' + digest)
    files.add(key)
  }
  requireReferences(db, files)
  return [...files]
}

/** 维护期间持有卷锁，在 SQLite 统一 cut 上导出元数据和所有完整附件。 */
export function backup(target: Volume, directory: string): void {
  requireVolume(target, 'SERVING')
  mkdirSync(directory)
  const databasePath = join(directory, 'sync-server.db')
  const db = new DatabaseSync(target.databasePath)
  try { db.prepare('VACUUM INTO ?').run(databasePath) } finally { db.close() }
  const copy = new DatabaseSync(databasePath)
  try {
    // 部分分块没有 ACK，不作为备份中的现存副本，恢复后从零续传。
    copy.exec('DELETE FROM sync_server_blob_manifest WHERE complete=0')
    const files = transferFiles(copy, target.blobDirectory, join(directory, 'blobs'))
    const info = inventory(copy)
    copy.close()
    const archive: Archive = { backupId: randomUUID(), instance: target.instance, runtime: process.version,
      metadata: sha256FileHex(databasePath), files, ...info }
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify(archive, null, 2), { flag: 'wx', flush: true })
  } finally { if (copy.isOpen) copy.close() }
}

/** 校验数据库结构并导出与该事务一致的授权切点、快照根和存储身份。 */
function inventory(db: DatabaseSync) {
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new Error('Database integrity check failed')
  const value = (key: string) => String(db.prepare('SELECT value FROM sync_server_meta WHERE key=?').get(key)!.value)
  const ids = (sql: string) => db.prepare(sql).all().map(row => String(row.id))
  return {
    schema: Number(db.prepare('PRAGMA user_version').get()!.user_version),
    history: value('server_epoch'), replica: value('server_replica_id'),
    auth: ids('SELECT auth_object_id AS id FROM sync_server_auth_objects ORDER BY sync_space_id,auth_epoch,auth_sequence'),
    snapshots: ids('SELECT root_hash AS id FROM sync_server_snapshots ORDER BY snapshot_bundle_id')
  }
}

/** 恢复的目录没有服务资格，先独立验证 DB、授权清单、所有附件，再切换历史代次。 */
export function restore(target: Volume, directory: string): void {
  const manifest: Archive = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
  if (manifest.instance !== target.instance || manifest.schema !== SERVER_SCHEMA) throw new Error('Incompatible recovery set')
  prepareVolume(target)
  copyFileSync(join(directory, 'sync-server.db'), target.databasePath)
  if (sha256FileHex(target.databasePath) !== manifest.metadata) throw new Error('Backup database differs from manifest')
  const db = new DatabaseSync(target.databasePath)
  try {
    const { auth, snapshots, history, replica } = inventory(db)
    const files = transferFiles(db, join(directory, 'blobs'), target.blobDirectory)
    const expected = [manifest.auth, manifest.snapshots, manifest.history, manifest.replica, manifest.files]
    if (JSON.stringify([auth, snapshots, history, replica, files]) !== JSON.stringify(expected)) throw new Error('Backup inventory mismatch')
    rotateHistory(db)
  } finally { db.close() }
  requireVolume(target, 'RESTORING')
  mark(target, 'RECOVERING')
}

/** 独立保管的当前授权见证必须覆盖每个恢复空间。验证及追加全部签名后才能开放监听。 */
export function reconcile(target: Volume, witness: string): void {
  requireVolume(target, 'RECOVERING')
  const trusted = new DatabaseSync(witness, { readOnly: true })
  const store = new SyncServerStore(target)
  try {
    const current = inventory(trusted)
    const restored = inventory(store.database)
    if (current.replica === restored.replica || current.history === restored.history) throw new Error('Independent AUTH witness required')
    const installation = trusted.prepare("SELECT value FROM sync_server_meta WHERE key='installation'").get()
    if (installation?.value !== target.instance) throw new Error('Wrong AUTH witness')
    const spaces = store.database.prepare('SELECT DISTINCT sync_space_id FROM sync_server_members').all()
    for (const row of spaces) reconcileSpace(store, trusted, String(row.sync_space_id))
  } finally { trusted.close(); store.close() }
  mark(target, 'SERVING')
}

/** 同一空间的恢复账本必须是外部见证的严格前缀或完全相同，分叉不得放行。 */
function reconcileSpace(store: SyncServerStore, db: DatabaseSync, space: string): void {
  const trusted = new ServerAuthLedger(db).authLedger(space).objects
  const existing = store.authLedger(space).objects
  if (!existing.length || existing.some((entry, i) => canonicalAuthObjectContent(entry) !==
    (trusted[i] && canonicalAuthObjectContent(trusted[i]!)))) throw new Error('AUTH witness missing or divergent')
  store.appendAuthObjects(space, trusted.slice(existing.length))
}
