import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { toSyncOperationEnvelope } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { DesktopDatabase } from '../database/database'
import { MemorySecretStore } from '../security/secret-store'
import { SyncApplyCoordinator } from './sync-apply-coordinator'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'

// SQLite 扩展码区分正常写锁竞争与已经失效、无法升级的 WAL 读视图。
const SQLITE_BUSY = 5
const SQLITE_BUSY_SNAPSHOT = 517
// 主键冲突必须保留原始扩展码，而不是被失效保存点的错误覆盖。
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555

/** 使用正式迁移及主进程围栏，第二条独立连接在同一文件上提交无关写入。 */
function openWal() {
  const directory = mkdtempSync(join(tmpdir(), 'origread-auth-wal-'))
  const path = join(directory, 'desktop.sqlite')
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
  constructor(database: DatabaseSync, private readonly afterRead: () => void) {
    super(database)
  }

  /** 读视图已经固定，下一次对端身份刷新尚未发生。 */
  override listAuthObjects(space: string) {
    const history = super.listAuthObjects(space)
    this.afterRead()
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
    operationId: operationId(root.syncSpaceId, 'actor', 'ARTICLE_STATE', 1),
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
  let contention: unknown
  const runtime = new InterleavedRuntime(database, () => {
    try {
      advance()
    } catch (error) {
      // 第二连接无等待；在账本提交后核对错误码，不能将其他写入失败误认为正确串行化。
      contention = error
    }
  })
  new DesktopAuthLedgerService(runtime, state).append(root.syncSpaceId, [root], 2)
  expect(contention).toMatchObject({ errcode: SQLITE_BUSY })
  expect(new SyncStateRepository(worker).findPeer(root.syncSpaceId, root.ownerDeviceId)?.updatedAt).toBe(2)
  advance()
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
