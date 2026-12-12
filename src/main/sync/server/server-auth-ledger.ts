import type { DatabaseSync } from 'node:sqlite'
import type { SyncAuthLedgerPage, SyncAuthProtocolObject, SyncCoverage, SyncOperationEnvelope } from '../../../shared/sync-protocol'
import { SYNC_PROTOCOL_VERSION, coveragePrefix, coverageDominates, normalizeSyncCoverage, mergeSyncCoverage } from '../../../shared/sync-protocol'
import { canonicalJson } from '../sync-operation-canonicalizer'
import { canonicalAuthObjectContent, validateSyncAuthProtocolObject, verifySyncAuthSignature, verifyOwnerRecoveryProof, verifyOwnerTransferAcceptance } from '../sync-auth-wire'
import { SyncServerError } from './server-error'

export interface SyncServerMember {
  syncSpaceId: string
  deviceId: string
  publicKeySpkiBase64: string
  status: 'ACTIVE' | 'REVOKED'
  authEpoch: number
}

/** 签名授权链是唯一成员真源，注册表只是同事务更新的查询索引。 */
export class ServerAuthLedger {
  constructor(private readonly database: DatabaseSync) {}

  /** 在单个事务内绑定首次设备公钥及签名根。重试不能恢复已撤销的设备。 */
  initializeSpace(root: SyncAuthProtocolObject): void {
    const space = root.syncSpaceId
    const existing = this.authLedger(space).objects[0]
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
    this.database.exec('BEGIN IMMEDIATE')
    try {
      this.registerMember({ syncSpaceId: space, deviceId: root.ownerDeviceId, publicKeySpkiBase64: key, status: 'ACTIVE', authEpoch: 0 })
      this.appendAuthObject(space, root)
      this.database.exec('COMMIT')
    } catch (error) {
      // 无效签名不能在成员表留下已授权的设备。
      this.database.exec('ROLLBACK')
      throw error
    }
  }

  registerMember(member: SyncServerMember): void {
    const existing = this.findMember(member.syncSpaceId, member.deviceId)
    if (existing && existing.publicKeySpkiBase64 !== member.publicKeySpkiBase64) throw new SyncServerError(409, 'AUTH_KEY_COLLISION', 'Device public key cannot be replaced')
    this.database.prepare(`
      INSERT INTO sync_server_members(sync_space_id,device_id,public_key_spki_base64,status,auth_epoch,updated_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,device_id) DO UPDATE SET status=excluded.status,auth_epoch=excluded.auth_epoch,updated_at=excluded.updated_at
    `).run(member.syncSpaceId, member.deviceId, member.publicKeySpkiBase64, member.status, member.authEpoch, Date.now())
  }

  revokeMember(syncSpaceId: string, deviceId: string, authEpoch: number): void {
    const existing = this.findMember(syncSpaceId, deviceId)
    if (!existing) throw new SyncServerError(404, 'AUTH_UNKNOWN_DEVICE', `Unknown device ${deviceId}`)
    this.database.prepare(`UPDATE sync_server_members SET status='REVOKED',auth_epoch=?,updated_at=? WHERE sync_space_id=? AND device_id=?`)
      .run(authEpoch, Date.now(), syncSpaceId, deviceId)
  }

  findMember(syncSpaceId: string, deviceId: string): SyncServerMember | null {
    const row = this.database.prepare('SELECT * FROM sync_server_members WHERE sync_space_id=? AND device_id=? LIMIT 1').get(syncSpaceId, deviceId) as Record<string, unknown> | undefined
    return row ? {
      syncSpaceId: String(row.sync_space_id), deviceId: String(row.device_id), publicKeySpkiBase64: String(row.public_key_spki_base64),
      status: String(row.status) as SyncServerMember['status'], authEpoch: Number(row.auth_epoch)
    } : null
  }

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

  appendAuthObjects(syncSpaceId: string, objects: SyncAuthProtocolObject[]): SyncAuthLedgerPage {
    if (objects.length === 0) return this.authLedger(syncSpaceId)
    this.database.exec('BEGIN IMMEDIATE')
    try {
      for (const object of [...objects].sort((a, b) => a.authEpoch - b.authEpoch || (a.authSequence ?? 0) - (b.authSequence ?? 0))) this.appendAuthObject(syncSpaceId, object)
      this.database.exec('COMMIT')
      return this.authLedger(syncSpaceId)
    } catch (error) {
      try { this.database.exec('ROLLBACK') } catch { /* preserve original validation error */ }
      throw error
    }
  }

  private appendAuthObject(syncSpaceId: string, object: SyncAuthProtocolObject): void {
    validateSyncAuthProtocolObject(object)
    if (object.syncSpaceId !== syncSpaceId) throw new SyncServerError(400, 'AUTH_SPACE_MISMATCH', 'AUTH object Sync Space does not match endpoint')
    const existingRow = this.database.prepare('SELECT * FROM sync_server_auth_objects WHERE auth_object_id=?').get(object.authObjectId) as Record<string, unknown> | undefined
    if (existingRow) {
      const existing = authObjectFromRow(existingRow)
      if (canonicalAuthObjectContent(existing) !== canonicalAuthObjectContent(object)) throw new SyncServerError(409, 'AUTH_COLLISION', 'AUTH object identity differs from stored history')
      return
    }

    const member = this.findMember(syncSpaceId, object.authorDeviceId)
    if (!member || member.status !== 'ACTIVE') throw new SyncServerError(403, 'AUTH_FAILED', 'AUTH object author is not an active member')
    if (!verifySyncAuthSignature(object, member.publicKeySpkiBase64)) throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', 'AUTH object signature verification failed')

    const current = this.authLedger(syncSpaceId)
    const currentObjects = current.objects
    if (currentObjects.some((prior) => prior.authEpoch === object.authEpoch && (prior.authSequence ?? 0) === (object.authSequence ?? 0))) {
      throw new SyncServerError(409, 'AUTH_COLLISION', 'Conflicting AUTH object at the same epoch and sequence')
    }
    const expectedSequence = currentObjects.length === 0 || object.authEpoch > current.authEpoch ? 0 : (currentObjects.at(-1)!.authSequence ?? 0) + 1
    if ((object.authSequence ?? 0) !== expectedSequence) {
      throw new SyncServerError(409, 'AUTH_SEQUENCE_GAP', `Expected authSequence ${expectedSequence}, got ${object.authSequence}`)
    }

    if (currentObjects.length === 0) {
      if (object.objectType !== 'SPACE_ROOT' || object.authEpoch !== 0 || object.authorDeviceId !== object.ownerDeviceId || object.previousEpochFinalAcceptedPrefixByActorLane && Object.keys(object.previousEpochFinalAcceptedPrefixByActorLane).length > 0) {
        throw new SyncServerError(409, 'AUTH_EPOCH_CONFLICT', 'The first AUTH object must be a single-owner SPACE_ROOT at epoch 0')
      }
      const root = parseAuthPayload(object.payloadJson)
      if ((root.ownerPublicKeySpkiBase64 ?? root.publicKeySpkiBase64) !== member.publicKeySpkiBase64) {
        throw new SyncServerError(403, 'AUTH_FAILED', 'Space root must bind the confirmed owner key')
      }
      this.insertAuthObject(object)
      return
    }

    const owner = current.ownerDeviceId
    if (object.objectType === 'SPACE_ROOT') throw new SyncServerError(403, 'AUTH_FAILED', 'Space root is immutable')
    if (!owner) throw new SyncServerError(409, 'AUTH_EPOCH_CONFLICT', 'AUTH history has no current owner')
    const payload = parseAuthPayload(object.payloadJson)
    const transition = object.objectType === 'OWNER_TRANSFER' || object.objectType === 'OWNER_RECOVERY'
    if (transition) return this.transition(object, current, payload)
    this.applyCurrentEpoch(object, current, payload)
  }

  /** 切换任期需验证旧任期切点，且新 OWNER 必须已是成员。 */
  private transition(object: SyncAuthProtocolObject, current: SyncAuthLedgerPage, payload: Record<string, unknown>): void {
    const { syncSpaceId } = object
    const owner = current.ownerDeviceId
    if (object.authEpoch !== current.authEpoch + 1) throw new SyncServerError(409, 'AUTH_EPOCH_CONFLICT', 'Owner epoch must advance exactly once')
    if (object.previousEpochFinalAcceptedPrefixByActorLane && !coverageEquals(object.previousEpochFinalAcceptedPrefixByActorLane, this.acceptedCoverage(syncSpaceId))) {
      throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Owner epoch transition must carry the current accepted coverage cut')
    }
    const target = this.requireTarget(object)
    if (object.ownerDeviceId !== target) throw new SyncServerError(403, 'AUTH_FAILED', 'New owner must match targetDeviceId')
    if (object.objectType === 'OWNER_TRANSFER' && object.authorDeviceId !== owner) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Only the current owner can transfer ownership')
    }
    if (object.objectType === 'OWNER_RECOVERY') this.verifyRecovery(object, target, payload)
    const targetMember = this.findMember(syncSpaceId, target)
    if (!targetMember || targetMember.status !== 'ACTIVE') throw new SyncServerError(409, 'AUTH_UNKNOWN_DEVICE', 'New owner must already be an active member')
    if (payload.publicKeySpkiBase64 !== targetMember.publicKeySpkiBase64) throw new SyncServerError(403, 'AUTH_FAILED', 'Transition must bind the new owner key')
    if (object.objectType === 'OWNER_TRANSFER') {
      const acceptance = nonBlankString(payload.ownerAcceptanceSignature)
      if (!acceptance || !verifyOwnerTransferAcceptance(syncSpaceId, object.authEpoch, target,
        object.previousEpochFinalAcceptedPrefixByActorLane, acceptance, targetMember.publicKeySpkiBase64)) {
        throw new SyncServerError(403, 'AUTH_FAILED', 'OWNER_TRANSFER requires the new owner acceptance signature')
      }
    }
    this.insertAuthObject(object)
  }

  /** 恢复证明的公钥来自初始 SPACE_ROOT，而不是新设备自报的公钥。 */
  private verifyRecovery(object: SyncAuthProtocolObject, target: string, payload: Record<string, unknown>): void {
    const { syncSpaceId } = object
    const recoveryProof = nonBlankString(payload.recoveryProof)
    if (!recoveryProof) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Owner recovery requires a recovery proof when the old owner is unavailable')
    }
    const spaceRoot = this.authLedger(syncSpaceId).objects[0]
    const spaceRootPayload = spaceRoot ? parseAuthPayload(spaceRoot.payloadJson) : {}
    const rootKey = nonBlankString(spaceRootPayload.spaceRootPublicKey)
    if (!rootKey) {
      throw new SyncServerError(500, 'AUTH_FAILED', 'Cannot resolve SpaceRoot public key for recovery validation')
    }
    const validProof = verifyOwnerRecoveryProof(
      syncSpaceId,
      object.authEpoch,
      target,
      object.previousEpochFinalAcceptedPrefixByActorLane,
      recoveryProof,
      rootKey
    )
    if (!validProof) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Invalid OWNER_RECOVERY cryptographic proof signature')
    }
  }

  /** 同一任期只有 OWNER 可以追加授权。 */
  private applyCurrentEpoch(object: SyncAuthProtocolObject, current: SyncAuthLedgerPage, payload: Record<string, unknown>): void {
    const { syncSpaceId } = object
    const owner = current.ownerDeviceId
    if (object.authEpoch !== current.authEpoch || object.ownerDeviceId !== owner || object.authorDeviceId !== owner) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Only the current owner may mutate the current AUTH epoch')
    }
    if (Object.keys(object.previousEpochFinalAcceptedPrefixByActorLane).length > 0) {
      throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Same-epoch AUTH objects cannot carry a previous-epoch cut')
    }

    if (object.objectType === 'MEMBER_GRANT') {
      const target = this.requireTarget(object)
      const publicKey = nonBlankString(payload.publicKeySpkiBase64)
      if (!publicKey) throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', 'MEMBER_GRANT payload must contain a public key')
      const existing = this.findMember(syncSpaceId, target)
      if (existing && existing.publicKeySpkiBase64 !== publicKey) throw new SyncServerError(409, 'AUTH_KEY_COLLISION', 'Granted device public key cannot be replaced')
      this.insertAuthObject(object)
      this.upsertMember({ syncSpaceId, deviceId: target, publicKeySpkiBase64: publicKey, status: 'ACTIVE', authEpoch: current.authEpoch })
      return
    }

    if (object.objectType === 'MEMBER_REVOKE') return this.revoke(object)

    if (object.objectType === 'AUTH_STABILITY_CHECKPOINT') {
      const stable = parseCoverage(payload.acceptedPrefixByActorLane)
      // LAN 上已由 OWNER 签名的稳定前缀可能先于日志抵达。只记录授权，不推进本机接收或保留向量。
      const previousStable = this.latestAuthStabilityCoverage(syncSpaceId)
      if (!coverageDominates(stable, previousStable)) {
        throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Stability checkpoint cannot move backwards')
      }
      this.insertAuthObject(object)
      return
    }

    throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', `Unsupported AUTH mutation ${object.objectType}`)
  }

  /** 在撤销事务内失效超出切点的已存尾部，保留接收证据但不再转发。 */
  private revoke(object: SyncAuthProtocolObject): void {
    const { syncSpaceId } = object
    const target = this.requireTarget(object)
    const existing = this.findMember(syncSpaceId, target)
    if (!existing) throw new SyncServerError(404, 'AUTH_UNKNOWN_DEVICE', `Unknown device ${target}`)
    const cutoff = object.revokeCutoffByActorLane ?? {}
    if (!coverageDominates(this.acceptedCoverage(syncSpaceId), cutoff)) {
      throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Revoke cutoff cannot exceed accepted coverage')
    }
    const stable = this.latestAuthStabilityCoverage(syncSpaceId)
    const targetStable = this.coverageForAuthor(syncSpaceId, target, stable)
    if (!coverageDominates(cutoff, targetStable)) {
      throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Revoke cutoff cannot cross stable authorized history')
    }
    this.insertAuthObject(object)
    this.database.prepare('UPDATE sync_server_members SET status=\'REVOKED\',auth_epoch=?,updated_at=? WHERE sync_space_id=? AND device_id=?')
      .run(object.authEpoch, Date.now(), syncSpaceId, target)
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

  private insertAuthObject(object: SyncAuthProtocolObject): void {
    this.database.prepare(`
      INSERT INTO sync_server_auth_objects(
        auth_object_id,sync_space_id,auth_epoch,auth_sequence,object_type,author_device_id,owner_device_id,target_device_id,
        previous_epoch_final_accepted_prefix_json,revoke_cutoff_json,payload_json,payload_hash,signing_digest,author_signature,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      object.authObjectId, object.syncSpaceId, object.authEpoch, object.authSequence ?? 0, object.objectType, object.authorDeviceId, object.ownerDeviceId,
      object.targetDeviceId ?? null, canonicalJson(JSON.stringify(object.previousEpochFinalAcceptedPrefixByActorLane)),
      object.revokeCutoffByActorLane == null ? null : canonicalJson(JSON.stringify(object.revokeCutoffByActorLane)),
      object.payloadJson, object.payloadHash, object.signingDigest, object.authorSignature, Date.now(),
    )
  }

  private upsertMember(member: SyncServerMember): void {
    this.database.prepare(`
      INSERT INTO sync_server_members(sync_space_id,device_id,public_key_spki_base64,status,auth_epoch,updated_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,device_id) DO UPDATE SET public_key_spki_base64=excluded.public_key_spki_base64,status=excluded.status,auth_epoch=excluded.auth_epoch,updated_at=excluded.updated_at
    `).run(member.syncSpaceId, member.deviceId, member.publicKeySpkiBase64, member.status, member.authEpoch, Date.now())
  }

  private requireTarget(object: SyncAuthProtocolObject): string {
    if (!object.targetDeviceId?.trim()) throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', `${object.objectType} requires targetDeviceId`)
    return object.targetDeviceId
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

  private acceptedCoverage(syncSpaceId: string): SyncCoverage {
    const result: SyncCoverage = {}
    const rows = this.database.prepare(`
      SELECT replication_lane_id,actor_incarnation_id,sequence FROM sync_server_operations
      WHERE sync_space_id=? AND state='ACCEPTED' ORDER BY replication_lane_id,actor_incarnation_id,sequence
    `).all(syncSpaceId) as unknown as Array<{ replication_lane_id: string; actor_incarnation_id: string; sequence: number }>
    for (const row of rows) {
      const lane = row.replication_lane_id
      const actor = row.actor_incarnation_id
      const current = coveragePrefix(result, lane, actor)
      if (row.sequence === current + 1) {
        result[lane] ??= {}
        result[lane]![actor] = row.sequence
      }
    }
    // 既有签名稳定前缀与本机接收事实都不能被换主切断；两者不互相替代。
    return mergeSyncCoverage(result, this.latestAuthStabilityCoverage(syncSpaceId))
  }

  private latestAuthStabilityCoverage(syncSpaceId: string): SyncCoverage {
    const checkpoint = [...this.authLedger(syncSpaceId).objects]
      .reverse()
      .find((object) => object.objectType === 'AUTH_STABILITY_CHECKPOINT')
    if (!checkpoint) return {}
    return parseCoverage(parseAuthPayload(checkpoint.payloadJson).acceptedPrefixByActorLane)
  }

  private coverageForAuthor(syncSpaceId: string, deviceId: string, coverage: SyncCoverage): SyncCoverage {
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

export function parseAuthPayload(payloadJson: string): Record<string, unknown> {
  try {
    const value = JSON.parse(payloadJson) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('payload must be an object')
    return value as Record<string, unknown>
  } catch (error) {
    throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', error instanceof Error ? error.message : 'Invalid AUTH payload')
  }
}

export function parseCoverage(value: unknown): SyncCoverage {
  try { return normalizeSyncCoverage(value) }
  catch (error) { throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', error instanceof Error ? error.message : 'Invalid AUTH coverage') }
}

function nonBlankString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function coverageEquals(left: SyncCoverage, right: SyncCoverage): boolean {
  return canonicalJson(JSON.stringify(normalizeSyncCoverage(left))) === canonicalJson(JSON.stringify(normalizeSyncCoverage(right)))
}
