import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { toSyncOperationEnvelope, type SyncAuthProtocolObject } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { DesktopDatabase } from '../database/database'
import { MemorySecretStore } from '../security/secret-store'
import { computeActiveGrant } from './sync-active-grant'
import { operationRecordFromWire } from './sync-operation-wire'
import { SyncApplyCoordinator } from './sync-apply-coordinator'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { DesktopOperationBuilder } from './sync-operation-builder'
import { operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { SyncRawSnapshotFreeze } from './sync-raw-snapshot-freeze'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'

// SQLite 扩展码区分正常写锁竞争与已经失效、无法升级的 WAL 读视图。
const SQLITE_BUSY = 5
const SQLITE_BUSY_SNAPSHOT = 517
// 验证附加的活库由 SQLite 自身拒绝写入，而非仅依赖调用方约定。
const SQLITE_READONLY = 8
// 主键冲突必须保留原始扩展码，而不是被失效保存点的错误覆盖。
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555

/** 使用正式迁移及主进程围栏，第二条独立连接在同一文件上提交无关写入。 */
function openWal(filename = 'desktop.sqlite') {
  const directory = mkdtempSync(join(tmpdir(), 'origread-auth-wal-'))
  const path = join(directory, filename)
  const main = new DesktopDatabase(path)
  const worker = new DatabaseSync(path)
  onTestFinished(() => {
    worker.close()
    main.close()
    rmSync(directory, { recursive: true })
  })
  expect(worker.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
  worker.exec('CREATE TABLE worker_progress (id INTEGER PRIMARY KEY)')
  // 进度行仅改变 WAL 版本，不修改授权表及其业务约束。
  const advance = () => worker.exec('INSERT INTO worker_progress DEFAULT VALUES')
  return { database: main.connection, worker, advance }
}

/** 仅在真实账本读取结束时交错另一个写者，不替换数据库查询或授权判断。 */
class InterleavedRuntime extends SyncRuntimeRepository {
  readonly conflicts: unknown[] = []

  constructor(database: DatabaseSync, private readonly afterRead: () => void) {
    super(database)
  }

  /** 读视图已经固定，尚未写入对端身份或本地日志。 */
  override listAuthObjects(space: string) {
    const history = super.listAuthObjects(space)
    try {
      this.afterRead()
    } catch (error) {
      // 第二连接无等待；提交后逐次核对竞争原因，不遮盖主连接的原始异常。
      this.conflicts.push(error)
    }
    return history
  }
}

/** 先以真实签名登记根授权，再重播同一条历史以覆盖无新增授权的常态同步。 */
function seedOwner(runtime: SyncRuntimeRepository, state: SyncStateRepository) {
  const deviceId = 'owner'
  const syncSpaceId = 'space'
  runtime.replaceDeviceIdentity({ deviceId, witnessId: 'witness', createdAt: 1, updatedAt: 1 })
  const keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const publicKeySpkiBase64 = keys.publicKeySpkiBase64(deviceId)
  state.registerPeer({ deviceId, syncSpaceId, publicKeySpkiBase64, status: 'ACTIVE', authEpoch: 0, updatedAt: 1 })
  const root = new DesktopSyncOperationSigner(runtime, keys).signAuth({
    protocolVersion: 1, authObjectId: 'pending', syncSpaceId, authEpoch: 0, authSequence: 0,
    objectType: 'SPACE_ROOT', authorDeviceId: deviceId, ownerDeviceId: deviceId,
    previousEpochFinalAcceptedPrefixByActorLane: {},
    payloadJson: JSON.stringify({ ownerPublicKeySpkiBase64: publicKeySpkiBase64, spaceRootPublicKey: publicKeySpkiBase64 }),
    payloadHash: 'pending', signingDigest: 'pending', authorSignature: 'pending'
  })
  new DesktopAuthLedgerService(runtime, state).append(syncSpaceId, [root], 1)
  return { root, keys }
}

/** 使用账本中已登记的密钥签名，让操作经过正式授权和验签后才进入写事务。 */
function signedOperation({ root, keys }: ReturnType<typeof seedOwner>) {
  const payloadJson = '{"field":"isStarred","value":true}'
  const row: SyncOperationRecord = {
    operationId: operationId({
      syncSpaceId: root.syncSpaceId, actorIncarnationId: 'actor', replicationLaneId: 'ARTICLE_STATE', sequence: 1
    }),
    syncSpaceId: root.syncSpaceId, authorDeviceId: root.authorDeviceId, actorIncarnationId: 'actor',
    replicationLaneId: 'ARTICLE_STATE', sequence: 1, logicalClock: 1, causalContextJson: '{}', dependencyDotsJson: '[]',
    entityType: 'article', entitySyncId: 'article', entityGeneration: 0, operationType: 'FIELD_SET',
    payloadSchemaVersion: 1, payloadJson, schemaVersion: 1, authGrantId: root.authObjectId, authEpoch: root.authEpoch,
    createdWallClock: 1, payloadHash: sha256Hex(payloadJson), signingDigest: '', authorSignature: null,
    buildStatus: 'SIGNED', createdAt: 1, updatedAt: 1
  }
  return toSyncOperationEnvelope({
    ...row, signingDigest: operationSigningDigest(row),
    authorSignature: keys.signBase64(row.authorDeviceId, operationSigningMaterial(row))
  })
}

it('延迟事务下其他写者可提交，旧 WAL 读视图随后升级写入会失败', () => {
  const { database, advance } = openWal()
  const runtime = new SyncRuntimeRepository(database)
  expect(() => runtime.transaction(() => {
    runtime.listAuthObjects('space')
    advance()
    database.exec('INSERT INTO worker_progress DEFAULT VALUES')
  })).toThrow(expect.objectContaining({ errcode: SQLITE_BUSY_SNAPSHOT }))
  expect(database.isTransaction).toBe(false)
})

it('重复授权刷新在读取历史前占用写槽，后台写者不能使 registerPeer 的视图失效', () => {
  const { database, advance, worker } = openWal()
  const state = new SyncStateRepository(database)
  const { root } = seedOwner(new SyncRuntimeRepository(database), state)
  const runtime = new InterleavedRuntime(database, advance)
  new DesktopAuthLedgerService(runtime, state).append(root.syncSpaceId, [root], 2)
  expect(runtime.conflicts.length).toBeGreaterThan(0)
  for (const error of runtime.conflicts) expect(error).toMatchObject({ errcode: SQLITE_BUSY })
  expect(new SyncStateRepository(worker).findPeer(root.syncSpaceId, root.ownerDeviceId)?.updatedAt).toBe(2)
  advance()
})

it('已读 Outbox 在读取授权前占用写槽，日志与 BUILT 状态一起提交', () => {
  const { database, advance, worker } = openWal()
  const setup = new SyncRuntimeRepository(database)
  const { root } = seedOwner(setup, new SyncStateRepository(database))
  const syncSpaceId = root.syncSpaceId
  setup.insertActor({ actorIncarnationId: 'actor', syncSpaceId, deviceId: root.ownerDeviceId,
    status: 'ACTIVE', createdAt: 1, retiredAt: null })
  setup.outbox.insertOutbox({
    outboxId: 'actor:ARTICLE_STATE:1', syncSpaceId, actorIncarnationId: 'actor', replicationLaneId: 'ARTICLE_STATE',
    sequence: 1, entityType: 'article', entitySyncId: 'article', entityGeneration: 0, mutationType: 'FIELD_SET',
    payloadSchemaVersion: 1, payloadJson: '{"field":"isUnread","value":false}', observedEntityVersionJson: null,
    causalContextJson: '{"schemaVersion":1,"lanes":[]}', status: 'PENDING_BUILD', createdAt: 2, updatedAt: 2, genesisIncludedAt: null
  })
  const runtime = new InterleavedRuntime(database, advance)
  expect(new DesktopOperationBuilder(runtime).buildPending(syncSpaceId)).toBe(1)
  expect(runtime.conflicts).toMatchObject([{ errcode: SQLITE_BUSY }])
  expect(worker.prepare('SELECT status FROM sync_outbox').all()).toEqual([{ status: 'BUILT' }])
  expect(new SyncRuntimeRepository(worker).listOperationsByStatus(syncSpaceId, 'AWAITING_SIGNATURE'))
    .toMatchObject([{ authGrantId: root.authObjectId, payloadJson: '{"field":"isUnread","value":false}' }])
  advance()
})

it('空 Outbox 不占用其他连接正在使用的写槽', () => {
  const { database, worker } = openWal()
  const builder = new DesktopOperationBuilder(new SyncRuntimeRepository(worker))
  database.exec('BEGIN IMMEDIATE')
  try { expect(builder.buildPending('space')).toBe(0) } finally { database.exec('ROLLBACK') }
})

it('活库持有写锁时仍能从固定 cut 复制，私有目标和只读输出索引互不混写', () => {
  const { database, advance, worker } = openWal('原文 #100%.sqlite')
  const freeze = new SyncRawSnapshotFreeze(database)
  advance()
  freeze.capture('cut')
  advance()
  let source: DatabaseSync | undefined
  let copiedBytes = 0
  try {
    source = freeze.open('cut', {
      // 在批次取完行号、尚未开启副本写事务的窗口抢占活库写锁。
      beforeBatch: () => {
        if (!worker.isTransaction) worker.exec('BEGIN IMMEDIATE; INSERT INTO worker_progress DEFAULT VALUES')
      },
      committed: bytes => { copiedBytes = bytes }
    })
    expect(worker.isTransaction).toBe(true)
    expect(copiedBytes).toBeGreaterThan(0)
    expect(source.prepare('SELECT id FROM main.worker_progress').all()).toEqual([{ id: 1 }])
    expect(source.prepare('SELECT id FROM page_output.worker_progress ORDER BY id').all()).toEqual([{ id: 1 }, { id: 2 }])
    worker.exec('ROLLBACK')
    const write = source.prepare('INSERT INTO page_output.worker_progress DEFAULT VALUES')
    expect(() => write.run()).toThrow(expect.objectContaining({ errcode: SQLITE_READONLY }))
  } finally {
    if (worker.isTransaction) worker.exec('ROLLBACK')
    source?.close()
  }
})

it('调用方持有事务时只撤销失败的保存点，成功的内部写入也由调用方决定提交', () => {
  const { database, worker } = openWal()
  const runtime = new SyncRuntimeRepository(database)
  const failure = new Error('授权回滚失败')
  database.exec('BEGIN IMMEDIATE')
  runtime.writeTransaction(() => database.exec('INSERT INTO worker_progress DEFAULT VALUES'))
  expect(() => runtime.writeTransaction(() => {
    database.exec('INSERT INTO worker_progress DEFAULT VALUES')
    throw failure
  })).toThrow(failure)
  expect(database.isTransaction).toBe(true)
  expect(database.prepare('SELECT id FROM worker_progress').all()).toHaveLength(1)
  expect(worker.prepare('SELECT id FROM worker_progress').all()).toHaveLength(0)
  database.exec('ROLLBACK')
  expect(database.prepare('SELECT id FROM worker_progress').all()).toHaveLength(0)
})

it('独立写事务失败后原样抛错并释放写锁', () => {
  const { database, advance } = openWal()
  const runtime = new SyncRuntimeRepository(database)
  const failure = new Error('授权写入失败')
  expect(() => runtime.writeTransaction(() => {
    database.exec('INSERT INTO worker_progress DEFAULT VALUES')
    throw failure
  })).toThrow(failure)
  expect(database.isTransaction).toBe(false)
  expect(database.prepare('SELECT id FROM worker_progress').all()).toHaveLength(0)
  advance()
})

it('另一连接先持写锁时，接收端上抛 SQLITE_BUSY，不生成无效操作拒绝回执', () => {
  const { database, worker } = openWal()
  const runtime = new SyncRuntimeRepository(worker)
  const state = new SyncStateRepository(worker)
  const envelope = signedOperation(seedOwner(runtime, state))
  const apply = new SyncApplyCoordinator(runtime, state)
  const options = { resolvePeerKey: (space: string, device: string) => state.findPeer(space, device) }
  // 由默认不等待的连接接收操作，另一连接抢先占用写槽，无需改动任何超时。
  database.exec('BEGIN IMMEDIATE')
  expect(() => apply.ingest([envelope], options)).toThrow(expect.objectContaining({ errcode: SQLITE_BUSY }))
  expect(runtime.findOperation(envelope.operationId)).toBeNull()
  expect(state.findInbox(envelope.operationId)).toBeNull()
  database.exec('ROLLBACK')
  expect(apply.ingest([envelope], options).acceptedOperationIds).toEqual([envelope.operationId])
  expect(apply.ingest([{ ...envelope, payloadHash: '' }], options).rejected[0]?.code).toBe('INVALID_OPERATION')
})

it('操作入站在读取 AUTH 之前取得写槽，拒绝和收件不能跨越并发撤销', () => {
  const { database, advance, worker } = openWal()
  const state = new SyncStateRepository(database)
  const envelope = signedOperation(seedOwner(new SyncRuntimeRepository(database), state))
  const runtime = new InterleavedRuntime(database, advance)
  const apply = new SyncApplyCoordinator(runtime, state)
  const report = apply.ingest([envelope], { resolvePeerKey: (space, device) => state.findPeer(space, device) })
  expect(report.acceptedOperationIds).toEqual([envelope.operationId])
  expect(runtime.conflicts).toMatchObject([{ errcode: SQLITE_BUSY }])
  expect(new SyncStateRepository(worker).findInboxState(envelope.operationId)).toBe('PENDING')
  advance()
})

it('嵌套写入触发 SQLite 整体自动回滚时，保留原始主键冲突', () => {
  const { database, advance } = openWal()
  const runtime = new SyncRuntimeRepository(database)
  database.exec('BEGIN IMMEDIATE')
  database.exec('INSERT INTO worker_progress VALUES (1)')
  expect(() => runtime.writeTransaction(() => {
    database.exec('INSERT OR ROLLBACK INTO worker_progress VALUES (1)')
  })).toThrow(expect.objectContaining({ errcode: SQLITE_CONSTRAINT_PRIMARYKEY }))
  expect(database.isTransaction).toBe(false)
  expect(database.prepare('SELECT id FROM worker_progress').all()).toHaveLength(0)
  advance()
})

it('乱序重建授权：移交后原所有者仍是成员，撤销、重授与恢复以最新任期为准', () => {
  const { database } = openWal()
  const runtime = new SyncRuntimeRepository(database)
  const { root } = seedOwner(runtime, new SyncStateRepository(database))
  // 仅验证已验签对象的折叠，不将合成的顺序样本写入账本。
  const transfer: SyncAuthProtocolObject = { ...root, objectType: 'OWNER_TRANSFER', authObjectId: 't',
    authSequence: 0, authEpoch: 1, targetDeviceId: 'next', ownerDeviceId: 'next' }
  const revoke: SyncAuthProtocolObject = { ...transfer, objectType: 'MEMBER_REVOKE', authObjectId: 'r',
    authSequence: 1, authorDeviceId: 'next', targetDeviceId: 'owner' }
  const grant: SyncAuthProtocolObject = { ...revoke, objectType: 'MEMBER_GRANT', authObjectId: 'g', authSequence: 2 }
  const recovery: SyncAuthProtocolObject = { ...grant, objectType: 'OWNER_RECOVERY', authObjectId: 'restore',
    ownerDeviceId: 'owner', authEpoch: 2, authSequence: 0 }
  expect(computeActiveGrant([transfer, root], 'owner')).toEqual({
    authGrantId: root.authObjectId, authEpoch: 1, isOwner: false
  })
  expect(computeActiveGrant([revoke, root, transfer], 'owner')).toBeNull()
  const history = [grant, revoke, transfer, root]
  expect(computeActiveGrant(history, 'owner')).toEqual({ authGrantId: 'g', authEpoch: 1, isOwner: false })
  expect(computeActiveGrant([recovery, ...history], 'owner')).toEqual({
    authGrantId: 'restore', authEpoch: 2, isOwner: true
  })
  expect(computeActiveGrant([recovery, ...history], 'next')).toEqual({ authGrantId: 't', authEpoch: 2, isOwner: false })
  expect(history.map(entry => entry.authSequence)).toEqual([2, 1, 0, 0])
})

it('大量历史写者的远端前缀不耗尽 SQL 变量，按已确认序号过滤且提前收页后能继续写入', () => {
  const { database } = openWal()
  const runtime = new SyncRuntimeRepository(database)
  const signed = signedOperation(seedOwner(runtime, new SyncStateRepository(database)))
  const record = operationRecordFromWire(signed, 1)
  runtime.insertOperationIgnore(record)
  // 旧查询每位写者占三处绑定，超过桌面 SQLite 的 32766 个变量上限。
  const previous = Object.fromEntries(Array.from({ length: 11000 }, (_, i) => ['retired-' + i, 1]))
  const received = { ARTICLE_STATE: { ...previous, actor: 0 } }
  expect(runtime.listPushableOperations('space', received, { limit: 1 })).toEqual([record])
  expect(runtime.listPushableOperations('space', { ARTICLE_STATE: { actor: 1 } })).toEqual([])
  expect(runtime.listPushableOperations('space', {}, { include: () => false })).toEqual([])
  runtime.writeTransaction(() => database.exec('INSERT INTO worker_progress DEFAULT VALUES'))
})
