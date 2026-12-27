import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { applyMigrations } from '../database/migrations'
import type { SyncBlobManifest } from '../../shared/sync-protocol'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { DesktopSyncBlobTransferCoordinator } from './sync-blob-transfer-coordinator'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { SyncMemoryHub } from './sync-memory-session'

function database(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys=ON')
  applyMigrations(db)
  return db
}

function fixtureBytes(): Uint8Array {
  return new TextEncoder().encode('OrigRead durable blob fixture')
}

function manifest(bytes: Uint8Array, durability: SyncBlobManifest['durability'] = 'SYNC_DURABLE'): SyncBlobManifest {
  return {
    hash: createHash('sha256').update(bytes).digest('hex'),
    totalBytes: bytes.byteLength,
    mediaType: 'text/plain',
    compression: null,
    encryptionInfoJson: null,
    availabilityPolicy: 'LAZY',
    durability,
    referenceCount: 0
  }
}

describe('DesktopSyncBlobTransferCoordinator', () => {
  it('separates BlobPersistedAck from metadata and keeps final custody without an explicit handoff', async () => {
    const db = database()
    try {
      const bytes = fixtureBytes()
      const value = manifest(bytes)
      const state = new DesktopSyncBlobStateService(db)
      const transfer = new DesktopSyncBlobTransferCoordinator(state)
      const hub = new SyncMemoryHub()
      state.registerManifest(value)
      const article = {
        replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article', ownerEntitySyncId: 'article-1',
        ownerEntityGeneration: 0, referenceKind: 'full_content', hash: value.hash
      }
      state.addReference('space', article)

      const indexes = state.snapshotIndexes('space', 'ARTICLE_STATE')
      expect(JSON.parse(indexes.manifestIndexJson)).toHaveLength(1)
      expect(JSON.parse(indexes.referenceIndexJson)).toHaveLength(1)
      expect(state.canAutoGc('space', value.hash, 'local-device')).toBe(false)

      const ack = await transfer.upload({
        syncSpaceId: 'space', manifest: value, session: hub.session('space', 'local-device'),
        policyByLane: { ARTICLE_STATE: 'ENABLED' }, chunkBytes: 5, now: 100
      }, bytes)
      expect(ack?.replicaId).toBe('memory-hub')
      expect(state.canAutoGc('space', value.hash, 'local-device')).toBe(false)

      state.removeReference('space', article)
      // 旧 ACK 没有存储代次及责任接管证明，即使无业务引用也不能释放最后保管责任。
      expect(state.canAutoGc('space', value.hash, 'local-device')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('does not let Blob transfer bypass a paused lane and marks fetched bytes READY only after persistence', async () => {
    const sourceDb = database()
    const targetDb = database()
    try {
      const bytes = fixtureBytes()
      const value = manifest(bytes, 'REHYDRATABLE')
      const hub = new SyncMemoryHub()
      const sourceState = new DesktopSyncBlobStateService(sourceDb)
      const source = new DesktopSyncBlobTransferCoordinator(sourceState)
      sourceState.registerManifest(value)
      const message = {
        replicationLaneId: 'AI_HISTORY', ownerEntityType: 'message', ownerEntitySyncId: 'm-1',
        ownerEntityGeneration: 0, referenceKind: 'context', hash: value.hash
      }
      sourceState.addReference('space', message)
      const request = { syncSpaceId: 'space', manifest: value, session: hub.session('space', 'source') }
      await expect(source.upload({ ...request, policyByLane: { AI_HISTORY: 'PAUSED' } }, bytes))
        .rejects.toThrow('blocked by replication lane policy')

      sourceState.removeReference('space', message)
      sourceState.addReference('space', {
        replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article', ownerEntitySyncId: 'a-1',
        ownerEntityGeneration: 0, referenceKind: 'full_content', hash: value.hash
      })
      const policyByLane = { ARTICLE_STATE: 'ENABLED' } as const
      await source.upload({ ...request, policyByLane, chunkBytes: 7 }, bytes)

      const targetState = new DesktopSyncBlobStateService(targetDb)
      const target = new DesktopSyncBlobTransferCoordinator(targetState)
      let persisted: Uint8Array | null = null
      const fetched = await target.fetch({
        ...request, session: hub.session('space', 'target'), policyByLane, chunkBytes: 6, now: 200
      }, result => { persisted = result })
      expect(Buffer.from(fetched).equals(Buffer.from(bytes))).toBe(true)
      expect(Buffer.from(persisted!).equals(Buffer.from(bytes))).toBe(true)
      expect(targetDb.prepare('SELECT availability_state FROM sync_blob_manifest WHERE hash=?').get(value.hash))
        .toEqual({ availability_state: 'READY' })
    } finally {
      sourceDb.close()
      targetDb.close()
    }
  })

  it('resumes a matching durable prefix, restarts a corrupt prefix and treats a completed replica idempotently', async () => {
    const db = database()
    try {
      const bytes = fixtureBytes()
      const value = manifest(bytes)
      const state = new DesktopSyncBlobStateService(db)
      const transfer = new DesktopSyncBlobTransferCoordinator(state)

      const prefixLength = 8
      const resumeSession = new SyncMemoryHub().session('space', 'source')
      const prefix = { hash: value.hash, offset: 0, totalBytes: bytes.byteLength, isFinal: false }
      await resumeSession.pushBlob!({ ...prefix, bytes: bytes.slice(0, prefixLength) })
      expect((await resumeSession.getBlobStatus!(value.hash))?.receivedBytes).toBe(prefixLength)
      let sent = 0
      const request = {
        syncSpaceId: 'space', manifest: value, session: resumeSession, policyByLane: { ARTICLE_STATE: 'ENABLED' } as const,
        chunkBytes: 5, onChunk: (count: number) => { sent += count }
      }
      const firstAck = await transfer.upload({ ...request, now: 300 }, bytes)
      expect(sent).toBe(bytes.length - prefixLength)
      expect((await resumeSession.getBlobStatus!(value.hash))?.complete).toBe(true)

      // 复用已持久化副本，不能重复记入上传流量。
      const secondAck = await transfer.upload({ ...request, now: 301 }, bytes)
      expect(sent).toBe(bytes.length - prefixLength)
      expect(secondAck?.persistedAt).toBe(firstAck?.persistedAt)

      const restartSession = new SyncMemoryHub().session('space', 'source')
      const corruptPrefix = bytes.slice(0, 6)
      corruptPrefix[0] = corruptPrefix[0]! ^ 0xff
      await restartSession.pushBlob!({ ...prefix, bytes: corruptPrefix })
      sent = 0
      const restartedAck = await transfer.upload({ ...request, session: restartSession, chunkBytes: 7, now: 302 }, bytes)
      expect(sent).toBe(bytes.length)
      expect(restartedAck?.replicaId).toBe('memory-hub')
      const fetched = await restartSession.fetchBlob(value.hash)
      expect(Buffer.from(fetched.bytes).equals(Buffer.from(bytes))).toBe(true)
    } finally {
      db.close()
    }
  })

  it('完整前缀仍缺回执时发空末块，收到回执前不认定远端已落盘', async () => {
    const db = database()
    try {
      const bytes = fixtureBytes()
      const value = manifest(bytes)
      const session = new SyncMemoryHub().session('space', 'source')
      const transfer = new DesktopSyncBlobTransferCoordinator(new DesktopSyncBlobStateService(db))
      await session.pushBlob!({ hash: value.hash, offset: 0, bytes, totalBytes: bytes.length, isFinal: false })
      const progress: number[] = []
      const ack = await transfer.upload({
        syncSpaceId: 'space', manifest: value, session, policyByLane: {},
        onChunk: count => { progress.push(count) }
      }, bytes)
      expect(progress).toEqual([0])
      expect(ack?.totalBytes).toBe(bytes.length)
      expect((await session.getBlobStatus!(value.hash))?.complete).toBe(true)
    } finally {
      db.close()
    }
  })

  it('文件上传和下载中断后仅传缺失尾部，安装失败不得写入 READY', async () => {
    const db = database()
    const root = mkdtempSync(join(tmpdir(), 'origread-transfer-'))
    try {
      const bytes = fixtureBytes()
      const value = manifest(bytes)
      const path = join(root, 'source')
      writeFileSync(path, bytes)
      const store = new DesktopSyncLocalBlobStore(join(root, 'target'))
      const transfer = new DesktopSyncBlobTransferCoordinator(new DesktopSyncBlobStateService(db))
      const session = new SyncMemoryHub().session('space', 'device')
      const chunkBytes = 8
      const request = { syncSpaceId: 'space', manifest: value, session, policyByLane: {}, chunkBytes }
      const cancelled = new Error('cancelled')
      // 在已确认分块和安装回调两个实际边界中止，验证异常对象原样传给调用方。
      const stop = () => { throw cancelled }
      await expect(transfer.uploadFile({ ...request, onChunk: stop }, path)).rejects.toBe(cancelled)
      let sent = 0
      await transfer.uploadFile({ ...request, onChunk: count => { sent += count } }, path)
      expect(sent).toBe(bytes.length - chunkBytes)

      const staged = store.createStagingPath(value.hash)
      // 用正式文件仓库执行验证和原子安装。
      const install = (file: string) => { store.installVerifiedFile(value.hash, file) }
      await expect(transfer.fetchToFile({ ...request, onChunk: stop }, staged, install)).rejects.toBe(cancelled)
      let received = 0
      const fetch = { ...request, onChunk: (count: number) => { received += count } }
      await expect(transfer.fetchToFile(fetch, staged, stop)).rejects.toBe(cancelled)
      const status = db.prepare('SELECT availability_state,persisted_at FROM sync_blob_manifest WHERE hash=?')
      expect(status.get(value.hash)).toEqual({ availability_state: 'BLOB_FAILED', persisted_at: null })
      expect(received).toBe(bytes.length - chunkBytes)

      await transfer.fetchToFile(fetch, staged, install)
      expect(received).toBe(bytes.length - chunkBytes)
      expect(status.get(value.hash)?.availability_state).toBe('READY')
      expect(store.readVerified(value.hash)).toEqual(bytes)
    } finally {
      db.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
