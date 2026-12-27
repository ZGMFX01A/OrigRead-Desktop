import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { libraryMutationFixture } from '../../../tests/helpers/library-mutation-fixture'
import { DesktopDatabase } from '../database/database'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import { SqliteConfigDocument } from '../sources/config-document'
import { DesktopFeedScopedConfigReconciler } from './desktop-feed-scoped-config-reconciler'
import { configRuleSyncId } from './sync-canonical-identity'
import { SyncVersionToken } from './sync-version-token'
import { ConfigurationChanges } from '../backup/webdav-changes'
import { EVICTED_PARENT_PREFIX } from './sync-evicted-article-parent'
import { SyncRawSnapshotFreeze } from './sync-raw-snapshot-freeze'
import { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { DesktopOperationBuilder } from './sync-operation-builder'
import { articleFullContentBlobRef, SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND } from './sync-blob-payload'
import { SyncActorRollbackDetectedError } from './sync-runtime-coordinator'

/** 回归用同一空间下的默认本地账户。 */
const SPACE = 'space-force'

/** 每个用例独立使用真实 SQLite 与 Blob 目录，关闭后才回收目录。 */
function fixture(onDisk = false) {
  const root = mkdtempSync(join(tmpdir(), 'origread-library-'))
  const path = join(root, 'library.db')
  const database = new DesktopDatabase(onDisk ? path : ':memory:')
  afterEachCleanup.push(() => {
    database.close()
    rmSync(root, { recursive: true, force: true })
  })
  const ports = libraryMutationFixture(database, root)
  const sql = database.connection
  sql.exec(`
    INSERT INTO feeds(
      id,account_id,group_id,name,url,source_type,is_notification,is_full_content,is_browser,
      dynamic_rendering,created_at,updated_at
    ) VALUES('feed-force',1,'1$origread_app_default_group','Feed Force','https://example.com/force','rss',0,0,0,0,1,1);
    INSERT INTO articles(
      id,account_id,feed_id,title,url,description,is_unread,is_starred,is_read_later,created_at,updated_at
    ) VALUES('article-force',1,'feed-force','Article Force','https://example.com/force/1','Description',1,0,0,1,1);
  `)
  const activate = () => {
    ports.coordinator.prepareSpace(1, SPACE)
    return ports.coordinator.markActive(1)
  }
  return { ...ports, database, root, path, sql, activate }
}

/** 个别用例会在同一路径重开数据库，按后进先出顺序释放。 */
const afterEachCleanup: Array<() => void> = []
afterEach(() => {
  for (const dispose of afterEachCleanup.splice(0).reverse()) dispose()
})

describe('DesktopLibrarySyncMutationCapture', () => {
  it('force-emits complete current fields instead of an empty UPSERT diff', () => {
    const { activate, capture, runtime } = fixture()
    activate()
    expect(capture.library.bootstrapCurrentLibraryState(1)).toBe(true)
    const rows = runtime.outbox.listPendingOutbox(SPACE)
    const payload = (type: string) => JSON.parse(rows.find(row => row.entityType === type)!.payloadJson)
    expect(payload('group')).toMatchObject({ fields: { name: 'Default' } })
    expect(payload('feed')).toMatchObject({
      fields: { name: 'Feed Force', url: 'https://example.com/force', sourceType: 'rss' }
    })
    expect(payload('article')).toMatchObject({
      fields: {
        title: 'Article Force', url: 'https://example.com/force/1',
        isUnread: true, isStarred: false, isReadLater: false
      }
    })
    expect(rows.every(row => row.mutationType === 'UPSERT')).toBe(true)
    expect(capture.library.bootstrapCurrentLibraryState(1)).toBe(false)
  })

  it('keeps unbound writes local and does not include siblings or body cache in a scoped edit', () => {
    const { library, capture, sql, runtime, activate, secrets } = fixture()
    library.setArticleStarred('article-force', true)
    expect(library.getArticleById('article-force')?.isStarred).toBe(true)
    expect(secrets.snapshot()).toEqual({})
    activate()
    const group = library.getCurrentDefaultGroup()
    const prepare = vi.spyOn(sql, 'prepare')
    capture.library.capture(1, () => sql.prepare('UPDATE groups SET name=? WHERE id=?').run('Edited', group.id),
      { groupIds: [group.id] })
    expect(prepare.mock.calls.some(([query]) => /FROM (?:feeds|articles)\b/i.test(query))).toBe(false)
    const article = library.getArticleById('article-force')!
    prepare.mockClear()
    library.upsertArticle({ ...article, title: 'Changed' })
    const selected = prepare.mock.calls.map(([query]) => query).filter(query => /SELECT .*FROM articles/is.test(query))
    expect(selected).toHaveLength(2)
    for (const query of selected) expect(query).not.toMatch(/SELECT \*|full_content_html/i)
    prepare.mockRestore()
    library.upsertArticle({ ...article, title: 'Changed' })
    library.upsertArticle({ ...article, title: 'Only title' })
    const changes = runtime.outbox.listPendingOutbox(SPACE).filter(row => row.entityType === 'article')
    expect(changes).toHaveLength(2)
    expect(JSON.parse(changes[1]!.payloadJson)).toEqual({ fields: { title: 'Only title' } })
    expect(Object.keys(JSON.parse(changes[1]!.observedEntityVersionJson!))).toEqual(['title'])
  })

  it('reserves one witness range per lane batch while freezing the actual preceding Dot', () => {
    const { library, runtime, sql, activate, secrets, witness } = fixture()
    const { actorIncarnationId } = activate()
    sql.exec(`INSERT INTO articles(id,account_id,feed_id,title,created_at,updated_at)
      VALUES('a',1,'feed-force','A',1,1),('b',1,'feed-force','B',1,1)`)
    const writes = vi.spyOn(secrets, 'put')
    library.setArticleStarredBatchForAccount(1, ['a', 'a', 'b', 'missing'], true)
    library.setArticleStarredBatchForAccount(1, ['a', 'b'], true)
    expect(writes).toHaveBeenCalledTimes(1)
    expect(witness.highWater(actorIncarnationId, 'ARTICLE_STATE')).toBe(2)
    const rows = runtime.outbox.listPendingOutbox(SPACE)
    expect(rows.map(row => row.sequence)).toEqual([1, 2])
    expect(JSON.parse(rows[0]!.causalContextJson).lanes).toEqual([])
    expect(JSON.parse(rows[1]!.causalContextJson).lanes).toEqual([
      { replicationLaneId: 'ARTICLE_STATE', actors: [{ actorIncarnationId, prefix: 1 }] }
    ])
  })

  it('rolls back a partially written batch, retains the full reservation and rotates on reopen', () => {
    const { activate, sql, database, witness, library, runtime, path, root, secrets } = fixture(true)
    const { actorIncarnationId } = activate()
    sql.exec(`INSERT INTO articles(id,account_id,feed_id,title,created_at,updated_at) VALUES('a',1,'feed-force','A',1,1);
      CREATE TRIGGER fail_second BEFORE INSERT ON sync_outbox
      WHEN NEW.sequence=2 BEGIN SELECT RAISE(ABORT,'second write failed'); END`)
    expect(() => library.setArticleStarredBatchForAccount(1, ['a', 'article-force'], true)).toThrow('second write failed')
    expect(witness.highWater(actorIncarnationId, 'ARTICLE_STATE')).toBe(2)
    expect(runtime.outbox.listPendingOutbox(SPACE)).toEqual([])
    expect(sql.prepare('SELECT 1 FROM sync_field_version').get()).toBeUndefined()
    expect(sql.prepare('SELECT 1 FROM sync_identity_mapping').get()).toBeUndefined()
    expect(sql.prepare('SELECT 1 FROM articles WHERE is_starred=1').get()).toBeUndefined()
    database.close()
    const reopened = new DesktopDatabase(path)
    afterEachCleanup.push(() => reopened.close())
    const next = libraryMutationFixture(reopened, root, secrets)
    next.library.setArticleStarred('a', true)
    const [row] = next.runtime.outbox.listPendingOutbox(SPACE)
    expect(row!.actorIncarnationId).not.toBe(actorIncarnationId)
    expect(row!.sequence).toBe(1)
  })

  it('does not replay a business callback when the external high-water moves after validation', () => {
    const { capture, sql, activate, witness, runtime } = fixture()
    const { actorIncarnationId } = activate()
    const write = vi.fn(() => {
      sql.exec("UPDATE groups SET name='changed'")
      witness.reserveRange(actorIncarnationId, 'LIBRARY', { previous: 0, last: 1 })
    })
    expect(() => capture.library.capture(1, write)).toThrow(SyncActorRollbackDetectedError)
    expect(write).toHaveBeenCalledTimes(1)
    expect(sql.prepare("SELECT 1 FROM groups WHERE name='changed'").get()).toBeUndefined()
    expect(runtime.outbox.listPendingOutbox(SPACE)).toEqual([])
  })

  it('keeps body references generation-scoped, skips missing rows and rolls back a failed eviction', () => {
    const { library, capture, activate, sql, runtime, blobs } = fixture()
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const id = 'article-force'
    const text = '<p>Cached article</p>'
    expect(library.setArticleFullContentForAccount(1, id, text)).toBe(1)
    const { hash } = articleFullContentBlobRef(text).manifest
    blobs.markMissing(hash)
    library.setArticleFullContent(id, text)
    expect(sql.prepare('SELECT availability_state FROM sync_blob_manifest WHERE hash=?').get(hash)?.availability_state).toBe('READY')
    sql.exec(`CREATE TRIGGER fail_evict BEFORE INSERT ON sync_local_eviction
      BEGIN SELECT RAISE(ABORT,'evict failed'); END`)
    expect(() => library.setArticleFullContent(id, null)).toThrow('evict failed')
    expect(library.getArticleById(id)?.fullContentHtml).toBe(text)
    sql.exec('DROP TRIGGER fail_evict')
    library.deleteFeed('feed-force')
    expect(library.setArticleFullContentForAccount(1, id, text)).toBe(0)
    expect(sql.prepare('SELECT 1 FROM sync_blob_reference').get()).toBeUndefined()
    capture.library.capture(1, () => sql.exec(`
      INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
        VALUES('feed-force',1,'1$origread_app_default_group','Again','https://example.com/force','rss',1,1);
      INSERT INTO articles(id,account_id,feed_id,title,created_at,updated_at) VALUES('article-force',1,'feed-force','Again',1,1)`))
    library.setArticleFullContent(id, text)
    const rows = runtime.outbox.listPendingOutbox(SPACE).filter(row => row.mutationType === 'FIELD_SET')
    expect(rows.map(row => row.entityGeneration)).toEqual([0, 1])
    expect(rows[1]!.observedEntityVersionJson).toBe('{}')
    expect(rows[1]!.payloadJson).not.toContain(text)
    expect(JSON.parse(rows[1]!.payloadJson).blobRefs[0].referenceKind).toBe(SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND)
  })

  it('keeps private source input locally and stops at the export boundary', () => {
    const { library, activate, capture, runtime } = fixture()
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const source = 'https://example.org/feed?access_token=' + randomUUID()
    library.setRssHubSourceUrl('feed-force', source)
    expect(library.getRssHubSourceUrl('feed-force')).toBe(source)
    const builder = new DesktopOperationBuilder(runtime, { strictAuth: false })
    expect(() => builder.buildPending(SPACE)).toThrow(/CREDENTIAL_REQUIRED: sourceUrl/)
    expect(runtime.outbox.listPendingOutbox(SPACE).some(row => row.entityType === 'rsshub_subscription_source')).toBe(true)
  })

  it('repairs feed-scoped settings once and preserves unrelated rules', () => {
    const { activate, sql, root, capture, runtime, library } = fixture()
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const filters = new ArticleFilterRepository(join(root, 'filters.json'), sql)
    const preferences = new WebsiteParsePreferenceRepository(new SqliteConfigDocument({
      database: sql, legacyFile: join(root, 'preferences.json')
    }))
    const feedId = 'feed-force'
    capture.config.capture(1, { type: 'filter_rule', store: filters }, () => {
      filters.add('global')
      filters.add('local', 'KEYWORD', feedId)
    })
    capture.config.capture(1, { type: 'website_parse_preference', store: preferences, feedIds: new Set([feedId]) },
      () => preferences.setDynamicRenderingEnabled(feedId, true))
    library.deleteFeed(feedId)
    const reconciler = new DesktopFeedScopedConfigReconciler(runtime, capture.config, { filters, preferences })
    reconciler.reconcile(SPACE)
    reconciler.reconcile(SPACE)
    expect(filters.getAll().map(rule => rule.keyword)).toEqual(['global'])
    expect(preferences.get(feedId)).toBeNull()
    const deleted = runtime.outbox.listPendingOutbox(SPACE).filter(row => row.mutationType === 'GLOBAL_DELETE')
    expect(deleted.map(row => row.entityType).sort()).toEqual(['article','feed','filter_rule','website_parse_preference'])
  })

  it('restores a file-only preference document including device state when Outbox fails', () => {
    const { activate, capture, sql, root } = fixture()
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const store = new WebsiteParsePreferenceRepository(join(root, 'external.json'))
    const feedId = 'feed-force'
    store.setPreferredRule(feedId, 'rule', 'Rule')
    const raw = store.exportRawState()
    sql.exec(`CREATE TRIGGER fail_config BEFORE INSERT ON sync_outbox
      WHEN NEW.replication_lane_id='CONFIG' BEGIN SELECT RAISE(ABORT,'CONFIG failed'); END`)
    expect(() => capture.config.capture(1, {
      type: 'website_parse_preference', store, feedIds: new Set([feedId])
    }, () => store.delete(feedId))).toThrow('CONFIG failed')
    expect(store.exportRawState()).toBe(raw)
  })
})

describe('Local mutation identity and rollback boundaries', () => {
  it('observes pending Dots of the retired actor but never a reservation lost to rollback', () => {
    const { activate, runtime, library, witness } = fixture()
    const { actorIncarnationId } = activate()
    library.setArticleUnread('article-force', false)
    library.setArticleStarred('article-force', true)
    expect(() => library.transaction(() => {
      library.setArticleReadLater('article-force', true)
      throw new Error('cancel edit')
    })).toThrow('cancel edit')
    expect(witness.highWater(actorIncarnationId, 'ARTICLE_STATE')).toBe(3)
    library.setArticleStarred('article-force', false)
    const next = runtime.outbox.listPendingOutbox(SPACE).find(row => row.actorIncarnationId !== actorIncarnationId)!
    expect(next.sequence).toBe(1)
    expect(JSON.parse(next.causalContextJson).lanes).toContainEqual({
      replicationLaneId: 'ARTICLE_STATE', actors: [{ actorIncarnationId, prefix: 2 }]
    })
  })

  it('does not make recovery depend on the old invalid default-group deletion', () => {
    const { activate, runtime, capture, library, state, identities, allocator } = fixture()
    const context = activate()
    const { actorIncarnationId } = context
    capture.library.bootstrapCurrentLibraryState(1)
    const group = identities.findByLocalId(SPACE, 'group', library.getCurrentDefaultGroup().id)!
    // 重现旧客户端仅写出错误删除、默认组业务行仍在的持久状态。
    const invalid = allocator.allocate(context, 'LIBRARY', { entityType: 'group', entitySyncId: group.syncId,
      entityGeneration: group.generation, mutationType: 'GLOBAL_DELETE', payloadJson: '{}' })
    state.recordTombstone({
      syncSpaceId: SPACE, entityType: 'group', entitySyncId: group.syncId, generation: group.generation,
      versionToken: SyncVersionToken.operation(actorIncarnationId, 'LIBRARY', invalid.sequence)
    })
    expect(capture.library.bootstrapCurrentLibraryState(1)).toBe(true)
    const restored = runtime.outbox.listPendingOutbox(SPACE).find(row => row.entityType === 'group' && row.entityGeneration === 1)!
    expect(restored.actorIncarnationId).not.toBe(actorIncarnationId)
    expect(JSON.parse(restored.causalContextJson).lanes).toContainEqual({
      replicationLaneId: 'LIBRARY', actors: [{ actorIncarnationId, prefix: invalid.sequence - 1 }]
    })
  })

  it('does not re-sign the destination group for a new or moved feed', () => {
    const { activate, capture, library, sql, runtime } = fixture()
    sql.exec("INSERT INTO groups(id,account_id,name) VALUES('target',1,'Target')")
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const feed = library.getFeedById('feed-force')!
    library.upsertFeed({ ...feed, id: 'other', url: 'https://example.com/other', groupId: 'target' })
    library.upsertFeed({ ...feed, groupId: 'target' })
    const rows = runtime.outbox.listPendingOutbox(SPACE)
    expect(rows.filter(row => row.entityType === 'group')).toHaveLength(2)
    const move = rows.filter(row => row.entityType === 'feed').at(-1)!
    expect(JSON.parse(move.payloadJson)).toEqual({ fields: { groupSyncId: expect.any(String), groupGeneration: 0 } })
  })

  it('cleans one alias component with one Dot, including an unmapped owner and its body', () => {
    const { activate, runtime, capture, library, identities, aliases, sql, blobs } = fixture()
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const original = identities.findByLocalId(SPACE, 'article', 'article-force')!
    const sibling = 'article-sibling'
    aliases.applyEdge(SPACE, { targetEntityType: 'article', leftSyncId: original.syncId, rightSyncId: sibling,
      leftGeneration: 0, rightGeneration: 0 })
    const ref = articleFullContentBlobRef('body')
    blobs.registerManifest(ref.manifest)
    for (const generation of [0, 1]) blobs.addReference(SPACE, {
      replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article', ownerEntitySyncId: sibling,
      ownerEntityGeneration: generation, referenceKind: ref.referenceKind, hash: ref.manifest.hash
    })
    library.deleteFeed('feed-force')
    const deletes = runtime.outbox.listPendingOutbox(SPACE).filter(row => row.mutationType === 'GLOBAL_DELETE')
    expect(deletes.filter(row => row.entityType === 'article')).toHaveLength(1)
    const history = sql.prepare("SELECT entity_sync_id,source_operation_id FROM sync_entity_tombstone WHERE entity_type='article'").all()
    expect(history.map(row => row.entity_sync_id).sort()).toEqual([original.syncId, sibling].sort())
    expect(new Set(history.map(row => row.source_operation_id)).size).toBe(1)
    expect(sql.prepare('SELECT owner_entity_generation FROM sync_blob_reference').all()).toEqual([{ owner_entity_generation: 1 }])
  })

  it('keeps cache cleanup local and recovers missing child deletes only for the current feed generation', () => {
    const { activate, capture, library, sql, runtime, identities, state } = fixture()
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const article = identities.findByLocalId(SPACE, 'article', 'article-force')!
    const parent = state.fields.find({
      syncSpaceId: SPACE, entityType: 'article', entitySyncId: article.syncId, fieldId: 'feedSyncId'
    })!
    const generation = state.fields.find({
      syncSpaceId: SPACE, entityType: 'article', entitySyncId: article.syncId, fieldId: 'feedGeneration'
    })!
    identities.insertMapping({ ...article, syncId: 'different-parent-generation', localId: 'missing-older' })
    state.fields.upsert({ ...parent, entitySyncId: 'different-parent-generation' })
    state.fields.upsert({ ...generation, entitySyncId: 'different-parent-generation', valueJson: '1' })
    library.deleteArticlesByFeed('feed-force')
    expect(sql.prepare('SELECT 1 FROM articles').get()).toBeUndefined()
    expect(runtime.outbox.listPendingOutbox(SPACE).some(row => row.mutationType === 'GLOBAL_DELETE')).toBe(false)
    library.deleteFeed('feed-force')
    const deletes = runtime.outbox.listPendingOutbox(SPACE).filter(row => row.mutationType === 'GLOBAL_DELETE')
    const children = deletes.filter(row => row.entityType === 'article')
    expect(children.map(row => row.entitySyncId)).toEqual([article.syncId])
    const feed = deletes.find(row => row.entityType === 'feed')!
    expect(JSON.parse(feed.causalContextJson).lanes).toContainEqual({ replicationLaneId: 'ARTICLE_STATE',
      actors: [{ actorIncarnationId: children[0]!.actorIncarnationId, prefix: children[0]!.sequence }] })
  })

  it('recreates deterministic config after a remote deletion arrived without a mapping', () => {
    const { activate, capture, library, identities, state, runtime } = fixture()
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const feed = identities.findByLocalId(SPACE, 'feed', 'feed-force')!
    const type = 'rsshub_subscription_source'
    const config = configRuleSyncId(type, feed.syncId)
    state.recordTombstone({
      syncSpaceId: SPACE, entityType: type, entitySyncId: config, generation: 4,
      versionToken: SyncVersionToken.operation('peer', 'CONFIG', 1)
    })
    library.setRssHubSourceUrl('feed-force', 'rsshub://new/route')
    expect(identities.findBySyncId(SPACE, type, config)?.generation).toBe(5)
    expect(runtime.outbox.listPendingOutbox(SPACE).find(row => row.entitySyncId === config)?.entityGeneration).toBe(5)
  })

  it('does not echo a sparse alias preference or its explicit absent successor', () => {
    const { activate, capture, identities, state, aliases, root, runtime } = fixture()
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const feed = identities.findByLocalId(SPACE, 'feed', 'feed-force')!
    const store = new WebsiteParsePreferenceRepository(join(root, 'prefs.json'))
    const type = 'website_parse_preference'
    const source = { type, store, feedIds: new Set([feed.localId]) } as const
    const sibling = 'other-feed'
    aliases.applyEdge(SPACE, { targetEntityType: 'feed', leftSyncId: feed.syncId, rightSyncId: sibling,
      leftGeneration: feed.generation, rightGeneration: feed.generation })
    const version = (feedSyncId: string, sequence: number, fields: object) => {
      const entitySyncId = configRuleSyncId(type, feedSyncId)
      if (sequence <= 2) identities.insertMapping({ ...feed, entityType: type, syncId: entitySyncId, localId: feedSyncId, canonicalKey: null })
      state.fields.upsert({
        syncSpaceId: SPACE, entityType: type, entitySyncId, entityGeneration: 0, fieldId: 'preference',
        valueJson: JSON.stringify({ feedSyncId, feedGeneration: feed.generation, ...fields }),
        versionToken: SyncVersionToken.operation('remote', 'CONFIG', sequence),
        logicalClock: sequence, updatedAt: sequence, sourceOperationId: null
      })
    }
    version(feed.syncId, 1, { preferredRuleId: 'previous' })
    version(sibling, 2, { dynamicRenderingEnabled: true })
    store.setDynamicRenderingEnabled(feed.localId, true)
    expect(capture.config.reconcile(1, source)).toBe(0)
    version(sibling, 3, { __syncAbsent: true })
    store.delete(feed.localId)
    expect(capture.config.reconcile(1, source)).toBe(0)
    expect(runtime.outbox.listPendingOutbox(SPACE).filter(row => row.entityType === type)).toEqual([])
  })

  it('restores both file documents when the second sidecar fails and removes legacy feed keys on success', () => {
    const { activate, sql, root, capture, runtime, identities } = fixture()
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const feed = identities.findByLocalId(SPACE, 'feed', 'feed-force')!
    const filters = new ArticleFilterRepository(join(root, 'filters.json'))
    const preferences = new WebsiteParsePreferenceRepository(join(root, 'pref.json'))
    capture.config.capture(1, { type: 'filter_rule', store: filters }, () => filters.add('legacy', 'KEYWORD', feed.syncId))
    const rule = runtime.outbox.listPendingOutbox(SPACE).find(row => row.entityType === 'filter_rule')!
    expect(JSON.parse(rule.payloadJson).fields.feedSyncId).toBe(feed.syncId)
    preferences.setDynamicRenderingEnabled(feed.localId, true)
    const before = [filters.exportRawState(), preferences.exportRawState()]
    const reconciler = new DesktopFeedScopedConfigReconciler(runtime, capture.config, { filters, preferences })
    sql.exec(`CREATE TRIGGER fail_preference BEFORE INSERT ON sync_outbox
      WHEN NEW.entity_type='website_parse_preference' BEGIN SELECT RAISE(ABORT,'preference failed'); END`)
    const cleanup = () => reconciler.cleanup(1, new Set([feed.localId]))
    expect(cleanup).toThrow('preference failed')
    expect([filters.exportRawState(), preferences.exportRawState()]).toEqual(before)
    expect(runtime.outbox.listPendingOutbox(SPACE).some(row => row.mutationType === 'GLOBAL_DELETE')).toBe(false)
    sql.exec('DROP TRIGGER fail_preference')
    cleanup()
    expect(filters.getAll()).toEqual([])
    expect(preferences.getUserSyncState(feed.localId)).toBeNull()
  })
})

/** 真实本机创世输入，不经旧空间补发写入父字段。 */
function nativeGenesis(profile: ReturnType<typeof fixture>) {
  const { runtime, coordinator, secrets, root, sql } = profile
  const signingKeys = new DesktopSyncDeviceSigningKeyStore(secrets)
  const store = new SyncPagedSnapshotStore(sql)
  const service = new DesktopGenesisSnapshotService({
    runtime, coordinator, signingKeys, signer: new DesktopSyncOperationSigner(runtime, signingKeys),
    articleFilters: new ArticleFilterRepository(join(root, 'filters.json'), sql),
    operationBuilder: new DesktopOperationBuilder(runtime), pagedGenesis: { store }
  })
  return { service, store }
}

/** 两天后已越过正常快照回收的保留时间。 */
const AFTER_RETENTION_MS = 48 * 60 * 60 * 1000

describe('Article relation evidence after local cleanup', () => {
  it.each(['paged', 'legacy'])('uses the original %s Genesis for old, already-evicted articles', mode => {
    const profile = fixture()
    const { runtime, sql, library, identities, state, aliases } = profile
    const { service } = nativeGenesis(profile)
    const input = { localAccountId: 1, syncSpaceId: SPACE }
    if (mode === 'paged') service.runPaged(input)
    else service.run(input)
    const id = identities.findByLocalId(SPACE, 'article', 'article-force')!.syncId
    expect(state.fields.find({ syncSpaceId: SPACE, entityType: 'article', entitySyncId: id, fieldId: 'feedSyncId' })).toBeNull()
    // 复现旧版已经清空缓存、无私有见证的存量库。
    sql.prepare('DELETE FROM articles WHERE feed_id=? AND account_id=1').run('feed-force')
    expect(runtime.outbox.listPendingOutbox(SPACE)).toEqual([])
    const componentLookup = vi.spyOn(aliases, 'componentMembers')
    library.deleteFeed('feed-force')
    const rows = runtime.outbox.listPendingOutbox(SPACE)
    expect(rows.filter(row => row.entityType === 'article')).toMatchObject([
      { entitySyncId: id, mutationType: 'GLOBAL_DELETE' }
    ])
    expect(rows.filter(row => row.entityType === 'feed')).toMatchObject([{ mutationType: 'GLOBAL_DELETE' }])
    expect(componentLookup).not.toHaveBeenCalled()
  })

  it('retains actual evictions after a newer native Genesis and normal page GC', async () => {
    const profile = fixture()
    const { sql, runtime, library, identities } = profile
    const { service, store } = nativeGenesis(profile)
    const input = { localAccountId: 1, syncSpaceId: SPACE, now: Date.now() }
    const first = service.runPaged(input)
    const id = identities.findByLocalId(SPACE, 'article', 'article-force')!.syncId
    const keys = () => sql.prepare('SELECT key FROM app_settings WHERE key GLOB ?').all(EVICTED_PARENT_PREFIX + '*')
    const notify = vi.fn()
    const changes = new ConfigurationChanges(sql, notify)
    try {
      library.deleteArticlesByFeed('feed-force')
      await Promise.resolve()
      expect(notify).not.toHaveBeenCalled()
    } finally { changes.stop() }
    expect(keys()).toHaveLength(1)
    expect(runtime.outbox.listPendingOutbox(SPACE)).toEqual([])
    const next = service.runPaged({ ...input, now: input.now + 1 })
    expect(store.lifecycle.collect({ space: SPACE, now: input.now + AFTER_RETENTION_MS, protected: new Set() })).toBe(1)
    expect(store.find(first.snapshotBundleId)).toBeNull()
    expect(store.find(next.snapshotBundleId)?.state).toBe('VERIFIED')
    expect(sql.prepare('SELECT 1 FROM sync_paged_snapshot_record WHERE record_json LIKE ?')
      .get('%' + EVICTED_PARENT_PREFIX + '%')).toBeUndefined()
    const fallback = vi.spyOn(runtime.snapshots, 'observedArticleBundles')
    library.deleteFeed('feed-force')
    expect(fallback).not.toHaveBeenCalled()
    expect(runtime.outbox.listPendingOutbox(SPACE).filter(row => row.entityType === 'article')).toMatchObject([
      { entitySyncId: id, mutationType: 'GLOBAL_DELETE' }
    ])
    expect(keys()).toHaveLength(0)
  })

  it('rolls back a failed witness write and deletes a raw-cut child before any page is published', () => {
    const profile = fixture()
    const { coordinator, sql, runtime, library } = profile
    const { service } = nativeGenesis(profile)
    coordinator.prepareSpace(1, SPACE)
    coordinator.beginGenesisCapture(1, 'unpublished')
    service.backfillIdentitiesForSpace(SPACE, 1)
    const cut = coordinator.captureGenesisCut(1)
    new SyncRawSnapshotFreeze(sql).capture(cut.crossDbCutId)
    sql.exec(`CREATE TRIGGER fail_witness BEFORE INSERT ON app_settings
      WHEN NEW.key GLOB '${EVICTED_PARENT_PREFIX}*' BEGIN SELECT RAISE(ABORT,'witness failed'); END`)
    expect(() => library.deleteNonStarredArticlesForAccount(1)).toThrow('witness failed')
    expect(library.getArticleById('article-force')).not.toBeNull()
    sql.exec('DROP TRIGGER fail_witness')
    library.deleteNonStarredArticlesForAccount(1)
    expect(runtime.outbox.listPendingOutbox(SPACE)).toEqual([])
    expect(runtime.snapshots.observedArticleBundles(SPACE)).toEqual({ paged: [], legacy: [] })
    library.deleteFeed('feed-force')
    expect(runtime.outbox.listPendingOutbox(SPACE).filter(row => row.entityType === 'article')).toMatchObject([
      { mutationType: 'GLOBAL_DELETE' }
    ])
  })

  it('uses the later alias move, not the first matching feed or the unrelated generation winner', () => {
    const { activate, capture, sql, library, runtime, identities, aliases, state } = fixture()
    sql.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
      VALUES('target',1,'1$origread_app_default_group','Target','https://example.com/target','rss',1,1)`)
    const { actorIncarnationId } = activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const article = identities.findByLocalId(SPACE, 'article', 'article-force')!
    const target = identities.findByLocalId(SPACE, 'feed', 'target')!
    aliases.applyEdge(SPACE, { targetEntityType: 'article', leftSyncId: article.syncId, rightSyncId: 'moved',
      leftGeneration: 0, rightGeneration: 0 })
    const relation = {
      syncSpaceId: SPACE, entityType: 'article', entitySyncId: 'moved', entityGeneration: 0,
      versionToken: SyncVersionToken.operation('remote', 'ARTICLE_STATE', 1), sourceOperationId: null,
      causalContextJson: JSON.stringify({ schemaVersion: 1, lanes: [
        { replicationLaneId: 'ARTICLE_STATE', actors: [{ actorIncarnationId, prefix: 1 }] }
      ] }), logicalClock: 1, updatedAt: 1
    }
    state.fields.upsert({ ...relation, fieldId: 'feedSyncId', valueJson: JSON.stringify(target.syncId) })
    state.fields.upsert({ ...relation, fieldId: 'feedGeneration', valueJson: '"0"' })
    state.fields.upsert({ ...relation, fieldId: 'feedGeneration', valueJson: '3',
      versionToken: SyncVersionToken.operation('remote', 'ARTICLE_STATE', 2) })
    sql.exec("UPDATE articles SET feed_id='target' WHERE id='article-force'")
    library.deleteArticlesByFeed('target')
    library.deleteFeed('feed-force')
    const childDeletes = () => runtime.outbox.listPendingOutbox(SPACE).filter(row =>
      row.entityType === 'article' && row.mutationType === 'GLOBAL_DELETE')
    expect(childDeletes()).toHaveLength(0)
    library.deleteFeed('target')
    expect(childDeletes()).toHaveLength(1)
    expect(sql.prepare("SELECT COUNT(*) AS n FROM sync_entity_tombstone WHERE entity_type='article'").get()?.n).toBe(2)
  })

  it('does not turn a different physical alias slot into a new edit when its own old value is still stored', () => {
    const { activate, capture, sql, root, identities, aliases, runtime } = fixture()
    sql.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
      VALUES('second',1,'1$origread_app_default_group','Second','https://example.com/second','rss',1,1)`)
    activate()
    capture.library.bootstrapCurrentLibraryState(1)
    const first = identities.findByLocalId(SPACE, 'feed', 'feed-force')!
    const second = identities.findByLocalId(SPACE, 'feed', 'second')!
    const store = new WebsiteParsePreferenceRepository(new SqliteConfigDocument({
      database: sql, legacyFile: join(root, 'preferences.json')
    }))
    const source = { type: 'website_parse_preference', store, feedIds: new Set([first.localId, second.localId]) } as const
    // 旧资料在建立别名之前已分别保存两行；此后没有用户编辑，不应凭漂移回填重签旧值。
    capture.config.capture(1, source, () => store.setPreferredRule(first.localId, 'original'))
    capture.config.capture(1, source, () => store.setPreferredRule(second.localId, 'winner'))
    aliases.applyEdge(SPACE, { targetEntityType: 'feed', leftSyncId: first.syncId, rightSyncId: second.syncId,
      leftGeneration: 0, rightGeneration: 0 })
    expect(capture.config.reconcile(1, source)).toBe(0)
    expect(store.getUserSyncState(first.localId)?.preferredRuleId).toBe('original')
    expect(runtime.outbox.listPendingOutbox(SPACE).filter(row => row.entityType === source.type)).toHaveLength(2)
  })
})
