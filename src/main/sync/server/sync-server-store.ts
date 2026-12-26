import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrateServer } from './server-schema'
import type {
  SyncBlobChunk,
  SyncBlobPersistedAck,
  SyncBlobStatus,
  SyncCoverage,
  SyncCursor,
  SyncOperationBatchResult,
  SyncOperationEnvelope,
  SyncOperationsPage,
  SyncAuthLedgerPage,
  SyncAuthProtocolObject,
  SyncPeerCapabilities,
  SyncSnapshotBundleWire,
  SyncStateVectorResponse,
  SyncRange,
  SyncReplicationPolicy
} from '../../../shared/sync-protocol'
import { SYNC_PROTOCOL_VERSION, normalizeSyncCoverage } from '../../../shared/sync-protocol'
import { canonicalJson, sha256Hex } from '../sync-operation-canonicalizer'
import { ServerOperationBatch } from './server-operation-batch'
import { ServerAuthLedger, type SyncServerMember } from './server-auth-ledger'
import { ServerLog, type CoverageReport } from './server-log'
import { ServerSnapshotStore } from './server-snapshot-store'
import { serverTransaction } from './server-transaction'
export type { SyncServerMember } from './server-auth-ledger'

import { SyncServerError } from './server-error'
import { BlobIntegrity, type BlobAccess, type BlobRange } from './server-blob-integrity'
import { ServerBlobStore } from './server-blob-store'
export { SyncServerError } from './server-error'

export interface SyncServerStoreOptions {
  databasePath: string
  blobDirectory?: string
  serverEpoch?: string
}

/** v1 服务器实际提供的泳道、快照种类和批量预算。 */
export const SYNC_SERVER_CAPABILITIES: SyncPeerCapabilities = {
  protocolVersions: [SYNC_PROTOCOL_VERSION],
  replicationLanes: ['CORE_META', 'LIBRARY', 'ARTICLE_STATE', 'CONFIG', 'AI_HISTORY', 'AUTH'],
  snapshotClasses: ['WORKING', 'GC_BASELINE', 'BOOTSTRAP_RECOVERY'],
  blobTransfer: true,
  maxOperationBatch: 500,
  maxBlobChunkBytes: 4 * 1024 * 1024,
  supportsRangeResume: true
}

export class SyncServerStore {
  readonly database: DatabaseSync
  private readonly auth: ServerAuthLedger
  private readonly blobs: ServerBlobStore
  private readonly log: ServerLog
  private readonly snapshots: ServerSnapshotStore
  serverEpoch: string
  readonly serverReplicaId: string

  /** 迁移后恢复持久身份，日志、快照和授权使用同一连接及协议策略。 */
  constructor(options: SyncServerStoreOptions) {
    if (options.databasePath !== ':memory:') mkdirSync(dirname(options.databasePath), { recursive: true })
    this.database = new DatabaseSync(options.databasePath)
    migrateServer(this.database)
    this.auth = new ServerAuthLedger(this.database)
    const policy = defaultPolicies()
    this.log = new ServerLog(this.database, policy, SYNC_SERVER_CAPABILITIES.maxOperationBatch)
    this.snapshots = new ServerSnapshotStore(this.database, this.auth, {
      policy, classes: SYNC_SERVER_CAPABILITIES.snapshotClasses, retained: space => this.log.coverage(space).retained
    })
    const persistedEpoch = this.database.prepare('SELECT value FROM sync_server_meta WHERE key=\'server_epoch\'').get() as { value: string } | undefined
    this.serverEpoch = persistedEpoch?.value ?? options.serverEpoch ?? randomUUID()
    this.database.prepare(`INSERT INTO sync_server_meta(key,value) VALUES('server_epoch',?) ON CONFLICT(key) DO NOTHING`).run(this.serverEpoch)
    const persistedReplica = this.database.prepare('SELECT value FROM sync_server_meta WHERE key=\'server_replica_id\'').get() as { value: string } | undefined
    this.serverReplicaId = persistedReplica?.value ?? `server:${randomUUID()}`
    const root = options.blobDirectory ?? join(dirname(options.databasePath), 'blobs')
    this.blobs = new ServerBlobStore(this.database, root, { id: this.serverReplicaId, integrity: new BlobIntegrity() })
    this.database.prepare(`INSERT INTO sync_server_meta(key,value) VALUES('server_replica_id',?) ON CONFLICT(key) DO NOTHING`).run(this.serverReplicaId)
  }

  /** 只在验签成功后消费随机数；签名在时间窗口边界仍然有效，不能提前删除。 */
  consumeNonce(input: { space: string; device: string; nonce: string; expiresAt: number }, now: number): boolean {
    if (input.expiresAt < now) throw new SyncServerError(401, 'REQUEST_EXPIRED', 'Request expired during verification')
    this.database.prepare('DELETE FROM sync_request_nonce WHERE expires_at<?').run(now)
    const result = this.database.prepare(`INSERT INTO sync_request_nonce(space,device,nonce,expires_at)
      VALUES(?,?,?,?) ON CONFLICT(space,device,nonce) DO NOTHING`).run(input.space, input.device, input.nonce, input.expiresAt)
    return result.changes === 1
  }

  close(): void { if (this.database.isOpen) this.database.close() }

  /** 提交新历史代次之后才更新内存状态，避免回滚后暴露错误游标。 */
  rewindHistory(syncSpaceId: string): SyncCursor {
    const nextEpoch = randomUUID()
    serverTransaction(this.database, 'write', () => {
      this.database.prepare("UPDATE sync_server_meta SET value=? WHERE key='server_epoch'").run(nextEpoch)
    })
    this.serverEpoch = nextEpoch
    return this.currentCursor(syncSpaceId)
  }

  initializeSpace(root: SyncAuthProtocolObject): void { this.auth.initializeSpace(root) }
  registerMember(member: SyncServerMember): void { this.auth.registerMember(member) }
  revokeMember(space: string, device: string, epoch: number): void { this.auth.revokeMember(space, device, epoch) }
  findMember(space: string, device: string): SyncServerMember | null { return this.auth.findMember(space, device) }
  authLedger(space: string): SyncAuthLedgerPage { return this.auth.authLedger(space) }
  appendAuthObjects(space: string, objects: SyncAuthProtocolObject[]): SyncAuthLedgerPage {
    return this.auth.appendAuthObjects(space, objects)
  }

  /** 覆盖和游标来自同一只读视图。 */
  state(space: string): SyncStateVectorResponse {
    return serverTransaction(this.database, 'read', () => ({
      coverage: this.log.coverage(space), policyByLane: defaultPolicies(), serverCursor: this.currentCursor(space)
    }))
  }

  /** 按一次请求提交一次日志，回执的前缀和游标必须与同一批落库事实一致。 */
  putOperations(space: string, operations: SyncOperationEnvelope[]): SyncOperationBatchResult {
    const batch = new ServerOperationBatch(this.database, this.auth, defaultPolicies())
    return serverTransaction(this.database, 'write', () => {
      const receipts = batch.append(space, operations)
      return { ...receipts, coverage: this.log.coverage(space), serverCursor: this.currentCursor(space) }
    })
  }

  /** 先核对历史锚点，再读取同一视图下的可用基线、日志和新游标。 */
  requestOperations(space: string, ranges: SyncRange[], cursor?: SyncCursor | null): SyncOperationsPage {
    return serverTransaction(this.database, 'read', () => {
      if (cursor && cursor.serverEpoch !== this.serverEpoch) {
        throw new SyncServerError(409, 'SERVER_HISTORY_REWIND', 'Cursor belongs to a previous server history epoch')
      }
      if (cursor && !this.isCursorValid(space, cursor)) {
        throw new SyncServerError(409, 'CURSOR_REWIND', 'Cursor no longer matches the retained server history')
      }
      const coverage = this.log.coverage(space)
      const operations = this.log.readPage(space, ranges, coverage.snapshot)
      return { operations, nextCursor: null, coverage, serverCursor: this.currentCursor(space) }
    })
  }

  /** 调用方提供的前缀不能证明可恢复的基线或附件保留条件，禁止据此裁剪。 */
  pruneOperations(syncSpaceId: string, beforeCoverage: SyncCoverage): number {
    normalizeSyncCoverage(beforeCoverage)
    throw new SyncServerError(409, 'GC_UNSAFE', `Verified recovery and Blob retention proofs are required before pruning ${syncSpaceId}`)
  }

  putSnapshot(snapshot: SyncSnapshotBundleWire): void {
    this.snapshots.put(snapshot)
  }

  promoteRecoverySnapshot(syncSpaceId: string, snapshotBundleId: string, acceptance: SyncAuthProtocolObject): void {
    this.snapshots.promote(syncSpaceId, snapshotBundleId, acceptance)
  }

  latestSnapshot(syncSpaceId: string, snapshotClass?: SyncSnapshotBundleWire['snapshotClass'], lanes?: string[]): SyncSnapshotBundleWire | null {
    return this.snapshots.latest(syncSpaceId, snapshotClass, lanes)
  }

  putCoverage(space: string, device: string, report: CoverageReport): void {
    this.log.putCoverage(space, device, report)
  }

  putBlob(space: string, chunk: SyncBlobChunk, access?: BlobAccess): Promise<SyncBlobPersistedAck | null> {
    return this.blobs.putBlob(space, chunk, access)
  }

  blobStatus(space: string, hash: string, access?: BlobAccess): Promise<SyncBlobStatus | null> {
    return this.blobs.blobStatus(space, hash, access)
  }

  getBlob(space: string, hash: string, range: BlobRange = { offset: 0 }): Promise<SyncBlobChunk> {
    return this.blobs.getBlob(space, hash, range)
  }

  /** 游标只描述当前空间的传输位置，不泄露其它空间的最新事件。 */
  currentCursor(space: string): SyncCursor {
    const last = this.database.prepare(`SELECT log_offset,operation_id FROM sync_server_operations
      WHERE sync_space_id=? ORDER BY log_offset DESC LIMIT 1`).get(space)
    return this.cursorAt(space, Number(last?.log_offset ?? 0), String(last?.operation_id ?? ''))
  }

  /** 身份、代次、策略或锚点变化都要求客户端重新协商，不能当成空增量。 */
  private cursorAt(space: string, logOffset: number, anchor: string): SyncCursor {
    const scope = [this.serverReplicaId, this.serverEpoch, space, defaultPolicies(), logOffset, anchor]
    return { serverEpoch: this.serverEpoch, logOffset, checkpointHash: sha256Hex(canonicalJson(JSON.stringify(scope))) }
  }

  /** 验证旧锚点时同样限定空间，包含还没有操作的空历史。 */
  isCursorValid(space: string, cursor: SyncCursor): boolean {
    if (cursor.serverEpoch !== this.serverEpoch || !Number.isSafeInteger(cursor.logOffset) || cursor.logOffset < 0) return false
    const row = cursor.logOffset === 0 ? { operation_id: '' } : this.database.prepare(
      'SELECT operation_id FROM sync_server_operations WHERE sync_space_id=? AND log_offset=?'
    ).get(space, cursor.logOffset)
    return !!row && cursor.checkpointHash === this.cursorAt(space, cursor.logOffset, String(row.operation_id)).checkpointHash
  }
}

/** 每次生成独立策略，避免调用方修改状态响应影响下次协商。 */
function defaultPolicies(): Record<string, SyncReplicationPolicy> {
  return Object.fromEntries(SYNC_SERVER_CAPABILITIES.replicationLanes.map((lane) => [lane, 'ENABLED']))
}
