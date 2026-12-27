import { DatabaseSync, StatementSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { libraryMutationFixture } from '../../../tests/helpers/library-mutation-fixture'
import { JsonRuleRepository } from '../sources/json/json-rule-repository'
import { WebsiteRuleRepository } from '../sources/website/website-rule-repository'
import { DesktopExternalConfigReconciler } from './desktop-external-config-reconciler'
import { applyMigrations } from '../database/migrations'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { SqliteConfigDocument } from '../sources/config-document'
import { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import { DesktopSyncBusinessApplier } from './desktop-sync-business-applier'
import { SyncApplyCoordinator, SyncApplyDeferredError } from './sync-apply-coordinator'
import { articleFullContentBlobRef } from './sync-blob-payload'
import { configRuleSyncId } from './sync-canonical-identity'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { canonicalJsonValue, operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'
import { PAGED_SNAPSHOT_FORMAT, type SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import { MemorySecretStore } from '../security/secret-store'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { makeAuth } from './server/server-auth-fixture'
import { encodeGenesisFrontiers } from './sync-genesis-codec'
import { verifyPagedOperationEvidence } from './sync-paged-operation-evidence'
import { mergePagedEntities } from './sync-paged-recovery-entities'
import { requirePagedEntityGraph } from './sync-paged-entity-graph'
import { SyncPagedSnapshotCapture } from './sync-paged-snapshot-capture'
import { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { pagedSnapshotRoot, pagedSnapshotSigningMaterial } from './sync-paged-snapshot-wire'
import { SyncSnapshotPageWriter } from './sync-snapshot-page-writer'
import { completeSnapshotSources } from './sync-snapshot-source-completion'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { DesktopSyncAliasResolver } from './sync-alias-protocol'
import { SyncVersionResolver, SyncVersionToken } from './sync-version-token'

/** 复活的父订阅不是零代，可检查 PENDING 当前操作是否仍能找到自己声明的真实代次。 */
const GENERATION = 2

/** 声明独立 Dot，使测试的保留候选与实际操作身份完全一致。 */
function operation(sequence: number, payload: object, extra: Partial<SyncOperationRecord> = {}): SyncOperationRecord {
  const actor = extra.actorIncarnationId ?? 'peer'
  const lane = extra.replicationLaneId ?? 'ARTICLE_STATE'
  return {
    operationId: operationId({ syncSpaceId: 'space', actorIncarnationId: actor, replicationLaneId: lane, sequence }),
    syncSpaceId: 'space', authorDeviceId: 'remote', actorIncarnationId: actor,
    replicationLaneId: lane, sequence, logicalClock: sequence, causalContextJson: '{}', dependencyDotsJson: '[]',
    entityType: 'article', entitySyncId: 'remote-article', entityGeneration: 0, operationType: 'UPSERT',
    payloadSchemaVersion: 1, payloadJson: JSON.stringify(payload), schemaVersion: 1, authGrantId: null, authEpoch: 0,
    createdWallClock: 1, payloadHash: '', signingDigest: '', authorSignature: null, buildStatus: 'SIGNED',
    createdAt: 1, updatedAt: 1, ...extra
  }
}

/** 业务、配置、正文和元数据共用本例真实投影及 SQLite 事务，失败不写 APPLIED。 */
function fixture() {
  const db = new DatabaseSync(':memory:')
  const directory = mkdtempSync(join(tmpdir(), 'sync-projection-'))
  applyMigrations(db)
  db.exec(`INSERT INTO sync_local_space_binding(local_account_id,sync_space_id,lifecycle_state,created_at,updated_at)
      VALUES(1,'space','ACTIVE',1,1);
    INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
      VALUES('feed',1,'1$origread_app_default_group','Feed','https://example.com/rss','rss',1,1);`)
  db.prepare(`INSERT INTO sync_identity_mapping(sync_space_id,entity_type,local_id,sync_id,generation,created_at,updated_at)
      VALUES('space','feed','feed','remote-feed',?,1,1)`).run(GENERATION)
  const state = new SyncStateRepository(db)
  const runtime = new SyncRuntimeRepository(db)
  const files = new DesktopSyncLocalBlobStore(directory)
  const filters = new ArticleFilterRepository(join(directory, 'filters.json'), db)
  const preferences = new WebsiteParsePreferenceRepository(new SqliteConfigDocument({
    database: db, legacyFile: join(directory, 'preferences.json')
  }))
  const business = new DesktopSyncBusinessApplier(db, state, { files, filters, preferences })
  const coordinator = new SyncApplyCoordinator(runtime, state, business)
  // 收件先持久化，投影失败时保留 PENDING 供重放。
  const apply = (op: SyncOperationRecord) => {
    runtime.insertOperationIgnore(op)
    state.insertInbox(op, JSON.stringify(op), 1)
    runtime.writeTransaction(() => {
      business.apply(op)
      state.markApplied(op.operationId, 2)
    })
  }
  // 每个用例独立持有临时文件，关闭数据库后再清理。
  const close = () => {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
  return { db, state, files, directory, filters, preferences, coordinator, apply, close }
}

/** 代表双方正式捕获的十二字段增量，包含可空字段和正文摘要。 */
function article(sequence: number) {
  return operation(sequence, { fields: {
    feedSyncId: 'remote-feed', feedGeneration: GENERATION, title: '新闻' + sequence,
    url: 'https://example.com/' + sequence, author: null, publishedAt: sequence,
    description: '摘要', contentHtml: '内容', imageUrl: null, isUnread: sequence === 1,
    isStarred: sequence !== 1, isReadLater: false
  } })
}

it('revives Feed and Article on their original local keys and ignores late writes to the deleted generations', () => {
  const { db, apply, state, close } = fixture()
  try {
    const feed = { entityType: 'feed', entitySyncId: 'remote-feed', entityGeneration: GENERATION, replicationLaneId: 'LIBRARY' as const }
    apply(article(1))
    const original = db.prepare('SELECT id FROM articles').get()!.id
    apply(operation(2, {}, { operationType: 'GLOBAL_DELETE' }))
    apply(operation(1, {}, { ...feed, operationType: 'GLOBAL_DELETE' }))
    expect(db.prepare('SELECT id FROM articles').get()).toBeUndefined()
    expect(db.prepare("SELECT id FROM feeds WHERE id='feed'").get()).toBeUndefined()
    apply(operation(2, { name: '复活订阅', url: 'https://example.com/new', sourceType: 'rss' },
      { ...feed, entityGeneration: GENERATION + 1 }))
    apply(operation(3, { feedSyncId: feed.entitySyncId, feedGeneration: GENERATION + 1, title: '复活文章' }, { entityGeneration: 1 }))
    apply(operation(3, { name: '旧订阅' }, feed))
    apply(article(4))
    expect(db.prepare('SELECT id,name FROM feeds WHERE id=?').get('feed')).toEqual({ id: 'feed', name: '复活订阅' })
    expect(db.prepare('SELECT id,title,feed_id FROM articles').get()).toEqual({ id: original, title: '复活文章', feed_id: 'feed' })
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'feed', entitySyncId: 'remote-feed', fieldId: 'name'
    })?.entityGeneration).toBe(GENERATION + 1)
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'article', entitySyncId: 'remote-article', fieldId: 'title'
    })?.entityGeneration).toBe(1)
    expect(db.prepare('SELECT entity_type,generation FROM sync_entity_tombstone ORDER BY entity_type').all())
      .toEqual([{ entity_type: 'article', generation: 0 }, { entity_type: 'feed', generation: GENERATION }])
  } finally { close() }
})

it('applies all twelve winners using one history scan and one article update, including a nonzero parent', () => {
  const { db, apply, close } = fixture()
  try {
    apply(article(1))
    // 统计执行而非 SQL 编译次数，预编译语句重复访问也能被发现。
    const reads = vi.spyOn(StatementSync.prototype, 'iterate')
    const writes = vi.spyOn(StatementSync.prototype, 'run')
    try {
      apply(article(2))
      const queries = reads.mock.contexts.map(stmt => (stmt as StatementSync).sourceSQL)
      expect(queries.filter(sql => sql.includes('FROM sync_operation_log') && sql.includes('UNION ALL'))).toHaveLength(1)
      expect(writes.mock.contexts.filter(stmt => /UPDATE articles SET/.test((stmt as StatementSync).sourceSQL))).toHaveLength(1)
    } finally {
      reads.mockRestore()
      writes.mockRestore()
    }
    expect(db.prepare('SELECT title,feed_id,is_unread,is_starred FROM articles').get())
      .toEqual({ title: '新闻2', feed_id: 'feed', is_unread: 0, is_starred: 1 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM sync_field_candidate').get()?.n).toBe(24)
  } finally { close() }
})

it('keeps the current body reference when an older body arrives, and defers a missing winning body', () => {
  const { db, files, apply, state, close } = fixture()
  try {
    apply(article(1))
    const body = (order: number, text: string) => {
      const ref = articleFullContentBlobRef(text)
      return operation(order, { field: ref.field, value: ref.manifest.hash, blobRefs: [ref] }, { operationType: 'FIELD_SET' })
    }
    const ref = articleFullContentBlobRef('最新内容')
    files.putUtf8Text(ref, '最新内容')
    apply(body(3, '最新内容'))
    apply(body(2, '旧内容'))
    const missing = body(4, '暂缺')
    expect(() => apply(missing)).toThrow('BLOB_MISSING:')
    expect(state.findInbox(missing.operationId)?.state).toBe('PENDING')
    expect(db.prepare('SELECT hash FROM sync_blob_reference').all()).toEqual([{ hash: ref.manifest.hash }])
    expect(db.prepare('SELECT full_content_html FROM articles').get()?.full_content_html).toBe('最新内容')
  } finally { close() }
})

it('reselects the whole revoked tail from retained candidates after the preceding log was collected', () => {
  const { db, apply, state, coordinator, close } = fixture()
  try {
    const original = article(1)
    apply(original)
    state.markAuthorizationStable(original.operationId, 'accepted')
    db.prepare('DELETE FROM sync_operation_log WHERE operation_id=?').run(original.operationId)
    apply(article(2))
    apply(operation(3, { field: 'title', value: '撤销编辑' }, { operationType: 'FIELD_SET' }))
    const result = coordinator.applyRevocationRollback('space', { newEpoch: 1, coverage: {} })
    expect(result.rolledBackFields).toHaveLength(12)
    expect(db.prepare('SELECT title,is_unread,is_starred FROM articles').get())
      .toEqual({ title: '新闻1', is_unread: 1, is_starred: 0 })
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'article', entitySyncId: 'remote-article', fieldId: 'title'
    })?.sourceOperationId).toBe(original.operationId)
  } finally { close() }
})

it('preserves Genesis provenance and rejects a corrupted rollback envelope atomically', () => {
  const { db, state, apply, coordinator, close } = fixture()
  try {
    const base = article(1)
    apply(base)
    state.markAuthorizationStable(base.operationId, 'accepted')
    const token = SyncVersionToken.genesis('frozen', { lane: 'ARTICLE_STATE', entitySyncId: 'remote-article', fieldId: 'isStarred' })
    state.fields.upsert({ ...state.fields.find({
      syncSpaceId: 'space', entityType: 'article', entitySyncId: 'remote-article', fieldId: 'isStarred'
    })!,
      versionToken: token, sourceOperationId: null, causalContextJson: null, logicalClock: null })
    const op = operation(2, { field: 'isStarred', value: true }, { operationType: 'FIELD_SET' })
    apply(op)
    db.exec("DELETE FROM sync_field_candidate WHERE field_id='isStarred'; DELETE FROM sync_operation_log WHERE sequence=1")
    const baseline = db.prepare("SELECT value_json FROM sync_field_rollback_baseline WHERE field_id='isStarred'").get()
    const update = db.prepare("UPDATE sync_field_rollback_baseline SET value_json=? WHERE field_id='isStarred'")
    update.run(JSON.stringify({ __syncRollbackBaselineV2: true, versionToken: 'broken', valueJson: 'false' }))
    const rollback = () => coordinator.applyRevocationRollback('space', { deviceId: 'remote', coverage: {} })
    expect(rollback).toThrow('Unknown Sync VersionToken')
    expect(state.findInbox(op.operationId)?.state).toBe('APPLIED')
    expect(db.prepare('SELECT is_starred FROM articles').get()?.is_starred).toBe(1)
    update.run(String(baseline!.value_json))
    rollback()
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'article', entitySyncId: 'remote-article', fieldId: 'isStarred'
    })?.versionToken).toBe(token)
    expect(db.prepare('SELECT is_starred FROM articles').get()?.is_starred).toBe(0)
  } finally { close() }
})

it('retains the Feed scope of a filter through an unrelated field update and restores absent user preference', () => {
  const { apply, filters, preferences, coordinator, state, close } = fixture()
  try {
    const feed = { feedSyncId: 'remote-feed', feedGeneration: GENERATION }
    const rule = { entityType: 'filter_rule', entitySyncId: 'rule', replicationLaneId: 'CONFIG' as const }
    const create = operation(1, { fields: { ...feed, keyword: '广告', enabled: true } }, rule)
    apply(create)
    state.markAuthorizationStable(create.operationId, 'checkpoint')
    const change = operation(2, { field: 'enabled', value: false }, { ...rule, operationType: 'FIELD_SET' })
    apply(change)
    expect(filters.getByFeed('feed')[0]?.enabled).toBe(false)
    const type = 'website_parse_preference'
    const id = configRuleSyncId(type, feed.feedSyncId)
    const preference = { entityType: type, entitySyncId: id, replicationLaneId: 'CONFIG' as const }
    const clear = operation(3, { preference: { ...feed, __syncAbsent: true } }, preference)
    apply(clear)
    state.markAuthorizationStable(clear.operationId, 'checkpoint')
    apply(operation(4, { preference: { ...feed, dynamicRenderingEnabled: true } }, preference))
    expect(preferences.getUserSyncState('feed')?.dynamicRenderingEnabled).toBe(true)
    coordinator.applyRevocationRollback('space', { deviceId: 'remote', coverage: {} })
    expect(filters.getByFeed('feed')[0]?.enabled).toBe(true)
    expect(preferences.getUserSyncState('feed')).toBeNull()
  } finally { close() }
})

it('does not turn malformed property changes into empty updates or null fields', () => {
  const { db, apply, close } = fixture()
  try {
    apply(article(1))
    expect(() => apply(operation(2, { field: 'author' }, { operationType: 'FIELD_SET' }))).toThrow(SyncApplyDeferredError)
    expect(() => apply(operation(3, {}, { payloadJson: '{' }))).toThrow(SyntaxError)
    expect(db.prepare('SELECT COUNT(*) AS n FROM sync_field_candidate').get()?.n).toBe(12)
  } finally { close() }
})

/** 使用真实所有者和覆盖前缀，使快照字段走验签与授权验证，而非仅检查键名。 */
function feedSource(local: ReturnType<typeof fixture>, values: object) {
  const { db, state } = local
  const keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const profile = { syncSpaceId: 'space', authorDeviceId: 'remote', ownerDeviceId: 'remote', authEpoch: 0 }
  state.registerPeer({ syncSpaceId: 'space', deviceId: 'remote', publicKeySpkiBase64: keys.publicKeySpkiBase64('remote'),
    status: 'ACTIVE', authEpoch: 0, updatedAt: 1 })
  const runtime = new SyncRuntimeRepository(db)
  const root = makeAuth(keys, { ...profile, objectType: 'SPACE_ROOT', payload: {} })
  const coverage = { LIBRARY: { peer: 1 } }
  const checkpoint = makeAuth(keys, { ...profile, objectType: 'AUTH_STABILITY_CHECKPOINT', authSequence: 1,
    payload: { acceptedPrefixByActorLane: coverage } })
  new DesktopAuthLedgerService(runtime, state).append('space', [root, checkpoint])
  db.exec(`INSERT INTO sync_identity_mapping(sync_space_id,entity_type,local_id,sync_id,generation,created_at,updated_at)
    VALUES('space','group','1$origread_app_default_group','remote-group',0,1,1)`)
  const payloadJson = canonicalJsonValue(values)
  const unsigned = operation(1, values, {
    entityType: 'feed', entitySyncId: 'remote-feed', entityGeneration: GENERATION, replicationLaneId: 'LIBRARY',
    operationType: 'targetGroupId' in values ? 'RELATION_SET' : 'UPSERT', authGrantId: root.authObjectId,
    causalContextJson: '{"lanes":[],"schemaVersion":1}', payloadJson, payloadHash: sha256Hex(payloadJson)
  })
  const signed = { ...unsigned, signingDigest: operationSigningDigest(unsigned),
    authorSignature: keys.signBase64('remote', operationSigningMaterial(unsigned)) }
  return { runtime, coverage, keys, signed }
}

/** 从原操作捕获历史并经真实页库读回，篡改用例仅替换一条字段记录的身份。 */
function captured(local: ReturnType<typeof fixture>, source: ReturnType<typeof feedSource>, corrupt: boolean) {
  const { db: database, state, coordinator: apply } = local
  const { runtime, coverage, keys, signed } = source
  const store = new SyncPagedSnapshotStore(database)
  const snapshotBundleId = 'feed-proof'
  store.beginCapture({ snapshotBundleId, syncSpaceId: 'space', now: 1 })
  const writer = new SyncSnapshotPageWriter({ snapshotBundleId, storage: store })
  const cut = { genesisSessionId: 'session', syncSpaceId: 'space', genesisBaselineId: 'base', crossDbCutId: 'cut', capturedAt: 1,
    laneFrontiers: { AUTH: {}, CORE_META: {}, CONFIG: {}, AI_HISTORY: {}, ARTICLE_STATE: {}, ...coverage } }
  const capture = new SyncPagedSnapshotCapture({ database, runtime, state, cut, writer, store, snapshotBundleId })
  capture.retainHistory()
  capture.append({ lane: 'LIBRARY', kind: 'ENTITY', value: { entityType: 'group', entitySyncId: 'remote-group',
    generation: 0, fields: { name: 'Parent' } } })
  capture.append({ lane: 'LIBRARY', kind: 'ENTITY', value: { entityType: 'feed', entitySyncId: signed.entitySyncId,
    generation: GENERATION, fields: { groupSyncId: 'remote-group', groupGeneration: 0 } } })
  capture.appendCandidates({ lane: 'LIBRARY', entityType: 'feed', entitySyncId: signed.entitySyncId, generation: GENERATION })
  if (corrupt) {
    const field = state.fields.find({
      syncSpaceId: 'space', entityType: 'feed', entitySyncId: signed.entitySyncId, fieldId: 'groupSyncId'
    })!
    capture.appendVersion({ lane: 'LIBRARY', value: { ...field, entityGeneration: GENERATION + 1 } })
  }
  const manifest: SyncPagedSnapshotManifest = {
    formatVersion: PAGED_SNAPSHOT_FORMAT, snapshotBundleId, syncSpaceId: 'space', sourceSnapshotBundleId: snapshotBundleId,
    snapshotClass: 'WORKING', genesisBaselineId: cut.genesisBaselineId, crossDbCutId: cut.crossDbCutId, policyHash: 'policy',
    capturedAt: 1, lanes: writer.finish({ LIBRARY: encodeGenesisFrontiers(coverage) }), coverage, requiredCoreShardIds: [],
    authStabilityCheckpoint: null, coverageCommitment: null, authorDeviceId: 'remote', rootHash: '', authorSignature: ''
  }
  const rooted = { ...manifest, rootHash: pagedSnapshotRoot(manifest) }
  const input = { manifest: { ...rooted, authorSignature: keys.signBase64('remote', pagedSnapshotSigningMaterial(rooted)) }, store }
  verifyPagedOperationEvidence({ database, runtime, state, apply }, input)
  return input
}

it.each([
  { title: '旧名称', groupId: 'remote-group', sourceType: 'RSS' },
  { feedSyncId: 'remote-feed', feedGeneration: GENERATION, targetGroupId: 'remote-group', targetGroupGeneration: 0 }
])('proves original and derived Feed keys without mutating the signed source: %o', values => {
  const local = fixture()
  const { db, state, apply, close } = local
  try {
    const source = feedSource(local, values)
    apply(source.signed)
    const input = captured(local, source, false)
    const versions = state.fields.listCandidates('space')
    const names = versions.map(row => row.fieldId)
    expect(names).toEqual(expect.arrayContaining([...Object.keys(values), 'groupSyncId']))
    if ('title' in values) {
      expect(names).toContain('name')
      expect(db.prepare('SELECT name,source_type FROM feeds WHERE id=?').get('feed')).toEqual({ name: values.title, source_type: 'rss' })
      expect(state.fields.find({
        syncSpaceId: 'space', entityType: 'feed', entitySyncId: 'remote-feed', fieldId: 'sourceType'
      })?.valueJson).toBe('"RSS"')
    }
    const complete = () => completeSnapshotSources(db, state, { ...input, now: 10,
      requirePrepared: () => expect(db.isTransaction).toBe(true) })
    expect(complete).toThrow('SNAPSHOT_EFFECT_PENDING')
    for (const row of versions) state.fields.upsert(row)
    complete()
    expect(state.findInbox(source.signed.operationId)?.state).toBe('APPLIED')
  } finally { close() }
})

it('rejects a different field generation even with the original valid author signature', () => {
  const local = fixture()
  try {
    const source = feedSource(local, { groupId: 'remote-group' })
    local.apply(source.signed)
    expect(() => captured(local, source, true)).toThrow('field identity differs from original signed operation')
  } finally { local.close() }
})

it.each([
  { entityType: 'article', entitySyncId: 'remote-article', entityGeneration: GENERATION },
  { entityType: 'feed', entitySyncId: 'other-feed', entityGeneration: GENERATION },
  { entityType: 'feed', entitySyncId: 'remote-feed', entityGeneration: GENERATION + 1 }
])('cannot move a different Feed or generation using a relation from %o', owner => {
  const { state, apply, close } = fixture()
  try {
    const payload = { feedSyncId: 'remote-feed', feedGeneration: GENERATION, toSyncId: 'remote-group' }
    const op = operation(1, payload, { ...owner, replicationLaneId: 'LIBRARY', operationType: 'RELATION_SET' })
    expect(() => apply(op)).toThrow(SyncApplyDeferredError)
    expect(state.fields.listCandidates('space')).toHaveLength(0)
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'feed', entitySyncId: 'remote-feed', fieldId: 'groupSyncId'
    })).toBeNull()
  } finally { close() }
})

/** 同一代只有第一个身份持有本地映射，第二个身份单独保留签名寄存器。 */
function sharedRow(local: ReturnType<typeof fixture>, type: 'article' | 'feed'): void {
  const generation = type === 'feed' ? GENERATION : 0
  if (type === 'article') {
    local.db.exec(`INSERT INTO articles(id,account_id,feed_id,title,created_at,updated_at)
        VALUES('article',1,'feed','初始',1,1);
      INSERT INTO sync_identity_mapping(sync_space_id,entity_type,local_id,sync_id,generation,created_at,updated_at)
        VALUES('space','article','article','remote-article',0,1,1)`)
  }
  new DesktopSyncAliasResolver(local.db, local.state).applyEdge('space', {
    targetEntityType: type, leftSyncId: 'remote-' + type, rightSyncId: 'alias-' + type,
    leftGeneration: generation, rightGeneration: generation
  })
}

it.each(['first', 'second', 'both'])('uses all live aliases and restores the first unpolluted value: %s', mode => {
  const local = fixture()
  const { db, state, coordinator, apply, close } = local
  try {
    sharedRow(local, 'article')
    const high = operation(1, { field: 'isStarred', value: true }, { operationType: 'FIELD_SET',
      actorIncarnationId: 'first', authorDeviceId: 'first', logicalClock: 10 })
    const low = operation(1, { field: 'isStarred', value: false }, { operationType: 'FIELD_SET',
      actorIncarnationId: 'second', authorDeviceId: 'second', logicalClock: 9, entitySyncId: 'alias-article' })
    apply(high)
    apply(low)
    const value = () => db.prepare("SELECT is_starred FROM articles WHERE id='article'").get()?.is_starred
    expect(value()).toBe(1)
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'article', entitySyncId: 'alias-article', fieldId: 'isStarred'
    })?.sourceOperationId).toBe(low.operationId)
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'article', entitySyncId: 'remote-article', fieldId: 'isStarred'
    })?.sourceOperationId).toBe(high.operationId)
    if (mode === 'both') coordinator.applyRevocationRollback('space', { newEpoch: 1, coverage: {} })
    else {
      coordinator.applyRevocationRollback('space', { deviceId: mode, coverage: {} })
      expect(value()).toBe(mode === 'second' ? 1 : 0)
      coordinator.applyRevocationRollback('space', { deviceId: mode === 'first' ? 'second' : 'first', coverage: {} })
    }
    expect(value()).toBe(0)
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'article', entitySyncId: 'alias-article', fieldId: 'isStarred'
    })).toBeNull()
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'article', entitySyncId: 'remote-article', fieldId: 'isStarred'
    })).toBeNull()
  } finally { close() }
})

it.each([false, true])('reselects an earlier concurrent body when the new operation only observed the previous winner: aliases=%s', aliases => {
  const local = fixture()
  const { files, db, apply, close } = local
  try {
    sharedRow(local, 'article')
    const refs = ['A','B','C'].map(text => articleFullContentBlobRef(text))
    for (const [i, actor] of ['A','B','C'].entries()) {
      const ref = refs[i]!
      files.putUtf8Text(ref, actor)
      const observed = { lanes: [{ replicationLaneId: 'ARTICLE_STATE', actors: [{ actorIncarnationId: 'A', prefix: 1 }] }] }
      const op = operation(1, { field: ref.field, value: ref.manifest.hash, blobRefs: [ref] }, {
        actorIncarnationId: actor, logicalClock: [10, 9, 1][i]!, operationType: 'FIELD_SET',
        entitySyncId: aliases && actor === 'B' ? 'alias-article' : 'remote-article',
        causalContextJson: actor === 'C' ? JSON.stringify(observed) : '{}'
      })
      apply(op)
      expect(db.prepare("SELECT full_content_html FROM articles WHERE id='article'").get()?.full_content_html)
        .toBe(actor === 'C' ? 'B' : 'A')
    }
    expect(db.prepare('SELECT hash FROM sync_blob_reference WHERE owner_entity_sync_id=?')
      .get(aliases ? 'alias-article' : 'remote-article')?.hash).toBe(refs[1]!.manifest.hash)
  } finally { close() }
})

it.each(['remote-feed', 'alias-feed'])('deletes only one configuration register and reprojects the remaining Feed alias: %s', deleted => {
  const local = fixture()
  const { apply, preferences, close } = local
  try {
    sharedRow(local, 'feed')
    const type = 'website_parse_preference'
    const create = (id: string, logicalClock: number) => operation(1, {
      preference: { feedSyncId: id, feedGeneration: GENERATION, preferredRuleId: id }
    }, { replicationLaneId: 'CONFIG', entityType: type, entitySyncId: configRuleSyncId(type, id), actorIncarnationId: id, logicalClock })
    apply(create('remote-feed', 9))
    apply(create('alias-feed', 10))
    expect(preferences.getUserSyncState('feed')?.preferredRuleId).toBe('alias-feed')
    const remove = (id: string) => operation(2, {}, { replicationLaneId: 'CONFIG', entityType: type,
      entitySyncId: configRuleSyncId(type, id), actorIncarnationId: id, operationType: 'GLOBAL_DELETE' })
    apply(remove(deleted))
    const survivor = deleted === 'remote-feed' ? 'alias-feed' : 'remote-feed'
    expect(preferences.getUserSyncState('feed')?.preferredRuleId).toBe(survivor)
    apply(remove(survivor))
    expect(preferences.getUserSyncState('feed')).toBeNull()
  } finally { close() }
})

/** 两个已有独立偏好的真实来源在建边后收到 A 的删除，B 是当前唯一的逻辑配置。 */
function preferencePair(local: ReturnType<typeof fixture>) {
  const { db, directory, apply, preferences } = local
  db.exec(`INSERT INTO feeds(id,account_id,group_id,name,url,source_type,created_at,updated_at)
    VALUES('second',1,'1$origread_app_default_group','Second','https://example.com/second','rss',1,1)`)
  db.prepare(`INSERT INTO sync_identity_mapping(sync_space_id,entity_type,local_id,sync_id,generation,created_at,updated_at)
    VALUES('space','feed','second','alias-feed',?,1,1)`).run(GENERATION)
  const { coordinator, runtime, capture } = libraryMutationFixture({ connection: db }, directory)
  coordinator.prepareSpace(1, 'space')
  coordinator.markActive(1)
  capture.library.bootstrapCurrentLibraryState(1)
  preferences.restoreRawState(JSON.stringify({ items: [{ feedId: 'feed', lastScore: 4 }, { feedId: 'second', lastScore: 7 }] }))
  const reconciler = new DesktopExternalConfigReconciler(runtime, capture.config, {
    preferences, website: new WebsiteRuleRepository(join(directory, 'website.json')),
    json: new JsonRuleRepository(join(directory, 'json.json'))
  })
  const type = 'website_parse_preference' as const
  const change = (id: string, deleted: boolean) => operation(deleted ? 2 : 1,
    deleted ? {} : { preference: { feedSyncId: id, feedGeneration: GENERATION, preferredRuleId: id } },
    { replicationLaneId: 'CONFIG', entityType: type, entitySyncId: configRuleSyncId(type, id),
      actorIncarnationId: id, operationType: deleted ? 'GLOBAL_DELETE' : 'UPSERT' })
  apply(change('remote-feed', false))
  apply(change('alias-feed', false))
  apply(operation(1, { targetEntityType: 'feed', leftSyncId: 'remote-feed', rightSyncId: 'alias-feed',
    leftGeneration: GENERATION, rightGeneration: GENERATION }, { entityType: 'alias_edge', replicationLaneId: 'CORE_META' }))
  apply(change('remote-feed', true))
  const pending = () => runtime.outbox.listPendingOutbox('space').filter(row => row.entityType === type)
  return { capture, reconciler, type, change, pending }
}

it('projects sequential preference deletes to both actual alias feeds without re-signing stale device state', () => {
  const local = fixture()
  const { apply, preferences, close } = local
  try {
    const { reconciler, change, pending } = preferencePair(local)
    expect(preferences.getUserSyncState('feed')?.preferredRuleId).toBe('alias-feed')
    expect(preferences.getUserSyncState('second')?.preferredRuleId).toBe('alias-feed')
    expect(reconciler.reconcile('space')).toBe(0)
    apply(change('alias-feed', true))
    expect(preferences.getUserSyncState('feed')).toBeNull()
    expect(preferences.getUserSyncState('second')).toBeNull()
    expect(preferences.get('feed')?.lastScore).toBe(4)
    expect(preferences.get('second')?.lastScore).toBe(7)
    expect(reconciler.reconcile('space')).toBe(0)
    expect(pending()).toHaveLength(0)
  } finally { close() }
})

it.each(['edited', null])('projects the explicit B preference %s once and never revives A during reconciliation', rule => {
  const local = fixture()
  const { preferences, close } = local
  try {
    const { capture, reconciler, type, pending } = preferencePair(local)
    expect(reconciler.reconcile('space')).toBe(0)
    const source = { type, store: preferences, feedIds: new Set(['second']) } as const
    capture.config.capture(1, source, () => preferences.setPreferredRule('second', rule))
    for (const id of ['feed', 'second']) expect(preferences.getUserSyncState(id)?.preferredRuleId ?? null).toBe(rule)
    expect(preferences.get('feed')?.lastScore).toBe(4)
    expect(preferences.get('second')?.lastScore).toBe(7)
    expect(reconciler.reconcile('space')).toBe(0)
    expect(pending()).toMatchObject([{ entitySyncId: configRuleSyncId(type, 'alias-feed'),
      entityGeneration: 0, mutationType: rule ? 'UPSERT' : 'GLOBAL_DELETE' }])
  } finally { close() }
})

it('still captures a genuine external edit to the deleted preference on A', () => {
  const local = fixture()
  try {
    const { reconciler, type, pending } = preferencePair(local)
    local.preferences.setPreferredRule('feed', 'external')
    expect(reconciler.reconcile('space')).toBe(1)
    expect(pending()).toMatchObject([{ entitySyncId: configRuleSyncId(type, 'remote-feed'),
      entityGeneration: 1, mutationType: 'UPSERT' }])
    expect(JSON.parse(pending()[0]!.payloadJson).fields.preference.preferredRuleId).toBe('external')
  } finally { local.close() }
})

it('unpacks a wrapped relation identically for apply, signature evidence and retained history', () => {
  const local = fixture()
  try {
    const source = feedSource(local, { feedSyncId: 'remote-feed', fields: { groupSyncId: 'remote-group', groupGeneration: 0 } })
    const op = { ...source.signed, operationType: 'RELATION_SET' as const }
    const signed = { ...op, signingDigest: operationSigningDigest(op),
      authorSignature: source.keys.signBase64('remote', operationSigningMaterial(op)) }
    local.apply(signed)
    captured(local, { ...source, signed }, false)
    expect(local.state.fields.find({
      syncSpaceId: 'space', entityType: 'feed', entitySyncId: 'remote-feed', fieldId: 'groupSyncId'
    })?.valueJson).toBe('"remote-group"')
    const invalid = operation(2, { feedSyncId: 'remote-feed', fromSyncId: 'other', fields: { groupSyncId: 'remote-group' } },
      { entityType: 'feed', entityGeneration: GENERATION, entitySyncId: 'remote-feed', operationType: 'RELATION_SET', replicationLaneId: 'LIBRARY' })
    expect(() => local.apply(invalid)).toThrow('Feed relation owner mismatch')
  } finally { local.close() }
})

/** 以已验签的真实来源和持久化页库重建订阅实体，随后校验组依赖。 */
function recoverFeed(local: ReturnType<typeof fixture>, input: ReturnType<typeof captured>) {
  const { store, manifest } = input
  const localId = manifest.snapshotBundleId
  const workId = 'merged-feed'
  const lane = 'LIBRARY'
  store.beginCapture({ snapshotBundleId: workId, syncSpaceId: 'space', now: 1 })
  mergePagedEntities({ database: local.db, store, localId, targetId: localId, workId, lanes: [lane] })
  requirePagedEntityGraph(store, workId)
  const filter = { snapshotBundleId: workId, lane, entityType: 'feed', entitySyncId: 'remote-feed' }
  const feed = store.records({ ...filter, kind: 'ENTITY' }).next().value!
  expect(feed.value.fields).toMatchObject({ groupSyncId: 'remote-group', groupGeneration: 0 })
  const field = [...store.records({ ...filter, kind: 'FIELD_VERSION', fieldId: 'groupGeneration' })]
    .find(record => record.value.versionToken === SyncVersionToken.operation('peer', lane, 1))!
  expect(field.value.valueJson).toBe('"0"')
  expect(field.value.sourceOperation).toMatchObject({ entitySyncId: 'remote-feed' })
}

it.each([true, false])('restores only a verified original sourceType and string generation from an old database: verified=%s', verified => {
  const local = fixture()
  const { db, apply, state, close } = local
  try {
    const source = feedSource(local, { sourceType: 'RSS', groupSyncId: 'remote-group', groupGeneration: '0' })
    apply(source.signed)
    for (const table of ['sync_field_version', 'sync_field_candidate']) {
      db.prepare('UPDATE ' + table + ' SET value_json=? WHERE field_id=?').run('"rss"', 'sourceType')
      db.prepare('UPDATE ' + table + ' SET value_json=? WHERE field_id=?').run('0', 'groupGeneration')
    }
    if (!verified) {
      db.prepare('UPDATE sync_operation_log SET author_signature=? WHERE operation_id=?').run('invalid', source.signed.operationId)
      expect(() => captured(local, source, false)).toThrow('AUTH_FAILED')
    } else recoverFeed(local, captured(local, source, false))
    const rows = state.fields.listCandidates('space')
    expect(rows.find(row => row.fieldId === 'sourceType')?.valueJson).toBe(verified ? '"RSS"' : '"rss"')
    expect(rows.find(row => row.fieldId === 'groupGeneration')?.valueJson).toBe(verified ? '"0"' : '0')
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: 'feed', entitySyncId: 'remote-feed', fieldId: 'sourceType'
    })?.valueJson).toBe(verified ? '"RSS"' : '"rss"')
  } finally { close() }
})

/** 任意两条不同作者的并发候选都互不观察，全部进入极大集合。 */
const CONCURRENT_CANDIDATES = 128

it('resolves a wide concurrent frontier with pairwise final comparisons rather than a quadratic replay', () => {
  const local = fixture()
  const { state, close, apply } = local
  const comparison = vi.spyOn(SyncVersionResolver, 'resolve')
  try {
    sharedRow(local, 'feed')
    for (let index = 1; index <= CONCURRENT_CANDIDATES; index++) {
      const actor = 'actor-' + index
      state.fields.retain({ syncSpaceId: 'space', entityType: 'feed', entitySyncId: 'remote-feed',
        entityGeneration: GENERATION, fieldId: 'name', valueJson: JSON.stringify(actor), logicalClock: index,
        sourceOperationId: operationId({ syncSpaceId: 'space', actorIncarnationId: actor, replicationLaneId: 'LIBRARY', sequence: 1 }),
        causalContextJson: '{}',
        versionToken: SyncVersionToken.operation(actor, 'LIBRARY', 1), updatedAt: 1 })
    }
    apply(operation(1, { field: 'name', value: 'low' }, { entityType: 'feed', entitySyncId: 'alias-feed',
      entityGeneration: GENERATION, replicationLaneId: 'LIBRARY', operationType: 'FIELD_SET' }))
    expect(local.db.prepare('SELECT name FROM feeds WHERE id=?').get('feed')?.name).toBe('actor-' + CONCURRENT_CANDIDATES)
    expect(comparison.mock.calls).toHaveLength(CONCURRENT_CANDIDATES)
    expect(comparison.mock.calls.every(([candidates]) => candidates.length === 2)).toBe(true)
  } finally {
    comparison.mockRestore()
    close()
  }
})

it('retains the original local name when both provisional Feed aliases are revoked after reordering', () => {
  const local = fixture()
  const { db, coordinator, apply, close } = local
  try {
    sharedRow(local, 'feed')
    const change = (id: string, name: string, clock: number) => operation(1, { field: 'name', value: name }, {
      entityType: 'feed', entitySyncId: id, entityGeneration: GENERATION, replicationLaneId: 'LIBRARY',
      operationType: 'FIELD_SET', actorIncarnationId: id, authorDeviceId: id, logicalClock: clock
    })
    apply(change('alias-feed', '领先名称', 10))
    apply(change('remote-feed', '备选名称', 9))
    db.exec("UPDATE sync_inbox_operation SET received_at=0 WHERE actor_incarnation_id='remote-feed'")
    const name = () => db.prepare('SELECT name FROM feeds WHERE id=?').get('feed')?.name
    expect(name()).toBe('领先名称')
    coordinator.applyRevocationRollback('space', { deviceId: 'alias-feed', coverage: {} })
    expect(name()).toBe('备选名称')
    coordinator.applyRevocationRollback('space', { deviceId: 'remote-feed', coverage: {} })
    expect(name()).toBe('Feed')
  } finally { close() }
})

/** 第三个作者只观察到了第一个作者，所以它虽然败选，仍会改变可见胜者。 */
function observesFirst(lane: string) {
  return JSON.stringify({ lanes: [{ replicationLaneId: lane, actors: [{ actorIncarnationId: 'A', prefix: 1 }] }] })
}

it('keeps rejected snapshot Dots out of Applied and Retained after rebase, recovery and another write', () => {
  const { db, state, apply, coordinator, close } = fixture()
  try {
    const lane = 'ARTICLE_STATE'
    const scope = { space: 'space', lane, actor: 'peer' }
    const first = article(1)
    apply(first)
    state.markAuthorizationStable(first.operationId, 'checkpoint')
    state.upsertCoverage(scope, { stableGcPrefix: 1 })
    apply(operation(2, { field: 'isStarred', value: true }, { operationType: 'FIELD_SET' }))
    const snapshot = { ARTICLE_STATE: { peer: 2 } }
    state.rebaseSnapshotCoverage(scope.space, snapshot)
    coordinator.applyRevocationRollback(scope.space, { deviceId: 'remote', coverage: { ARTICLE_STATE: { peer: 1 } } })
    const coverage = () => state.getCoverage(scope.space)
    expect(coverage().applied.ARTICLE_STATE?.peer).toBe(1)
    expect(coverage().retained.ARTICLE_STATE?.peer).toBe(1)
    // 安装 journal 可能持有撤销前的前缀，不能在恢复时越过已经确认的拒绝。
    state.rebaseSnapshotCoverage(scope.space, snapshot)
    state.upsertCoverage(scope, { appliedPrefix: 2, retainedPrefix: 2 })
    expect(coverage().applied.ARTICLE_STATE?.peer).toBe(1)
    expect(coverage().retained.ARTICLE_STATE?.peer).toBe(1)
    // 旧库曾将已拒绝的工作快照前缀写回 Applied，恢复入口必须按持久 Inbox 重建。
    db.prepare('UPDATE sync_coverage SET applied_prefix=snapshot_prefix WHERE actor_incarnation_id=?').run(scope.actor)
    coordinator.applyPending(scope.space)
    expect(coverage().applied.ARTICLE_STATE?.peer).toBe(1)
    apply(operation(3, { field: 'isReadLater', value: true }, { operationType: 'FIELD_SET' }))
    expect(coverage().applied.ARTICLE_STATE?.peer).toBe(1)
    expect(coverage().retained.ARTICLE_STATE?.peer).toBe(1)
    expect(coverage().stableGc.ARTICLE_STATE?.peer).toBe(1)
    expect(coverage().snapshot.ARTICLE_STATE?.peer).toBe(2)
    expect(coverage().received.ARTICLE_STATE?.peer).toBe(3)
    expect(state.processedPrefix(scope.space, lane, scope.actor)).toBe(3)
  } finally { close() }
})

it.each([false, true])('repairs a directly rejected legacy Dot without business rollback; stale Retained=%s', staleRetained => {
  const { db, state, apply, close } = fixture()
  try {
    const lane = 'ARTICLE_STATE'
    const first = article(1)
    apply(first)
    state.markAuthorizationStable(first.operationId, 'checkpoint')
    state.upsertCoverage({ space: 'space', lane, actor: 'peer' }, { stableGcPrefix: 1 })
    const refused = operation(2, { field: 'isStarred', value: true }, { operationType: 'FIELD_SET' })
    new SyncRuntimeRepository(db).insertOperationIgnore(refused)
    state.insertInbox(refused, JSON.stringify(refused))
    state.markRejected(refused.operationId, { reason: 'AUTH_REVOKED', digest: 'rejected:' + refused.operationId })
    expect(state.findInbox(refused.operationId)).toMatchObject({ state: 'REJECTED', authorizationState: 'PROVISIONAL_AUTHORIZED' })
    state.rebaseSnapshotCoverage('space', { ARTICLE_STATE: { peer: 2, other: 5 }, LIBRARY: { peer: 3 } })
    // 旧安装器会无条件用快照覆盖 Applied，拒绝记录仍是未曾物化的普通终态。
    db.prepare(`UPDATE sync_coverage SET applied_prefix=snapshot_prefix,
      retained_prefix=CASE WHEN ? THEN snapshot_prefix ELSE retained_prefix END
      WHERE sync_space_id=? AND replication_lane_id=? AND actor_incarnation_id=?`).run(Number(staleRetained), 'space', lane, 'peer')
    expect(state.getCoverage('space').applied.ARTICLE_STATE?.peer).toBe(2)
    const reopened = new SyncApplyCoordinator(new SyncRuntimeRepository(db), new SyncStateRepository(db))
    expect(reopened.applyPending('space').appliedOperationIds).toEqual([])
    const coverage = state.getCoverage('space')
    expect(coverage.applied).toEqual({ ARTICLE_STATE: { peer: 1, other: 5 }, LIBRARY: { peer: 3 } })
    expect(state.rejectedForRecovery('space')).toEqual([])
    expect(coverage.retained.ARTICLE_STATE?.peer).toBe(1)
    expect(coverage.received.ARTICLE_STATE?.peer).toBe(2)
    expect(coverage.snapshot.ARTICLE_STATE?.peer).toBe(2)
    expect(coverage.stableGc.ARTICLE_STATE?.peer).toBe(1)
    expect(state.processedPrefix('space', lane, 'peer')).toBe(2)
    expect(db.prepare('SELECT is_starred FROM articles').get()?.is_starred).toBe(0)
  } finally { close() }
})

it('recomputes the stable winner when a revoked losing FIELD_SET had suppressed it', () => {
  const local = fixture()
  const { db, apply, state, coordinator, close } = local
  try {
    sharedRow(local, 'article')
    const change = (actor: string, clock: number, value: boolean) => operation(1, { field: 'isStarred', value }, {
      operationType: 'FIELD_SET', actorIncarnationId: actor, authorDeviceId: actor, logicalClock: clock,
      causalContextJson: actor === 'C' ? observesFirst('ARTICLE_STATE') : '{}'
    })
    const first = change('A', 10, true)
    const second = change('B', 9, false)
    for (const op of [first, second]) {
      apply(op)
      state.markAuthorizationStable(op.operationId, 'checkpoint')
    }
    apply(change('C', 1, false))
    const winner = () => state.fields.find({
      syncSpaceId: 'space', entityType: 'article', entitySyncId: 'remote-article', fieldId: 'isStarred'
    })
    expect(winner()?.sourceOperationId).toBe(second.operationId)
    expect(coordinator.applyRevocationRollback('space', { deviceId: 'C', coverage: {} }).rolledBackFields)
      .toEqual(['article:remote-article:isStarred'])
    expect(winner()?.sourceOperationId).toBe(first.operationId)
    expect(db.prepare("SELECT is_starred FROM articles WHERE id='article'").get()?.is_starred).toBe(1)
  } finally { close() }
})

it('does not resume a revoked field on a newer physical generation', () => {
  const local = fixture()
  const { db, apply, state, coordinator, close } = local
  try {
    sharedRow(local, 'article')
    const edit = operation(1, { field: 'isStarred', value: true }, { operationType: 'FIELD_SET' })
    apply(edit)
    db.prepare("UPDATE sync_identity_mapping SET generation=1 WHERE entity_type='article' AND local_id='article'").run()
    expect(coordinator.applyRevocationRollback('space', { deviceId: 'remote', coverage: {} }).rolledBackFields).toEqual([])
    expect(state.findInbox(edit.operationId)?.state).toBe('REJECTED')
    expect(coordinator.applyPending('space').failedOperationIds).toEqual([])
    expect(db.prepare("SELECT is_starred FROM articles WHERE id='article'").get()?.is_starred).toBe(1)
  } finally { close() }
})

it('includes an incoming losing CONFIG candidate in the physical Feed slot before marking APPLIED', () => {
  const local = fixture()
  const { apply, preferences, state, close } = local
  try {
    sharedRow(local, 'feed')
    const type = 'website_parse_preference'
    const change = (actor: string, logicalClock: number) => {
      const id = actor === 'A' ? 'remote-feed' : 'alias-feed'
      return operation(1, { preference: { feedSyncId: id, feedGeneration: GENERATION, preferredRuleId: actor } },
        { replicationLaneId: 'CONFIG', entityType: type, entitySyncId: configRuleSyncId(type, id),
          actorIncarnationId: actor, logicalClock, causalContextJson: actor === 'C' ? observesFirst('CONFIG') : '{}' })
    }
    const second = change('B', 9)
    apply(change('A', 10))
    apply(second)
    expect(preferences.getUserSyncState('feed')?.preferredRuleId).toBe('A')
    apply(change('C', 1))
    expect(state.fields.find({
      syncSpaceId: 'space', entityType: type, entitySyncId: second.entitySyncId, fieldId: 'preference'
    })?.sourceOperationId).toBe(second.operationId)
    expect(preferences.getUserSyncState('feed')?.preferredRuleId).toBe('B')
  } finally { close() }
})

it.each([true, false])('binds an explicit same-generation group alias only when it is live: %s', live => {
  const { db, apply, state, close } = fixture()
  try {
    db.exec(`INSERT INTO groups(id,account_id,name) VALUES('local-group',1,'Group');
      INSERT INTO sync_identity_mapping(sync_space_id,entity_type,local_id,sync_id,generation,created_at,updated_at)
        VALUES('space','group','local-group','G1',2,1,1)`)
    new DesktopSyncAliasResolver(db, state).applyEdge('space', { targetEntityType: 'group', leftSyncId: 'G1',
      leftGeneration: GENERATION, rightSyncId: 'G2', rightGeneration: GENERATION })
    if (!live) state.recordTombstone({
      syncSpaceId: 'space', entityType: 'group', entitySyncId: 'G2', generation: GENERATION,
      versionToken: 'deleted'
    })
    apply(operation(1, { groupSyncId: 'G2', groupGeneration: GENERATION }, { entityType: 'feed',
      entitySyncId: 'remote-feed', entityGeneration: GENERATION, replicationLaneId: 'LIBRARY' }))
    expect(db.prepare("SELECT group_id FROM feeds WHERE id='feed'").get()?.group_id)
      .toBe(live ? 'local-group' : '1$origread_app_default_group')
  } finally { close() }
})
