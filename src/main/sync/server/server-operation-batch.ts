import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite'
import type { SyncOperationBatchResult, SyncOperationEnvelope, SyncReplicationPolicy } from '../../../shared/sync-protocol'
import { canonicalJson } from '../sync-operation-canonicalizer'
import { SyncWireValidationError, validateSyncOperationEnvelope, verifyValidatedOperationSignature } from '../sync-operation-wire'
import type { OperationAuthorization, ServerAuthLedger, SyncServerMember } from './server-auth-ledger'
import { SyncServerError } from './server-error'

type Receipts = Pick<SyncOperationBatchResult, 'acceptedOperationIds' | 'duplicateOperationIds' | 'rejected'>
type Rejection = Receipts['rejected'][number]
type Verdict = 'ACCEPTED' | 'DUPLICATE' | Rejection

interface VerifiedOperation {
  operation: SyncOperationEnvelope
  member: SyncServerMember
  canonical: string
}

/** 只有来自当前输入的业务拒绝可继续本批；账本及持久层异常必须退出事务。 */
class OperationRejected extends SyncServerError {}

/** 在调用方的同一写事务内按顺序判定并追加日志；语句仅在本批内复用。 */
export class ServerOperationBatch {
  private readonly byId: StatementSync
  private readonly byDot: StatementSync
  private readonly actorOwner: StatementSync
  private readonly insert: StatementSync

  /** 两个唯一键分别保持既有范围：ID 包含空间，Dot 跨空间唯一。 */
  constructor(database: DatabaseSync, private readonly auth: Pick<ServerAuthLedger,
    'findMember' | 'operationAuthorization' | 'operationRejectionCode'>,
    private readonly policies: Readonly<Record<string, SyncReplicationPolicy>>) {
    this.byId = database.prepare(`SELECT operation_json,state,rejection_digest
      FROM sync_server_operations WHERE operation_id=?`)
    this.byDot = database.prepare(`SELECT operation_json,state,rejection_digest
      FROM sync_server_operations WHERE actor_incarnation_id=? AND replication_lane_id=? AND sequence=?`)
    this.actorOwner = database.prepare(`SELECT json_extract(operation_json,'$.authorDeviceId') AS author
      FROM sync_server_operations WHERE sync_space_id=? AND actor_incarnation_id=? LIMIT 1`)
    this.insert = database.prepare(`INSERT INTO sync_server_operations(
      operation_id,sync_space_id,actor_incarnation_id,replication_lane_id,sequence,state,rejection_digest,operation_json,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?)`)
  }

  /** 逐条生成互斥回执；重复提交同一 ID 时仍保留每次输入对应的结果。 */
  append(space: string, operations: readonly SyncOperationEnvelope[]): Receipts {
    const receipts: Receipts = { acceptedOperationIds: [], duplicateOperationIds: [], rejected: [] }
    const authorize = this.auth.operationAuthorization(space)
    for (const operation of operations) {
      const verdict = this.classify(space, operation, authorize)
      if (verdict === 'ACCEPTED') receipts.acceptedOperationIds.push(operation.operationId)
      else if (verdict === 'DUPLICATE') receipts.duplicateOperationIds.push(operation.operationId)
      else receipts.rejected.push(verdict)
    }
    return receipts
  }

  /** 仅转换明确的输入错误，禁止根据异常文本猜测授权或数据库错误。 */
  private classify(space: string, operation: SyncOperationEnvelope, authorize: OperationAuthorization): Verdict {
    try {
      const verified = this.verify(space, operation)
      return this.persist(verified, authorize)
    } catch (error) {
      // 账本可能因持久数据损坏抛出 SyncServerError，不能与当前操作的格式错误混淆。
      if (!(error instanceof OperationRejected || error instanceof SyncWireValidationError)) throw error
      const operationId = typeof operation?.operationId === 'string' ? operation.operationId : null
      return { operationId, code: error.code, message: error.message }
    }
  }

  /** 必须先用本空间登记的公钥验签，再允许读取重复记录与撤销证据。 */
  private verify(space: string, operation: SyncOperationEnvelope): VerifiedOperation {
    validateSyncOperationEnvelope(operation)
    if (operation.syncSpaceId !== space) {
      throw new OperationRejected(400, 'INVALID_OPERATION', 'Operation Sync Space does not match endpoint')
    }
    if (this.policies[operation.replicationLaneId] !== 'ENABLED') {
      throw new OperationRejected(409, 'PAUSED_LANE', `Replication lane ${operation.replicationLaneId} is paused by server policy`)
    }
    const member = this.auth.findMember(space, operation.authorDeviceId)
    if (!member) throw new OperationRejected(403, 'AUTH_FAILED', 'Author device is not a registered member')
    if (!verifyValidatedOperationSignature(operation, member.publicKeySpkiBase64)) {
      throw new OperationRejected(400, 'INVALID_OPERATION', 'Author signature verification failed')
    }
    return { operation, member, canonical: canonicalOperationJson(operation) }
  }

  /** 同批前项立即参与后项的幂等、冲突和作者归属判定，不依赖预读快照。 */
  private persist(verified: VerifiedOperation, authorize: OperationAuthorization): Verdict {
    const { operation, member, canonical } = verified
    const { operationId, syncSpaceId, actorIncarnationId, replicationLaneId, sequence } = operation
    const prior = this.byId.get(operationId) ?? this.byDot.get(actorIncarnationId, replicationLaneId, sequence)
    if (prior) return this.replay(verified, prior)
    const first = this.actorOwner.get(syncSpaceId, actorIncarnationId)
    if (first && first.author !== operation.authorDeviceId) {
      throw new OperationRejected(409, 'DOT_COLLISION', 'Actor is bound to a different author')
    }
    const digest = authorize(operation, member)
    const state = digest === null ? 'ACCEPTED' : 'REJECTED'
    const { changes } = this.insert.run(operationId, syncSpaceId, actorIncarnationId, replicationLaneId,
      sequence, state, digest, canonical, Date.now())
    if (changes !== 1) throw new Error('Operation was not persisted')
    return digest === null ? 'ACCEPTED' : this.rejection(verified, digest, false)
  }

  /** 仅规范内容逐字相同才是重放；损坏的历史不能作为有效拒绝证明。 */
  private replay(verified: VerifiedOperation, prior: Record<string, SQLOutputValue>): Verdict {
    if (prior.operation_json !== verified.canonical) {
      throw new OperationRejected(409, 'DOT_COLLISION', 'Immutable Dot differs from stored operation')
    }
    if (prior.state !== 'REJECTED') return 'DUPLICATE'
    if (typeof prior.rejection_digest !== 'string') throw new Error('Missing stored operation rejection digest')
    return this.rejection(verified, prior.rejection_digest, true)
  }

  /** 授权拒绝同样占用 Dot；重放必须返回原摘要，不能变成重复成功。 */
  private rejection(input: VerifiedOperation, rejectionDigest: string, replay: boolean): Rejection {
    const code = this.auth.operationRejectionCode(input.operation, input.member, rejectionDigest)
    const messages = {
      AUTH_REVOKED: 'Operation is outside the accepted member revoke cutoff',
      AUTH_EPOCH_CUT: 'Operation is outside the accepted owner epoch cutoff',
      AUTH_FAILED: 'Operation has invalid or stale authorization'
    }
    const message = replay ? 'Previously rejected operation' : messages[code]
    return { operationId: input.operation.operationId, code, message, rejectionDigest }
  }
}

/** 中继附带的公钥不属于不可变日志内容，签名本身必须保留。 */
function canonicalOperationJson(operation: SyncOperationEnvelope): string {
  const value = { ...operation }
  delete value.authorPublicKeySpkiBase64
  try {
    return canonicalJson(JSON.stringify(value))
  } catch (error) {
    // 非规范外层字符串（如孤立代理项）属于输入错误；此处不执行任何存储操作。
    throw new SyncWireValidationError(error instanceof Error ? error.message : String(error))
  }
}
