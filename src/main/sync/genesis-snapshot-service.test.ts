import { DatabaseSync } from 'node:sqlite'
import { SyncRawSnapshotFreeze } from './sync-raw-snapshot-freeze'
import { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { SyncSnapshotSpaceOwner } from './sync-snapshot-space-owner'
import { snapshotCheckpoint } from './sync-snapshot-execution'
import { SyncStateRepository } from './sync-state-repository'
import { SyncVersionToken } from './sync-version-token'
import { legacyBaselines } from './sync-legacy-genesis'
import { LegacyRecoveryGraph } from './sync-legacy-recovery-graph'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopDatabase } from '../database/database'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { verifySnapshotSignature } from './sync-snapshot-wire'
import { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import { SyncIdentityRepository } from './sync-identity-repository'
import { DesktopOperationBuilder } from './sync-operation-builder'
import { DesktopSyncOutboxAllocator } from './sync-outbox-allocator'
import { localRuntimeCoordinator } from './sync-runtime-fixture'
import { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { MemorySecretStore } from '../security/secret-store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('DesktopGenesisSnapshotService', () => {
  it('captures the Phase-A cut, persists lane shards, and replays no pre-cut outbox row', () => {
    const database = new DesktopDatabase(':memory:')
    const runtime = new SyncRuntimeRepository(database.connection)
    const identity = new SyncIdentityRepository(database.connection)
    const witness = new DesktopSyncRollbackWitnessStore(new MemorySecretStore(), 'genesis-test')
    const coordinator = localRuntimeCoordinator(runtime, identity, witness)
    const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
    const signingKeys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
    const dir = mkdtempSync(join(tmpdir(), 'origread-genesis-snapshot-'))
    tempDirs.push(dir)
    const filters = new ArticleFilterRepository(join(dir, 'filters.json'))
    const service = new DesktopGenesisSnapshotService({ runtime, coordinator, articleFilters: filters, signingKeys,
      operationBuilder: new DesktopOperationBuilder(runtime), signer: new DesktopSyncOperationSigner(runtime, signingKeys) })

    try {
      database.connection.exec(`
        INSERT INTO feeds(
          id,account_id,group_id,name,url,source_type,is_notification,is_full_content,is_browser,
          dynamic_rendering,created_at,updated_at
        ) VALUES('feed-genesis',1,'1$origread_app_default_group','Feed','https://example.com/feed','rss',0,0,0,0,1,1);
        INSERT INTO articles(
          id,account_id,feed_id,title,description,is_unread,is_starred,created_at,updated_at
        ) VALUES('article-genesis',1,'feed-genesis','Article','Description',1,0,1,1);
      `)

      coordinator.prepareSpace(1, 'space-genesis', 100)
      const context = coordinator.beginGenesisCapture(1, 'genesis-session-1', 101)
      runtime.transaction(() => allocator.allocate(context, 'ARTICLE_STATE', { now: 102,
        entityType: 'article',
        entitySyncId: 'article-genesis',
        mutationType: 'FIELD_SET',
        payloadJson: JSON.stringify({ field: 'isUnread', value: false })
      }))
      expect(new DesktopOperationBuilder(runtime, { strictAuth: false }).buildPending('space-genesis', 100, 102)).toBe(1)
      coordinator.rotateActor(1, 'pre-genesis rollback-safe actor rotation', 103)

      const result = service.run({ localAccountId: 1, syncSpaceId: 'space-genesis', genesisSessionId: 'genesis-session-1', now: 200 })
      const wire = service.exportWire(result.snapshotBundleId)
      expect(verifySnapshotSignature(wire, signingKeys.publicKeySpkiBase64(context.deviceId))).toBe(true)
      expect(service.exportStreamManifest(result.snapshotBundleId).rootHash).toBe(wire.rootHash)
      expect(runtime.listSignedOperations('space-genesis', 1)).toHaveLength(1)
      expect(result.syncSpaceId).toBe('space-genesis')
      expect(result.genesisSessionId).toBe('genesis-session-1')
      expect(runtime.findBinding(1)).toMatchObject({ lifecycleState: 'ACTIVE', genesisSessionId: null })
      expect(runtime.snapshots.findGenesisSession('genesis-session-1')).toMatchObject({ stage: 'ACTIVE' })
      expect(database.connection.prepare('SELECT COUNT(*) AS count FROM sync_snapshot_shard WHERE snapshot_bundle_id=?')
        .get(result.snapshotBundleId)).toEqual({ count: 6 })
      expect(database.connection.prepare('SELECT status,genesis_included_at FROM sync_outbox WHERE outbox_id=?')
        .get(`${context.actorIncarnationId}:ARTICLE_STATE:1`)).toMatchObject({ status: 'BUILT', genesis_included_at: 200 })
      expect(runtime.outbox.listPendingOutbox('space-genesis')).toEqual([])
      expect(database.connection.prepare('SELECT COUNT(*) AS count FROM sync_operation_log').get()).toEqual({ count: 1 })
      expect(database.connection.prepare('SELECT COUNT(*) AS count FROM sync_genesis_operation_coverage').get()).toEqual({ count: 1 })
      expect(database.connection.prepare('SELECT COUNT(*) AS count FROM sync_identity_mapping WHERE sync_space_id=?')
        .get('space-genesis')).toMatchObject({ count: 4 })

      const activeContext = coordinator.currentWritableContext(1, 201)!
      const tail = runtime.transaction(() => allocator.allocate(activeContext, 'ARTICLE_STATE', { now: 201,
        entityType: 'article',
        entitySyncId: 'article-genesis',
        mutationType: 'FIELD_SET',
        payloadJson: JSON.stringify({ field: 'isStarred', value: true })
      }))
      const observed = JSON.parse(tail.causalContextJson).observedGenesisBaselinesByLane.ARTICLE_STATE
      expect(observed).toHaveLength(1)
      expect(observed[0]).toBe(result.genesisBaselineId)
      expect(new DesktopOperationBuilder(runtime, { strictAuth: false }).buildPending('space-genesis', 100, 202)).toBe(1)
      expect(runtime.outbox.listPendingOutbox('space-genesis')).toEqual([])
    } finally {
      database.close()
    }
  })
})

/** 真实本机身份和迁移库；控制库与业务库分开，暂停必须保留已提交的 raw cut。 */
function profile() {
  const db = new DesktopDatabase(':memory:')
  const database = db.connection
  const control = new DatabaseSync(':memory:')
  const snapshotOwners = new SyncSnapshotSpaceOwner(control)
  const runtime = new SyncRuntimeRepository(database)
  const identity = new SyncIdentityRepository(database)
  const witness = new DesktopSyncRollbackWitnessStore(new MemorySecretStore(), 'cut')
  const coordinator = localRuntimeCoordinator(runtime, identity, witness)
  const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
  const signingKeys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const signer = new DesktopSyncOperationSigner(runtime, signingKeys)
  const store = new SyncPagedSnapshotStore(database)
  const dir = mkdtempSync(join(tmpdir(), 'origread-actual-genesis-'))
  tempDirs.push(dir)
  const articleFilters = new ArticleFilterRepository(join(dir, 'filters.json'), database)
  const options = { runtime, coordinator, articleFilters, operationBuilder: new DesktopOperationBuilder(runtime), signingKeys, signer }
  const service = new DesktopGenesisSnapshotService({ ...options, snapshotOwners, pagedGenesis: {
    store,
    // 在投影执行前通过真实控制令牌中断，检查切点与签名记录，而不是模拟发布成功。
    async convertCapture({ cut }) {
      snapshotOwners.requestCancel(cut.syncSpaceId)
      snapshotCheckpoint()
      throw new Error('取消请求未抵达转换入口')
    }
  } })
  return { db, database, control, runtime, identity, coordinator, allocator, signer, store, snapshotOwners, service }
}

/** 手动写入发生在 prepareGenesisArticleBlobs 已让出事件循环、尚未取得实际前沿之间。 */
function duringPreparation(p: ReturnType<typeof profile>) {
  const context = p.coordinator.currentWritableContext(1)!
  return p.runtime.transaction(() => p.allocator.allocate(context, 'ARTICLE_STATE', {
    entityType: 'article', entitySyncId: 'pending', mutationType: 'FIELD_SET', payloadJson: '{"field":"isStarred","value":true}'
  }))
}

it.each(['feed', 'article'])('旧包 %s 省略父代次时仅关联零代，复活的同名父实体不能承接旧引用', child => {
  const parent = child === 'feed' ? 'group' : 'feed'
  const witness = { entityType: parent, entitySyncId: parent, generation: 0,
    versionToken: SyncVersionToken.operation('actor', 'LIBRARY', 1), deletedAt: 123 }
  const reconcile = (generation: number, witnessed = false) => {
    const group = { entityType: 'group', entitySyncId: 'group', generation: parent === 'group' ? generation : 0, fields: {} }
    const feed = { entityType: 'feed', entitySyncId: 'feed', generation: parent === 'feed' ? generation : 0, fields: { groupId: 'group' } }
    const article = { entityType: 'article', entitySyncId: 'article', generation: 0, fields: { feedId: 'feed' } }
    const entities = child === 'feed' ? [group, feed] : [group, feed, article]
    return new LegacyRecoveryGraph(new Set(['LIBRARY', 'ARTICLE_STATE'] as const)).reconcile(
      { entities, fieldVersions: [] }, { deleted: [], witnesses: witnessed ? [witness] : [] })
  }
  expect(reconcile(0).entities.at(-1)?.entityType).toBe(child)
  expect(() => reconcile(1)).toThrow('mismatched generation')
  const removed = reconcile(1, true)
  expect(removed.entities.map(row => row.entityType)).not.toContain(child)
  expect(removed.deleted).toEqual([{ ...witness, entityType: child, entitySyncId: child }])
})

it('旧版只完成 raw 的断点从冻结会话恢复 AUTH 基线，不采信后来的活库头', async () => {
  const p = profile()
  try {
    const input = { localAccountId: 1, syncSpaceId: 'space' }
    const first = p.service.run(input)
    p.coordinator.beginGenesisCapture(1, 'old-raw', 100)
    const second = p.coordinator.captureGenesisCut(1, 101)
    new SyncRawSnapshotFreeze(p.database).capture(second.crossDbCutId)
    const current = p.runtime.snapshots.findGenesisSession(first.genesisSessionId)!
    p.runtime.snapshots.upsertGenesisSession({ ...current, genesisSessionId: 'late', genesisBaselineId: 'late', updatedAt: 102 })
    await expect(p.service.runPagedAsync({ ...input, genesisSessionId: 'old-raw' })).rejects.toMatchObject({ name: 'AbortError' })
    const snapshotBundleId = 'snapshot:' + second.genesisBaselineId
    const records = p.store.records({ snapshotBundleId, kind: 'GENESIS', lane: 'AUTH' })
    expect([...records].map(row => row.value.genesisBaselineId)).toEqual([first.genesisBaselineId])
  } finally { p.db.close(); p.control.close() }
})

it('准备期间的写入先进入签名日志；暂停后重领保留原切点，后续变更仍是尾部', async () => {
  const p = profile()
  try {
    const first = p.service.run({ localAccountId: 1, syncSpaceId: 'space' })
    const second = p.service.run({ localAccountId: 1, syncSpaceId: 'space' })
    const input = { localAccountId: 1, syncSpaceId: 'space', genesisSessionId: 'pause' }
    const pending = p.service.runPagedAsync(input)
    const before = duringPreparation(p)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    const session = p.runtime.snapshots.findGenesisSession('pause')!
    const snapshotBundleId = 'snapshot:' + session.genesisBaselineId
    expect(p.snapshotOwners.pending('space')?.state).toBe('PAUSED')
    const operation = p.runtime.findOperationByDot(before.actorIncarnationId, before.replicationLaneId, before.sequence)!
    expect(p.signer.verify(p.signer.publicKeySpkiBase64(operation.authorDeviceId), operation)).toBe(true)
    expect(p.database.prepare('SELECT status,genesis_included_at FROM sync_outbox').get()).toMatchObject({
      status: 'BUILT', genesis_included_at: null
    })
    expect(p.runtime.snapshots.findSnapshotBundle(snapshotBundleId)).toBeNull()
    const history = [...p.store.records({ snapshotBundleId, kind: 'GENESIS', lane: 'AUTH' })]
    expect(history.map(row => row.value.genesisBaselineId)).toEqual(expect.arrayContaining([first.genesisBaselineId, second.genesisBaselineId]))
    const tail = duringPreparation(p)
    await expect(p.service.runPagedAsync(input)).rejects.toMatchObject({ name: 'AbortError' })
    expect(p.runtime.snapshots.findGenesisSession('pause')?.laneFrontiersJson).toBe(session.laneFrontiersJson)
    expect(p.runtime.outbox.listPendingOutbox('space').map(row => row.outboxId)).toEqual([tail.outboxId])
    expect(p.database.prepare('SELECT COUNT(*) AS n FROM sync_snapshot_raw_cut').get()?.n).toBe(1)
  } finally { p.db.close(); p.control.close() }
})

it('单包与流式的新基线覆盖旧知识，后续分页即使无字段的 AUTH 也携带全部前代', () => {
  const p = profile()
  try {
    const input = { localAccountId: 1, syncSpaceId: 'space' }
    const first = p.service.run(input)
    const box = duringPreparation(p)
    const second = p.service.run(input)
    const current = p.service.exportWire(second.snapshotBundleId)
    const manifest = p.service.exportStreamManifest(second.snapshotBundleId)
    const expected = [first.genesisBaselineId, second.genesisBaselineId].sort()
    for (const shard of current.shards) {
      expect(legacyBaselines(shard.genesisCoverageJson)).toEqual(expected)
      expect(p.service.exportStreamShard(manifest.sourceSnapshotBundleId, shard.replicationLaneId)).toEqual(shard)
    }
    const operation = p.runtime.findOperationByDot(box.actorIncarnationId, box.replicationLaneId, box.sequence)!
    expect(operation.buildStatus).toBe('SIGNED')
    expect(p.database.prepare('SELECT operation_id FROM sync_genesis_operation_coverage').get()?.operation_id).toBe(operation.operationId)
    const third = p.service.runPaged(input)
    const rows = p.store.records({ snapshotBundleId: third.snapshotBundleId, lane: 'AUTH', kind: 'GENESIS' })
    expect([...rows].map(row => row.value.genesisBaselineId).sort()).toEqual([...expected, third.genesisBaselineId].sort())
  } finally { p.db.close(); p.control.close() }
})

it('缺失签名日志不能将已构建 Outbox 伪装成已被快照收录', () => {
  const p = profile()
  try {
    const input = { localAccountId: 1, syncSpaceId: 'space' }
    p.service.run(input)
    const box = duringPreparation(p)
    p.runtime.outbox.markOutboxBuilt(box.outboxId, 1)
    expect(() => p.service.run({ ...input, genesisSessionId: 'missing' })).toThrow('no signed operation')
    expect(p.database.prepare('SELECT genesis_included_at FROM sync_outbox').get()?.genesis_included_at).toBeNull()
    expect(p.runtime.snapshots.findGenesisSession('missing')?.stage).toBe('FAILED')
  } finally { p.db.close(); p.control.close() }
})

it.each(['legacy', 'paged'])('旧 URL 败者携带本机凭据时禁止发布：%s', mode => {
  const p = profile()
  try {
    const input = { localAccountId: 1, syncSpaceId: 'space' }
    p.database.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
      VALUES('feed',1,'1$origread_app_default_group','Feed','https://example.com/rss','rss',1,1)`)
    const first = p.service.run(input)
    const feed = p.identity.findByLocalId('space', 'feed', 'feed')!
    new SyncStateRepository(p.database).fields.retain({ syncSpaceId: 'space', entityType: 'feed', entitySyncId: feed.syncId,
      entityGeneration: feed.generation, fieldId: 'url', valueJson: JSON.stringify('https://example.com/?token=blocked'),
      versionToken: SyncVersionToken.genesis(first.genesisBaselineId, { lane: 'LIBRARY', entitySyncId: feed.syncId, fieldId: 'url' }),
      sourceOperationId: null, updatedAt: 1 })
    expect(() => mode === 'legacy' ? p.service.run(input) : p.service.runPaged(input)).toThrow('CREDENTIAL_REQUIRED')
    expect(p.runtime.snapshots.findLatestExportableSnapshotBundle('space')?.snapshotBundleId).toBe(first.snapshotBundleId)
  } finally { p.db.close(); p.control.close() }
})

it('按原流式描述符合并保留双方多代观察，重复恢复不改已发布根', () => {
  const p = profile()
  try {
    const input = { localAccountId: 1, syncSpaceId: 'space' }
    const first = p.service.run(input)
    const second = p.service.run(input)
    const third = p.service.run(input)
    const selectedLanes = new Set(['AUTH', 'CORE_META', 'LIBRARY'] as const)
    const manifest = p.service.exportStreamManifest(third.snapshotBundleId, selectedLanes)
    const request = { localSnapshotBundleId: first.snapshotBundleId, selectedLanes, now: 3,
      target: { manifest, load: (lane: string) => p.service.exportStreamShard(manifest.sourceSnapshotBundleId, lane) } }
    const mergedId = p.service.mergeRecoverySnapshot(request)
    const merged = p.service.exportWire(mergedId)
    expect(merged.shards).toHaveLength(selectedLanes.size)
    for (const shard of merged.shards) {
      expect(legacyBaselines(shard.genesisCoverageJson)).toEqual([
        first.genesisBaselineId, second.genesisBaselineId, third.genesisBaselineId
      ].sort())
    }
    expect(p.service.mergeRecoverySnapshot({ ...request, now: 4 })).toBe(mergedId)
    expect(p.service.exportWire(mergedId).rootHash).toBe(merged.rootHash)
  } finally { p.db.close(); p.control.close() }
})
