import type { DatabaseSync } from 'node:sqlite'
import type { SyncAuthLedgerPage, SyncAuthProtocolObject, SyncCoverage, SyncOperationEnvelope } from '../../../shared/sync-protocol'
import { SYNC_PROTOCOL_VERSION, coveragePrefix } from '../../../shared/sync-protocol'
import { canonicalJson } from '../sync-operation-canonicalizer'
import { canonicalAuthObjectContent, validateSyncAuthProtocolObject } from '../sync-auth-wire'
import { AuthChain, parseAuthPayload, parseCoverage, type SyncServerMember } from './server-auth-policy'
import { ServerStorageError, SyncServerError } from './server-error'
import { serverTransaction } from './server-transaction'

export type { SyncServerMember } from './server-auth-policy'

/** 签名授权链是唯一成员真源，注册表只是同事务更新的查询索引。 */
export class ServerAuthLedger {
  constructor(private readonly database: DatabaseSync) {}

  /** 锁定空间后再检查首次绑定，重试不能恢复已撤销的设备。 */
  initializeSpace(root: SyncAuthProtocolObject): void {
    const space = root.syncSpaceId
    serverTransaction(this.database, 'write', () => {
      const current = this.authLedger(space)
      const existing = current.objects[0]
      if (existing) {
        if (canonicalAuthObjectContent(existing) !== canonicalAuthObjectContent(root)) {
          throw new SyncServerError(409, 'AUTH_COLLISION', 'Space root is immutable')
        }
        return
      }
      const payload = parseAuthPayload(root.payloadJson)
      const key = payload.ownerPublicKeySpkiBase64 ?? payload.publicKeySpkiBase64
      if (typeof key !== 'string' || root.objectType !== 'SPACE_ROOT') {
        throw new SyncServerError(400, 'AUTH_ROOT_REQUIRED', 'Missing owner public key')
      }
      this.registerMember({ syncSpaceId: space, deviceId: root.ownerDeviceId, publicKeySpkiBase64: key, status: 'ACTIVE', authEpoch: 0 })
      this.appendAuthObject(space, root, new AuthChain(current.objects, this))
    })
  }

  /** 独立初始化和旧开发入口均不能替换设备公钥。 */
  registerMember(member: SyncServerMember): void {
    const existing = this.findMember(member.syncSpaceId, member.deviceId)
    if (existing && existing.publicKeySpkiBase64 !== member.publicKeySpkiBase64) throw new SyncServerError(409, 'AUTH_KEY_COLLISION', 'Device public key cannot be replaced')
    this.upsertMember(member)
  }

  /** 旧开发入口保留设备记录及最后一次撤销任期。 */
  revokeMember(syncSpaceId: string, deviceId: string, authEpoch: number): void {
    const existing = this.findMember(syncSpaceId, deviceId)
    if (!existing) throw new SyncServerError(404, 'AUTH_UNKNOWN_DEVICE', `Unknown device ${deviceId}`)
    this.markRevoked(syncSpaceId, deviceId, authEpoch)
  }

  /** 只撤销状态，不清除以往验签依赖的公钥。 */
  private markRevoked(syncSpaceId: string, deviceId: string, authEpoch: number): void {
    this.database.prepare(`UPDATE sync_server_members SET status='REVOKED',auth_epoch=?,updated_at=? WHERE sync_space_id=? AND device_id=?`)
      .run(authEpoch, Date.now(), syncSpaceId, deviceId)
  }

  /** 成员索引始终限定在请求空间。 */
  findMember(syncSpaceId: string, deviceId: string): SyncServerMember | null {
    const row = this.database.prepare('SELECT * FROM sync_server_members WHERE sync_space_id=? AND device_id=? LIMIT 1').get(syncSpaceId, deviceId) as Record<string, unknown> | undefined
    return row ? {
      syncSpaceId: String(row.sync_space_id), deviceId: String(row.device_id), publicKeySpkiBase64: String(row.public_key_spki_base64),
      status: String(row.status) as SyncServerMember['status'], authEpoch: Number(row.auth_epoch)
    } : null
  }

  /** 按协议顺序恢复账本及最新的 OWNER 和稳定证明。 */
  authLedger(syncSpaceId: string): SyncAuthLedgerPage {
    const rows = this.database.prepare(`
      SELECT * FROM sync_server_auth_objects
      WHERE sync_space_id=? ORDER BY auth_epoch ASC, auth_sequence ASC
    `).all(syncSpaceId) as unknown as Array<Record<string, unknown>>
    const objects = rows.map(authObjectFromRow)
    const owner = objects.length === 0 ? null : objects[objects.length - 1]!.ownerDeviceId
    const epoch = objects.length === 0 ? 0 : objects[objects.length - 1]!.authEpoch
    const checkpoint = [...objects].reverse().find((object) => object.objectType === 'AUTH_STABILITY_CHECKPOINT')
    return { objects, authEpoch: epoch, ownerDeviceId: owner, authStabilityCheckpointId: checkpoint?.authObjectId ?? null }
  }

  /** 每批只读取一次有序历史，失败时账本、成员与被撤销的日志一同回滚。 */
  appendAuthObjects(space: string, objects: SyncAuthProtocolObject[]): SyncAuthLedgerPage {
    if (objects.length === 0) return this.authLedger(space)
    const ordered = [...objects].sort((a, b) => a.authEpoch - b.authEpoch || (a.authSequence ?? 0) - (b.authSequence ?? 0))
    return serverTransaction(this.database, 'write', () => {
      const chain = new AuthChain(this.authLedger(space).objects, this)
      for (const object of ordered) this.appendAuthObject(space, object, chain)
      return chain.page()
    })
  }

  /** 先区分精确重放，再按当前账本授权；成员变化与日志失效均在下一条之前生效。 */
  private appendAuthObject(space: string, object: SyncAuthProtocolObject, chain: AuthChain): void {
    validateSyncAuthProtocolObject(object)
    if (object.syncSpaceId !== space) throw new SyncServerError(400, 'AUTH_SPACE_MISMATCH', 'AUTH object Sync Space does not match endpoint')
    const existing = this.database.prepare('SELECT * FROM sync_server_auth_objects WHERE auth_object_id=?').get(object.authObjectId)
    if (existing) {
      if (canonicalAuthObjectContent(authObjectFromRow(existing)) !== canonicalAuthObjectContent(object)) {
        throw new SyncServerError(409, 'AUTH_COLLISION', 'AUTH object identity differs from stored history')
      }
      return
    }
    const change = chain.authorize(object)
    const stored = this.insertAuthObject(object)
    if (change.kind === 'grant') this.upsertMember(change.member)
    if (change.kind === 'revoke') {
      this.markRevoked(space, change.device, object.authEpoch)
      this.rejectTail(space, change.device, change.cutoff)
    }
    chain.recorded(stored)
  }

  /** 保留接收证据，撤销作者超出切点的尾部不能再转发。 */
  private rejectTail(syncSpaceId: string, target: string, cutoff: SyncCoverage): void {
    const rows = this.database.prepare(`SELECT log_offset,replication_lane_id,actor_incarnation_id,sequence
      FROM sync_server_operations WHERE sync_space_id=? AND state='ACCEPTED'
      AND json_extract(operation_json,'$.authorDeviceId')=?`).iterate(syncSpaceId, target)
    const reject = this.database.prepare(`UPDATE sync_server_operations SET state='REJECTED',
      rejection_digest='rejected:' || operation_id || ':revoke-cutoff' WHERE log_offset=?`)
    for (const row of rows) {
      if (Number(row.sequence) > coveragePrefix(cutoff, String(row.replication_lane_id), String(row.actor_incarnation_id))) {
        reject.run(row.log_offset!)
      }
    }
  }

  /** 使用 SQLite 实际写回的对象推进内存账本，包含缺省序号和空目标。 */
  private insertAuthObject(object: SyncAuthProtocolObject): SyncAuthProtocolObject {
    const row = this.database.prepare(`
      INSERT INTO sync_server_auth_objects(
        auth_object_id,sync_space_id,auth_epoch,auth_sequence,object_type,author_device_id,owner_device_id,target_device_id,
        previous_epoch_final_accepted_prefix_json,revoke_cutoff_json,payload_json,payload_hash,signing_digest,author_signature,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      RETURNING *
    `).get(
      object.authObjectId, object.syncSpaceId, object.authEpoch, object.authSequence ?? 0, object.objectType, object.authorDeviceId, object.ownerDeviceId,
      object.targetDeviceId ?? null, canonicalJson(JSON.stringify(object.previousEpochFinalAcceptedPrefixByActorLane)),
      object.revokeCutoffByActorLane == null ? null : canonicalJson(JSON.stringify(object.revokeCutoffByActorLane)),
      object.payloadJson, object.payloadHash, object.signingDigest, object.authorSignature, Date.now(),
    )
    if (!row) throw new ServerStorageError('AUTH object was not persisted')
    return authObjectFromRow(row)
  }

  /** 同一设备重授仅恢复状态与任期，公钥绑定不可替换。 */
  private upsertMember(member: SyncServerMember): void {
    this.database.prepare(`
      INSERT INTO sync_server_members(sync_space_id,device_id,public_key_spki_base64,status,auth_epoch,updated_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,device_id) DO UPDATE SET status=excluded.status,auth_epoch=excluded.auth_epoch,updated_at=excluded.updated_at
    `).run(member.syncSpaceId, member.deviceId, member.publicKeySpkiBase64, member.status, member.authEpoch, Date.now())
  }

  /** 仅供一次日志写事务使用：本批不改授权，首次遇到新 Dot 才加载该空间的历史。 */
  operationAuthorization(space: string): OperationAuthorization {
    let view: OperationAuthority | undefined
    return (operation, member) => {
      view ??= new OperationAuthority(this.authLedger(space))
      return view.rejectionDigest(operation, member)
    }
  }

  /** 重放与首次拒绝沿用相同的撤销和代次分类规则。 */
  operationRejectionCode(
    operation: SyncOperationEnvelope,
    member: SyncServerMember,
    rejectionDigest: string
  ): 'AUTH_REVOKED' | 'AUTH_EPOCH_CUT' | 'AUTH_FAILED' {
    if (rejectionDigest.includes(':revoke-cutoff') || member.status === 'REVOKED') return 'AUTH_REVOKED'
    if (rejectionDigest.includes(':epoch-') || (operation.authEpoch != null && operation.authEpoch < member.authEpoch)) {
      return 'AUTH_EPOCH_CUT'
    }
    return 'AUTH_FAILED'
  }

  /** 仅扫描已接受的连续日志，不引用恢复快照或 peer 的公告。 */
  acceptedLogPrefix(syncSpaceId: string): SyncCoverage {
    const result: SyncCoverage = {}
    const rows = this.database.prepare(`
      SELECT replication_lane_id,actor_incarnation_id,sequence FROM sync_server_operations
      WHERE sync_space_id=? AND state='ACCEPTED' ORDER BY replication_lane_id,actor_incarnation_id,sequence
    `).iterate(syncSpaceId) as unknown as Iterable<{ replication_lane_id: string; actor_incarnation_id: string; sequence: number }>
    for (const row of rows) {
      const lane = row.replication_lane_id
      const actor = row.actor_incarnation_id
      const current = coveragePrefix(result, lane, actor)
      if (row.sequence === current + 1) {
        result[lane] ??= {}
        result[lane]![actor] = row.sequence
      }
    }
    return result
  }

  /** 只将目标设备实际使用过的 actor 纳入撤销下限。 */
  coverageForAuthor(syncSpaceId: string, deviceId: string, coverage: SyncCoverage): SyncCoverage {
    const actors = this.database.prepare(`SELECT DISTINCT replication_lane_id,actor_incarnation_id
      FROM sync_server_operations WHERE sync_space_id=? AND json_extract(operation_json,'$.authorDeviceId')=?`)
      .iterate(syncSpaceId, deviceId) as unknown as Iterable<{ replication_lane_id: string; actor_incarnation_id: string }>
    const result: SyncCoverage = {}
    for (const row of actors) {
      const prefix = coverage[row.replication_lane_id]?.[row.actor_incarnation_id] ?? 0
      if (prefix <= 0) continue
      result[row.replication_lane_id] ??= {}
      result[row.replication_lane_id]![row.actor_incarnation_id] = prefix
    }
    return result
  }
}

export type OperationAuthorization = (operation: SyncOperationEnvelope, member: SyncServerMember) => string | null

/** 只读授权视图以账本位置区分先撤销后重新授权，并复用已解析的稳定前缀。 */
class OperationAuthority {
  private readonly grants = new Map<string, number>()
  private readonly rootIndex: number
  private readonly checkpoints: { index: number; coverage: SyncCoverage }[] = []
  private readonly revocations: { index: number; object: SyncAuthProtocolObject }[] = []
  private readonly transitions: SyncAuthProtocolObject[] = []

  /** 日志插入不改变授权索引；按原账本顺序保留各代切点的优先级。 */
  constructor(private readonly ledger: SyncAuthLedgerPage) {
    this.rootIndex = ledger.objects.findIndex(object => object.objectType === 'SPACE_ROOT')
    ledger.objects.forEach((object, index) => {
      switch (object.objectType) {
        case 'AUTH_STABILITY_CHECKPOINT': {
          const coverage = parseCoverage(parseAuthPayload(object.payloadJson).acceptedPrefixByActorLane)
          this.checkpoints.push({ index, coverage })
          break
        }
        case 'MEMBER_REVOKE':
          this.revocations.push({ index, object })
          break
        case 'OWNER_TRANSFER':
        case 'OWNER_RECOVERY':
          this.transitions.push(object)
          this.grants.set(object.authObjectId, index)
          break
        case 'MEMBER_GRANT':
        case 'SPACE_ROOT':
          this.grants.set(object.authObjectId, index)
          break
      }
    })
  }

  /** 保留无账本历史库语义；完整账本先验原始授权，再按撤销、代次、未来代次判定。 */
  rejectionDigest(operation: SyncOperationEnvelope, member: SyncServerMember): string | null {
    const { authEpoch, operationId } = operation
    if (this.ledger.objects.length === 0) return this.memberRejection(operation, member)
    if (authEpoch == null) return `rejected:${operationId}:missing-auth-epoch`
    const grant = this.grantIndex(operation, authEpoch)
    if (grant === null) return `rejected:${operationId}:invalid-auth-grant`
    if (this.revoked(operation, grant)) return `rejected:${operationId}:revoke-cutoff`
    const cut = this.transitions.find(object => authEpoch < object.authEpoch &&
      operation.sequence > coveragePrefix(object.previousEpochFinalAcceptedPrefixByActorLane,
        operation.replicationLaneId, operation.actorIncarnationId))
    if (cut) return `rejected:${operationId}:epoch-${cut.authEpoch}-cut`
    return authEpoch > this.ledger.authEpoch ? `rejected:${operationId}:future-auth-epoch` : null
  }

  /** 旧库未建立签名账本时，沿用登记表的撤销状态与代次。 */
  private memberRejection(operation: SyncOperationEnvelope, member: SyncServerMember): string | null {
    const stale = operation.authEpoch != null && operation.authEpoch < member.authEpoch
    return member.status === 'REVOKED' || stale ? `rejected:${operation.operationId}:${member.authEpoch}` : null
  }

  /** 仅原始 OWNER 可省略 grant ID，其他设备必须使用授权时绑定的目标与代次。 */
  private grantIndex(operation: SyncOperationEnvelope, epoch: number): number | null {
    const index = operation.authGrantId ? this.grants.get(operation.authGrantId) : this.rootIndex
    if (index === undefined || index < 0) return null
    const grant = this.ledger.objects[index]!
    const author = grant.objectType === 'SPACE_ROOT' ? grant.ownerDeviceId : grant.targetDeviceId
    return author === operation.authorDeviceId && grant.authEpoch <= epoch ? index : null
  }

  /** 只承认授权之后的稳定证明；重新授权不会恢复旧授权被截断的尾部。 */
  private revoked(operation: SyncOperationEnvelope, grant: number): boolean {
    const { replicationLaneId, actorIncarnationId, sequence } = operation
    if (this.checkpoints.some(({ index, coverage }) =>
      index > grant && coveragePrefix(coverage, replicationLaneId, actorIncarnationId) >= sequence)) return false
    return this.revocations.some(({ index, object }) =>
      index > grant && object.targetDeviceId === operation.authorDeviceId &&
      sequence > coveragePrefix(object.revokeCutoffByActorLane ?? {}, replicationLaneId, actorIncarnationId))
  }
}

/** 将数据库固定列恢复为双方共用的签名对象。 */
function authObjectFromRow(row: Record<string, unknown>): SyncAuthProtocolObject {
  return {
    protocolVersion: SYNC_PROTOCOL_VERSION,
    authObjectId: String(row.auth_object_id),
    syncSpaceId: String(row.sync_space_id),
    authEpoch: Number(row.auth_epoch),
    authSequence: Number(row.auth_sequence ?? 0),
    objectType: String(row.object_type) as SyncAuthProtocolObject['objectType'],
    authorDeviceId: String(row.author_device_id),
    ownerDeviceId: String(row.owner_device_id),
    targetDeviceId: row.target_device_id == null ? null : String(row.target_device_id),
    previousEpochFinalAcceptedPrefixByActorLane: JSON.parse(String(row.previous_epoch_final_accepted_prefix_json)) as SyncCoverage,
    revokeCutoffByActorLane: row.revoke_cutoff_json == null ? null : JSON.parse(String(row.revoke_cutoff_json)) as SyncCoverage,
    payloadJson: String(row.payload_json),
    payloadHash: String(row.payload_hash),
    signingDigest: String(row.signing_digest),
    authorSignature: String(row.author_signature),
  }
}
