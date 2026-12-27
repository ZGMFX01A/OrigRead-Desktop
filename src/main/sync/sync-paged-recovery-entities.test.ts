import { pagedAliasProjection } from './sync-paged-alias-projection'
import { requirePagedEntityGraph } from './sync-paged-entity-graph'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { PAGED_SNAPSHOT_FORMAT, type SyncPagedSnapshotManifest, type SyncSnapshotRecord } from '../../shared/sync-paged-snapshot'
import { toSyncOperationEnvelope } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { MemorySecretStore } from '../security/secret-store'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'
import { mergePagedEntities, type RecoveryIndex } from './sync-paged-recovery-entities'
import { preparePagedRecovery } from './sync-paged-recovery-merge'
import { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { pagedSnapshotRoot } from './sync-paged-snapshot-wire'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncSnapshotPageWriter } from './sync-snapshot-page-writer'
import { snapshotRecordKey } from './sync-snapshot-records'
import { SyncVersionToken } from './sync-version-token'

/** 同一文章域的不同基线应保留独立候选。 */
const LANE = 'ARTICLE_STATE'
/** 一页轻量候选的标准容量，另加一项以覆盖单实体跨页。 */
const PAGE_ROWS = 256
/** 紧凑记录加上此长度的正文后，两条已超过原有 2 MiB 预算。 */
const HALF_BATCH = 1024 * 1024

/** 使用正式页库、派生表和事务，测试结束释放所有输入及私有索引。 */
function fixture(connection?: DatabaseSync): RecoveryIndex {
  const database = connection ?? new DatabaseSync(':memory:')
  if (!connection) onTestFinished(() => database.close())
  const store = new SyncPagedSnapshotStore(database)
  const index = { database, store, localId: 'local', targetId: 'target', workId: 'work', lanes: [LANE] }
  for (const snapshotBundleId of [index.localId, index.targetId, index.workId]) {
    store.beginCapture({ snapshotBundleId, syncSpaceId: 'space', now: 1 })
  }
  return index
}

/** 经过正式业务键、来源池及字段承诺计算，避免直接构造派生结果。 */
function append(index: RecoveryIndex, snapshotBundleId: string, input: Pick<SyncSnapshotRecord, 'kind' | 'value'>): void {
  const key = snapshotRecordKey(input.kind, input.value)
  index.store.writeRecord({ snapshotBundleId, lane: LANE, record: { ...input, key } })
}

/** 测试不同代次的文章仍按同一个同步身份分组。 */
function article(index: RecoveryIndex, bundle: string, input: { id: string; generation?: number }): void {
  append(index, bundle, { kind: 'ENTITY', value: { entityType: 'article', entitySyncId: input.id,
    generation: input.generation ?? 0, fields: { feedSyncId: 'feed' } } })
}

/** 生成不同 Genesis 候选，可显式指定相同基线以构造碰撞。 */
function genesis(index: RecoveryIndex, bundle: string, input: {
  id: string; generation?: number; baseline?: string; value: string | boolean
}): void {
  const fieldId = typeof input.value === 'string' ? 'title' : 'isUnread'
  append(index, bundle, { kind: 'FIELD_VERSION', value: { entityType: 'article', entitySyncId: input.id,
    entityGeneration: input.generation ?? 0, fieldId, valueJson: JSON.stringify(input.value),
    versionToken: SyncVersionToken.genesis(input.baseline ?? bundle, { lane: LANE, entitySyncId: input.id, fieldId }) } })
}

/** 从真实工作索引恢复完整来源，避免仅凭记录数判定候选正确。 */
function output(index: RecoveryIndex, kind: SyncSnapshotRecord['kind']) {
  return [...index.store.records({ snapshotBundleId: index.workId, lane: LANE, kind })].map(record => record.value)
}

/** 显式检查每个阶段实际落盘的断点，重启不依赖原复制器实例。 */
function progress(index: RecoveryIndex) {
  return index.database.prepare('SELECT phase,cursor FROM sync_snapshot_batch_progress WHERE job_id=? ORDER BY phase').all(index.workId)
}

it('两侧单独存在、同代并发、第零代删除和重建分别按当前代裁决', () => {
  const index = fixture()
  for (const source of [index.localId, index.targetId]) {
    article(index, source, { id: source })
    genesis(index, source, { id: source, value: true })
    article(index, source, { id: 'both' })
    genesis(index, source, { id: 'both', value: source === index.localId })
  }
  article(index, index.localId, { id: 'gone' })
  genesis(index, index.localId, { id: 'gone', value: true })
  append(index, index.targetId, { kind: 'TOMBSTONE', value: { entityType: 'article', entitySyncId: 'gone',
    generation: 0, versionToken: SyncVersionToken.operation('actor', LANE, 1), deletedAt: 1 } })
  article(index, index.localId, { id: 'new' })
  genesis(index, index.localId, { id: 'new', value: false })
  article(index, index.targetId, { id: 'new', generation: 1 })
  genesis(index, index.targetId, { id: 'new', generation: 1, value: true })
  mergePagedEntities(index)
  expect(output(index, 'TOMBSTONE')).toMatchObject([{ entitySyncId: 'gone' }])
  expect(output(index, 'FIELD_VERSION').map(value => value.entitySyncId)).toEqual(['both', 'both', 'local', 'new', 'target'])
  expect(output(index, 'ENTITY').map(value => value.fields)).toMatchObject([
    { isUnread: false }, { isUnread: true }, { isUnread: true }, { isUnread: true }
  ])
  expect(progress(index)).toHaveLength(3)
})

it('同 token 不同值显式失败，第二侧和实体断点均不得越过冲突', () => {
  const index = fixture()
  for (const source of [index.localId, index.targetId]) {
    article(index, source, { id: 'collision' })
    genesis(index, source, { id: 'collision', baseline: 'same', value: source === index.localId })
  }
  expect(() => mergePagedEntities(index)).toThrow('conflicting field commitment')
  expect(progress(index)).toHaveLength(1)
  expect(output(index, 'FIELD_VERSION')).toMatchObject([{ valueJson: 'true' }])
  expect(output(index, 'ENTITY')).toEqual([])
})

it('同一实体超过一页候选，第二批写断点失败只回滚该批，重新打开后完整续传', () => {
  const index = fixture()
  article(index, index.localId, { id: 'many' })
  for (let n = 0; n <= PAGE_ROWS; n++) {
    genesis(index, index.localId, { id: 'many', baseline: String(n), value: n !== PAGE_ROWS })
  }
  index.database.exec(`CREATE TEMP TRIGGER fail_next BEFORE INSERT ON sync_snapshot_batch_progress
    WHEN NEW.phase LIKE 'candidates:%' AND EXISTS (SELECT 1 FROM sync_snapshot_batch_progress WHERE phase=NEW.phase)
    BEGIN SELECT RAISE(ABORT,'checkpoint interrupted'); END`)
  expect(() => mergePagedEntities(index)).toThrow('checkpoint interrupted')
  expect(output(index, 'FIELD_VERSION')).toHaveLength(PAGE_ROWS)
  expect(index.database.prepare("SELECT COUNT(*) AS n FROM sync_snapshot_field_index WHERE snapshot_bundle_id='work'").get()?.n).toBe(PAGE_ROWS)
  expect(progress(index)).toHaveLength(1)
  index.database.exec('DROP TRIGGER fail_next')
  const resumed = { ...index, store: new SyncPagedSnapshotStore(index.database) }
  mergePagedEntities(resumed)
  expect(output(resumed, 'FIELD_VERSION')).toHaveLength(PAGE_ROWS + 1)
  expect(output(resumed, 'ENTITY')).toMatchObject([{ fields: { isUnread: false } }])
  const saved = progress(resumed)
  mergePagedEntities(resumed)
  expect(progress(resumed)).toEqual(saved)
})

it('候选按实际字节切批，第二条写失败时第一条和游标已原子保留', () => {
  const index = fixture()
  for (const id of ['a', 'b']) {
    article(index, index.localId, { id })
    genesis(index, index.localId, { id, value: id.repeat(HALF_BATCH) })
  }
  index.database.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON sync_paged_snapshot_record
    WHEN NEW.snapshot_bundle_id='work' AND NEW.entity_sync_id='b' AND NEW.kind='FIELD_VERSION'
    BEGIN SELECT RAISE(ABORT,'second write interrupted'); END`)
  expect(() => mergePagedEntities(index)).toThrow('second write interrupted')
  expect(output(index, 'FIELD_VERSION').map(value => value.entitySyncId)).toEqual(['a'])
  expect(progress(index)).toHaveLength(1)
  expect(output(index, 'ENTITY')).toEqual([])
})

/** 生成真实签名操作，使同一 token 在任一侧丢失日志时仍需保留另一侧完整来源。 */
function signedSource(actor = 'actor') {
  const keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const payloadJson = '{"field":"isStarred","value":true}'
  const operation: SyncOperationRecord = {
    operationId: operationId({ syncSpaceId: 'space', actorIncarnationId: actor, replicationLaneId: LANE, sequence: 1 }),
    syncSpaceId: 'space', authorDeviceId: 'owner',
    actorIncarnationId: actor, replicationLaneId: LANE, sequence: 1, logicalClock: 1,
    causalContextJson: '{"lanes":[],"schemaVersion":1}', dependencyDotsJson: '[]',
    entityType: 'article', entitySyncId: 'signed', entityGeneration: 0, operationType: 'FIELD_SET',
    payloadSchemaVersion: 1, payloadJson, schemaVersion: 1, authGrantId: 'grant', authEpoch: 0,
    createdWallClock: 1, payloadHash: sha256Hex(payloadJson), signingDigest: '', authorSignature: null,
    buildStatus: 'SIGNED', createdAt: 1, updatedAt: 1
  }
  return toSyncOperationEnvelope({ ...operation, signingDigest: operationSigningDigest(operation),
    authorSignature: keys.signBase64(operation.authorDeviceId, operationSigningMaterial(operation)) })
}

/** 模拟同一签名字段在其中一侧已清除原日志的持久化表示。 */
function signedField(envelope: ReturnType<typeof signedSource>, withSource = true) {
  return { kind: 'FIELD_VERSION' as const, value: {
    entityType: 'article', entitySyncId: envelope.entitySyncId, entityGeneration: 0,
    fieldId: 'isStarred', valueJson: 'true', causalContextJson: envelope.causalContextJson,
    logicalClock: envelope.logicalClock, versionToken: SyncVersionToken.operation(envelope.actorIncarnationId, LANE, 1),
    ...(withSource ? { sourceOperation: envelope } : {})
  } }
}

it.each(['local', 'target'])('来源只在 %s：保留签名且同 token 只生成一个派生事实', source => {
  const index = fixture()
  const envelope = signedSource()
  for (const side of [index.localId, index.targetId]) {
    article(index, side, { id: envelope.entitySyncId })
    append(index, side, signedField(envelope, side === source))
  }
  mergePagedEntities(index)
  expect(output(index, 'FIELD_VERSION')).toMatchObject([{ sourceOperation: envelope }])
  expect(output(index, 'ENTITY')).toMatchObject([{ fields: { isStarred: true } }])
  expect(index.database.prepare("SELECT COUNT(*) AS n FROM sync_snapshot_source_link WHERE snapshot_bundle_id='work'").get()?.n).toBe(1)
})

/** 生成没有父依赖的书库快照，直接覆盖恢复计算入口、候选断点和输出页面。 */
function librarySnapshot(index: RecoveryIndex, snapshotBundleId: string): SyncPagedSnapshotManifest {
  const writer = new SyncSnapshotPageWriter({ snapshotBundleId, storage: index.store })
  const lane = 'LIBRARY'
  const identity = { entityType: 'group', entitySyncId: 'group' }
  writer.append({ lane, kind: 'ENTITY', value: { ...identity, generation: 0, fields: { name: snapshotBundleId } } })
  writer.append({ lane, kind: 'FIELD_VERSION', value: { ...identity, entityGeneration: 0,
    fieldId: 'name', valueJson: JSON.stringify(snapshotBundleId),
    versionToken: SyncVersionToken.genesis(snapshotBundleId, { lane, entitySyncId: identity.entitySyncId, fieldId: 'name' }) } })
  const manifest: SyncPagedSnapshotManifest = {
    formatVersion: PAGED_SNAPSHOT_FORMAT, snapshotBundleId, syncSpaceId: 'space', sourceSnapshotBundleId: snapshotBundleId,
    snapshotClass: 'WORKING', genesisBaselineId: snapshotBundleId, crossDbCutId: 'cut', policyHash: 'policy', capturedAt: 1,
    lanes: writer.finish({ LIBRARY: '[{"actorFrontiers":{},"replicationLaneId":"LIBRARY"}]' }), coverage: { LIBRARY: {} },
    requiredCoreShardIds: [], authStabilityCheckpoint: null, coverageCommitment: null,
    authorDeviceId: 'owner', rootHash: '', authorSignature: ''
  }
  return { ...manifest, rootHash: pagedSnapshotRoot(manifest) }
}

it('清理中断后先完成丢弃再重建，工作断点归零且输出和两侧来源不变', () => {
  const index = fixture()
  const { database, store } = index
  const input = { local: librarySnapshot(index, index.localId), target: librarySnapshot(index, index.targetId), now: 1 }
  const deps = { runtime: new SyncRuntimeRepository(database), store,
    createWriter: (snapshotBundleId: string) => new SyncSnapshotPageWriter({ snapshotBundleId, storage: store }) }
  const original = preparePagedRecovery(deps, input)
  const workId = original.snapshotBundleId + ':index'
  expect(progress({ ...index, workId })).toHaveLength(3)
  database.exec(`CREATE TEMP TRIGGER interrupt_discard BEFORE DELETE ON sync_paged_snapshot_record
    WHEN OLD.snapshot_bundle_id LIKE '%:index' BEGIN SELECT RAISE(ABORT,'discard interrupted'); END`)
  expect(() => store.discardCapture(workId)).toThrow('discard interrupted')
  expect(store.find(workId)?.state).toBe('DISCARDING')
  expect(progress({ ...index, workId })).toEqual([])
  database.exec('DROP TRIGGER interrupt_discard')
  expect(preparePagedRecovery(deps, input)).toEqual(original)
  expect(store.find(workId)?.state).toBe('CAPTURING')
  expect(progress({ ...index, workId })).toHaveLength(3)
  store.discardCapture(workId)
  expect(store.find(workId)).toBeNull()
  expect(progress({ ...index, workId })).toEqual([])
  expect([...store.records({ snapshotBundleId: original.snapshotBundleId })]).toHaveLength(3)
  for (const source of [index.localId, index.targetId]) expect([...store.records({ snapshotBundleId: source })]).toHaveLength(2)
})

it('新建同名索引清理旧版遗留的实体断点，已有捕获重试则保留真实进度', () => {
  const index = fixture()
  const { database, store, workId } = index
  store.discardCapture(workId)
  database.prepare('INSERT INTO sync_snapshot_batch_progress VALUES(?,?,?)').run(workId, 'entities:' + LANE,
    JSON.stringify({ type: 'article', id: 'old' }))
  const input = { snapshotBundleId: workId, syncSpaceId: 'space', now: 1 }
  store.beginCapture(input)
  expect(progress(index)).toEqual([])
  article(index, index.localId, { id: 'a' })
  genesis(index, index.localId, { id: 'a', value: false })
  mergePagedEntities(index)
  store.beginCapture(input)
  expect(progress(index)).toHaveLength(2)
  expect(output(index, 'ENTITY')).toMatchObject([{ entitySyncId: 'a' }])
})

/** 在同一个 WAL 页库上保留两条独立连接，覆盖旧读结果与另一写者提交交错。 */
function walPair() {
  const directory = mkdtempSync(join(tmpdir(), 'origread-recovery-'))
  const file = join(directory, 'snapshots.sqlite')
  const first = new DatabaseSync(file)
  first.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
  const second = new DatabaseSync(file)
  onTestFinished(() => {
    second.close()
    first.close()
    rmSync(directory, { recursive: true })
  })
  return { first, second }
}

it('查无同名捕获后另一连接先占用，失败者不能清除其页面、记录、签名和游标', () => {
  const { first, second } = walPair()
  const winner = fixture(second)
  const snapshotBundleId = 'contended'
  const envelope = signedSource()
  article(winner, winner.localId, { id: envelope.entitySyncId })
  append(winner, winner.localId, signedField(envelope))
  const work = { ...winner, workId: snapshotBundleId }
  const bytes = Buffer.from('page')
  // 精确停在真实查询已经结束但首个写入尚未执行的位置，由第二连接完成持久化。
  class ContendedStore extends SyncPagedSnapshotStore {
    override find(bundle: string) {
      const observed = super.find(bundle)
      if (observed || bundle !== snapshotBundleId) return observed
      winner.store.beginCapture({ snapshotBundleId, syncSpaceId: 'space', now: 1 })
      mergePagedEntities(work)
      winner.store.writePage({ snapshotBundleId, lane: LANE, index: 0, bytes })
      winner.store.freezeCapture(snapshotBundleId, '{}')
      return observed
    }
  }
  const loser = new ContendedStore(first)
  expect(() => loser.beginCapture({ snapshotBundleId, syncSpaceId: 'other', now: 2 })).toThrow('SNAPSHOT_CONFLICT')
  expect(first.isTransaction).toBe(false)
  expect(winner.store.find(snapshotBundleId)).toMatchObject({ state: 'FROZEN', syncSpaceId: 'space' })
  expect(winner.store.readPage(snapshotBundleId, LANE, 0)).toEqual(bytes)
  expect(progress(work)).toHaveLength(2)
  expect(output(work, 'FIELD_VERSION')).toMatchObject([{ sourceOperation: envelope }])
  expect(output(work, 'ENTITY')).toMatchObject([{ fields: { isStarred: true } }])
  winner.store.derived.requireComplete(snapshotBundleId)
})

/** 对照两端的原始承诺和轻量索引，逐键核验候选、字段摘要和完整签名池链接。 */
function expectRetained(index: RecoveryIndex, after: string) {
  const fields = index.database.prepare(`SELECT r.record_key,r.content_hash,f.version_token,f.value_digest,l.source_key
    FROM sync_paged_snapshot_record r
    JOIN sync_snapshot_field_index f USING(snapshot_bundle_id,replication_lane_id,record_key)
    LEFT JOIN sync_snapshot_source_link l USING(snapshot_bundle_id,replication_lane_id,record_key)
    WHERE r.snapshot_bundle_id IN (?,?) AND r.kind='FIELD_VERSION' AND r.entity_sync_id>?
    ORDER BY r.record_key`)
  index.store.derived.requireComplete(index.workId)
  expect(fields.all(index.workId, index.workId, '')).toEqual(fields.all(index.localId, index.targetId, after))
}

it('旧版 CAPTURING 断点只完成下一实体本地侧：保留旧证据、补齐对端且不回填已级联删除的实体', () => {
  const { first, second } = walPair()
  const index = fixture(first)
  const deleted = 'deleted'
  const local = signedField(signedSource(index.localId))
  const target = signedField(signedSource(index.targetId))
  for (const side of [index.localId, index.targetId]) {
    article(index, side, { id: deleted })
    genesis(index, side, { id: deleted, value: true })
    article(index, side, { id: 'signed' })
    append(index, side, side === index.localId ? local : target)
  }
  append(index, index.workId, { kind: 'TOMBSTONE', value: { entityType: 'article', entitySyncId: deleted,
    generation: 0, versionToken: SyncVersionToken.operation('parent', LANE, 1), deletedAt: 1 } })
  append(index, index.workId, local)
  // 保留旧版逐实体 phase 的原始属性顺序和未包装的 record_key 游标。
  const old = { lane: LANE, entityType: 'article', entitySyncId: 'signed', generation: 0,
    source: index.localId, target: index.workId }
  const save = first.prepare('INSERT INTO sync_snapshot_batch_progress VALUES(?,?,?)')
  save.run(index.workId, 'entities:' + LANE, JSON.stringify({ type: 'article', id: deleted }))
  save.run(index.workId, 'candidates:' + JSON.stringify(old), snapshotRecordKey(local.kind, local.value))
  const resumed = { ...index, database: second, store: new SyncPagedSnapshotStore(second) }
  resumed.store.beginCapture({ snapshotBundleId: index.workId, syncSpaceId: 'space', now: 2 })
  mergePagedEntities(resumed)
  expectRetained(resumed, deleted)
  expect(output(resumed, 'TOMBSTONE')).toMatchObject([{ entitySyncId: deleted }])
  expect(output(resumed, 'ENTITY')).toMatchObject([{ entitySyncId: 'signed', fields: { isStarred: true } }])
  expect(output(resumed, 'FIELD_VERSION')).toEqual([local.value, target.value])
})

/** 大首条使实体页只提交一个身份，双方候选先行提交整页；重启时原第二页首条进入第一页。 */
function seedShiftedPage(index: RecoveryIndex) {
  const middle = Array.from({ length: PAGE_ROWS - 2 }, (_, n) => 'm-' + n)
  const ids = ['a', ...middle, 'signed', 'z']
  for (const side of [index.localId, index.targetId]) {
    append(index, side, { kind: 'ENTITY', value: { entityType: 'article', entitySyncId: 'a', generation: 0,
      fields: { feedSyncId: 'feed', title: 'a'.repeat(HALF_BATCH * 2) } } })
    for (const id of ids.slice(1)) article(index, side, { id })
    for (const id of ids) genesis(index, side, { id, value: side === index.localId })
    append(index, side, signedField(signedSource(side)))
  }
  return ids.sort()
}

it('双侧候选领先实体一页时中断，另一连接重新划页后补齐所有候选、来源和胜者', () => {
  const { first, second } = walPair()
  const index = fixture(first)
  const ids = new SyncRuntimeRepository(first).transaction(() => seedShiftedPage(index))
  first.exec(`CREATE TEMP TRIGGER interrupt_entity BEFORE INSERT ON sync_paged_snapshot_record
    WHEN NEW.snapshot_bundle_id='work' AND NEW.kind='ENTITY' AND NEW.entity_sync_id='signed'
    BEGIN SELECT RAISE(ABORT,'entity interrupted'); END`)
  expect(() => mergePagedEntities(index)).toThrow('entity interrupted')
  expect(output(index, 'ENTITY').map(value => value.entitySyncId)).toEqual(['a'])
  expect(output(index, 'FIELD_VERSION')).toHaveLength((PAGE_ROWS + 1) * 2)
  const saved = progress(index).map(row => JSON.parse(String(row.cursor)))
  expect(saved).toMatchObject([['article', 'signed', 0, expect.any(String)], ['article', 'signed', 0, expect.any(String)],
    { type: 'article', id: 'a' }])
  const resumed = { ...index, database: second, store: new SyncPagedSnapshotStore(second) }
  mergePagedEntities(resumed)
  expectRetained(resumed, '')
  const entities = output(resumed, 'ENTITY')
  expect(entities.map(value => value.entitySyncId)).toEqual(ids)
  expect(entities.every(value => (value.fields as Record<string, unknown>).isUnread === false)).toBe(true)
  expect(entities.find(value => value.entitySyncId === 'signed')?.fields).toMatchObject({ isStarred: true })
  expect(output(resumed, 'FIELD_VERSION').filter(value => value.sourceOperation)).toHaveLength(2)
})

it('同名捕获初始化中断时回滚占位与旧进度，重入前没有可续读的半成品', () => {
  const { first, second } = walPair()
  const index = fixture(first)
  const snapshotBundleId = 'orphan'
  const observer = new SyncPagedSnapshotStore(second)
  article(index, snapshotBundleId, { id: 'stale' })
  first.prepare('INSERT INTO sync_snapshot_batch_progress VALUES(?,?,?)').run(snapshotBundleId, 'entities:' + LANE,
    JSON.stringify({ type: 'article', id: 'stale' }))
  first.exec(`CREATE TEMP TRIGGER interrupt_init BEFORE DELETE ON sync_paged_snapshot_record
    WHEN OLD.snapshot_bundle_id='orphan' BEGIN SELECT RAISE(ABORT,'clear interrupted'); END`)
  const input = { snapshotBundleId, syncSpaceId: 'space', now: 1 }
  expect(() => index.store.beginCapture(input)).toThrow('clear interrupted')
  expect(observer.find(snapshotBundleId)).toBeNull()
  expect(progress({ ...index, database: second, workId: snapshotBundleId })).toHaveLength(1)
  expect([...observer.records({ snapshotBundleId })]).toHaveLength(1)
  observer.beginCapture(input)
  expect(observer.find(snapshotBundleId)?.state).toBe('CAPTURING')
  expect(progress({ ...index, database: second, workId: snapshotBundleId })).toEqual([])
  expect([...observer.records({ snapshotBundleId })]).toEqual([])
})

/** 每个父引用都由独立操作写入；后到的关系只有新组 ID，没有携带旧关系的代次。 */
function moveFeed(index: RecoveryIndex, bundle: string, input: { id: string; group: string; clock: number; generation?: number }) {
  const lane = 'LIBRARY'
  const identity = { entityType: 'feed', entitySyncId: input.id }
  const fields = { groupSyncId: input.group, ...(input.generation == null ? {} : { groupGeneration: input.generation }) }
  const writer = new SyncSnapshotPageWriter({ snapshotBundleId: bundle, storage: index.store })
  writer.append({ lane, kind: 'ENTITY', value: { ...identity, generation: 0, fields } })
  writer.append({ lane, kind: 'ENTITY', value: { entityType: 'group', entitySyncId: input.group, generation: input.generation ?? 0, fields: {} } })
  for (const [fieldId, value] of Object.entries(fields)) {
    writer.append({ lane, kind: 'FIELD_VERSION', value: { ...identity, entityGeneration: 0, fieldId, valueJson: JSON.stringify(value),
      versionToken: SyncVersionToken.operation('writer', lane, input.clock), logicalClock: input.clock, causalContextJson: '{"lanes":[],"schemaVersion":1}' } })
  }
  writer.flushCapture()
}

it.each([false, true])('旧关系代次不借给无配对代次的新组；分页合并和别名物化一致：alias=%s', alias => {
  const index = { ...fixture(), lanes: ['LIBRARY'] }
  const second = alias ? 'Y' : 'X'
  moveFeed(index, index.localId, { id: 'X', group: 'G1', clock: 1, generation: 2 })
  moveFeed(index, index.targetId, { id: second, group: 'G2', clock: 2 })
  mergePagedEntities(index)
  requirePagedEntityGraph(index.store, index.workId)
  const filter = { snapshotBundleId: index.workId, lane: 'LIBRARY', entityType: 'feed' }
  const entity = index.store.records({ ...filter, kind: 'ENTITY', entitySyncId: second }).next().value!
  expect(entity.value.fields).toEqual({ groupSyncId: 'G2' })
  const metadata = index.store.derived.entities({ ...filter, entitySyncId: second }).next().value!
  expect(metadata.parents).toEqual([{ entityType: 'group', entitySyncId: 'G2', generation: 0 }])
  const projected = pagedAliasProjection({ store: index.store, bundleId: index.workId, lane: 'LIBRARY',
    entity, members: new Set(['X', second]) })
  expect(projected.fields).toEqual({ groupSyncId: 'G2' })
  const original = [...index.store.records({ ...filter, kind: 'FIELD_VERSION', fieldId: 'groupGeneration' })]
  expect(original.map(record => record.value.valueJson)).toEqual(['2'])
})
