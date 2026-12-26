import type { SyncAuthLedgerPage, SyncAuthProtocolObject, SyncCoverage } from '../../../shared/sync-protocol'
import { coverageDominates, mergeSyncCoverage, normalizeSyncCoverage } from '../../../shared/sync-protocol'
import { canonicalJson } from '../sync-operation-canonicalizer'
import { verifySyncAuthSignature, verifyOwnerRecoveryProof, verifyOwnerTransferAcceptance } from '../sync-auth-wire'
import { SyncServerError } from './server-error'

export interface SyncServerMember {
  syncSpaceId: string
  deviceId: string
  publicKeySpkiBase64: string
  status: 'ACTIVE' | 'REVOKED'
  authEpoch: number
}

interface AuthFacts {
  findMember(space: string, device: string): SyncServerMember | null
  acceptedLogPrefix(space: string): SyncCoverage
  coverageForAuthor(space: string, device: string, stable: SyncCoverage): SyncCoverage
}

type MemberChange =
  | { kind: 'grant'; member: SyncServerMember }
  | { kind: 'revoke'; device: string; cutoff: SyncCoverage }
  | { kind: 'unchanged' }

/** 账本中同一任期的序号唯一，序号零允许在线协议中省略。 */
function position(object: SyncAuthProtocolObject): string {
  return `${object.authEpoch}:${object.authSequence ?? 0}`
}

/** 只在单次 AUTH 写事务中使用。逐条判定，不直接写库；下一条仅能看到已落库的前项。 */
export class AuthChain {
  private readonly positions = new Set<string>()
  private readonly objects: SyncAuthProtocolObject[] = []
  private checkpoint: SyncAuthProtocolObject | undefined

  /** 只扫描一次有序历史，保留跨任期的最新稳定证明。 */
  constructor(history: SyncAuthProtocolObject[], private readonly facts: AuthFacts) {
    for (const object of history) this.recorded(object)
  }

  /** 取数据库写回的规范对象而非请求对象，保留旧客户端省略字段的回包语义。 */
  recorded(object: SyncAuthProtocolObject): void {
    this.objects.push(object)
    this.positions.add(position(object))
    if (object.objectType === 'AUTH_STABILITY_CHECKPOINT') this.checkpoint = object
  }

  /** 回执的所有字段与最后一条实际持久记录一致。 */
  page(): SyncAuthLedgerPage {
    const last = this.objects.at(-1)
    return { objects: this.objects, authEpoch: last?.authEpoch ?? 0, ownerDeviceId: last?.ownerDeviceId ?? null,
      authStabilityCheckpointId: this.checkpoint?.authObjectId ?? null }
  }

  /** 设备必须仍处于激活状态，签名、位置和权限全部成立后才生成成员索引变更。 */
  authorize(object: SyncAuthProtocolObject): MemberChange {
    const member = this.facts.findMember(object.syncSpaceId, object.authorDeviceId)
    if (!member || member.status !== 'ACTIVE') throw new SyncServerError(403, 'AUTH_FAILED', 'AUTH object author is not an active member')
    if (!verifySyncAuthSignature(object, member.publicKeySpkiBase64)) {
      throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', 'AUTH object signature verification failed')
    }
    const last = this.objects.at(-1)
    this.requireNextPosition(object, last)
    if (!last) return this.authorizeRoot(object, member)
    if (object.objectType === 'SPACE_ROOT') throw new SyncServerError(403, 'AUTH_FAILED', 'Space root is immutable')
    if (!last.ownerDeviceId) throw new SyncServerError(409, 'AUTH_EPOCH_CONFLICT', 'AUTH history has no current owner')
    const payload = parseAuthPayload(object.payloadJson)
    if (object.objectType === 'OWNER_TRANSFER' || object.objectType === 'OWNER_RECOVERY') {
      return this.transition(object, last, payload)
    }
    return this.applyCurrentEpoch(object, last, payload)
  }

  /** 重复位置是冲突；新任期从零开始，同任期不能跳号。 */
  private requireNextPosition(object: SyncAuthProtocolObject, last?: SyncAuthProtocolObject): void {
    if (this.positions.has(position(object))) {
      throw new SyncServerError(409, 'AUTH_COLLISION', 'Conflicting AUTH object at the same epoch and sequence')
    }
    const expected = !last || object.authEpoch > last.authEpoch ? 0 : (last.authSequence ?? 0) + 1
    if ((object.authSequence ?? 0) !== expected) {
      throw new SyncServerError(409, 'AUTH_SEQUENCE_GAP', `Expected authSequence ${expected}, got ${object.authSequence}`)
    }
  }

  /** 首条必须由已确认的 OWNER 公钥自签，不能夹带前任期切点。 */
  private authorizeRoot(object: SyncAuthProtocolObject, member: SyncServerMember): MemberChange {
    if (object.objectType !== 'SPACE_ROOT' || object.authEpoch !== 0 || object.authorDeviceId !== object.ownerDeviceId ||
        Object.keys(object.previousEpochFinalAcceptedPrefixByActorLane).length > 0) {
      throw new SyncServerError(409, 'AUTH_EPOCH_CONFLICT', 'The first AUTH object must be a single-owner SPACE_ROOT at epoch 0')
    }
    const root = parseAuthPayload(object.payloadJson)
    if ((root.ownerPublicKeySpkiBase64 ?? root.publicKeySpkiBase64) !== member.publicKeySpkiBase64) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Space root must bind the confirmed owner key')
    }
    return { kind: 'unchanged' }
  }

  /** 切换任期须完整承接签名稳定前缀和本机已接收的连续有效日志。 */
  private transition(object: SyncAuthProtocolObject, last: SyncAuthProtocolObject, payload: Record<string, unknown>): MemberChange {
    if (object.authEpoch !== last.authEpoch + 1) throw new SyncServerError(409, 'AUTH_EPOCH_CONFLICT', 'Owner epoch must advance exactly once')
    const accepted = mergeSyncCoverage(this.facts.acceptedLogPrefix(object.syncSpaceId), this.stableCoverage())
    if (!coverageEquals(object.previousEpochFinalAcceptedPrefixByActorLane, accepted)) {
      throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Owner epoch transition must carry the current accepted coverage cut')
    }
    const target = this.requireTarget(object)
    if (object.ownerDeviceId !== target) throw new SyncServerError(403, 'AUTH_FAILED', 'New owner must match targetDeviceId')
    if (object.objectType === 'OWNER_TRANSFER' && object.authorDeviceId !== last.ownerDeviceId) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Only the current owner can transfer ownership')
    }
    if (object.objectType === 'OWNER_RECOVERY') this.verifyRecovery(object, target, payload)
    this.requireSuccessor(object, target, payload)
    return { kind: 'unchanged' }
  }

  /** 新 OWNER 必须是已登记成员；主动转让还需要新 OWNER 对同一切点签名接受。 */
  private requireSuccessor(object: SyncAuthProtocolObject, target: string, payload: Record<string, unknown>): void {
    const targetMember = this.facts.findMember(object.syncSpaceId, target)
    if (!targetMember || targetMember.status !== 'ACTIVE') throw new SyncServerError(409, 'AUTH_UNKNOWN_DEVICE', 'New owner must already be an active member')
    if (payload.publicKeySpkiBase64 !== targetMember.publicKeySpkiBase64) throw new SyncServerError(403, 'AUTH_FAILED', 'Transition must bind the new owner key')
    if (object.objectType !== 'OWNER_TRANSFER') return
    const acceptance = nonBlankString(payload.ownerAcceptanceSignature)
    if (!acceptance || !verifyOwnerTransferAcceptance(object.syncSpaceId, object.authEpoch, target,
      object.previousEpochFinalAcceptedPrefixByActorLane, acceptance, targetMember.publicKeySpkiBase64)) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'OWNER_TRANSFER requires the new owner acceptance signature')
    }
  }

  /** 恢复证明的公钥来自初始 SPACE_ROOT，而不是新设备自报的公钥。 */
  private verifyRecovery(object: SyncAuthProtocolObject, target: string, payload: Record<string, unknown>): void {
    const { syncSpaceId } = object
    const recoveryProof = nonBlankString(payload.recoveryProof)
    if (!recoveryProof) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Owner recovery requires a recovery proof when the old owner is unavailable')
    }
    const spaceRoot = this.objects[0]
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

  /** 同任期只允许 OWNER 操作，授权证明不能推进本机接收或保留向量。 */
  private applyCurrentEpoch(object: SyncAuthProtocolObject, last: SyncAuthProtocolObject, payload: Record<string, unknown>): MemberChange {
    if (object.authEpoch !== last.authEpoch || object.ownerDeviceId !== last.ownerDeviceId || object.authorDeviceId !== last.ownerDeviceId) {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Only the current owner may mutate the current AUTH epoch')
    }
    if (Object.keys(object.previousEpochFinalAcceptedPrefixByActorLane).length > 0) {
      throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Same-epoch AUTH objects cannot carry a previous-epoch cut')
    }
    switch (object.objectType) {
      case 'MEMBER_GRANT': return this.grant(object, payload)
      case 'MEMBER_REVOKE': return this.revoke(object)
      case 'AUTH_STABILITY_CHECKPOINT':
        if (!coverageDominates(parseCoverage(payload.acceptedPrefixByActorLane), this.stableCoverage())) {
          throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Stability checkpoint cannot move backwards')
        }
        return { kind: 'unchanged' }
      default: throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', `Unsupported AUTH mutation ${object.objectType}`)
    }
  }

  /** 重新授予同一设备时必须沿用原公钥。 */
  private grant(object: SyncAuthProtocolObject, payload: Record<string, unknown>): MemberChange {
    const deviceId = this.requireTarget(object)
    const publicKeySpkiBase64 = nonBlankString(payload.publicKeySpkiBase64)
    if (!publicKeySpkiBase64) throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', 'MEMBER_GRANT payload must contain a public key')
    const existing = this.facts.findMember(object.syncSpaceId, deviceId)
    if (existing && existing.publicKeySpkiBase64 !== publicKeySpkiBase64) {
      throw new SyncServerError(409, 'AUTH_KEY_COLLISION', 'Granted device public key cannot be replaced')
    }
    return { kind: 'grant', member: { syncSpaceId: object.syncSpaceId, deviceId, publicKeySpkiBase64,
      status: 'ACTIVE', authEpoch: object.authEpoch } }
  }

  /** 撤销不能超出已有证据，更不能切断目标作者已由 OWNER 稳定确认的历史。 */
  private revoke(object: SyncAuthProtocolObject): MemberChange {
    const { syncSpaceId } = object
    const device = this.requireTarget(object)
    if (!this.facts.findMember(syncSpaceId, device)) throw new SyncServerError(404, 'AUTH_UNKNOWN_DEVICE', `Unknown device ${device}`)
    const cutoff = object.revokeCutoffByActorLane ?? {}
    const stable = this.stableCoverage()
    const accepted = mergeSyncCoverage(this.facts.acceptedLogPrefix(syncSpaceId), stable)
    if (!coverageDominates(accepted, cutoff)) {
      throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Revoke cutoff cannot exceed accepted coverage')
    }
    if (!coverageDominates(cutoff, this.facts.coverageForAuthor(syncSpaceId, device, stable))) {
      throw new SyncServerError(409, 'AUTH_CUT_MISMATCH', 'Revoke cutoff cannot cross stable authorized history')
    }
    return { kind: 'revoke', device, cutoff }
  }

  /** 上一条稳定证明可能刚刚在同一批内落库。 */
  private stableCoverage(): SyncCoverage {
    if (!this.checkpoint) return {}
    return parseCoverage(parseAuthPayload(this.checkpoint.payloadJson).acceptedPrefixByActorLane)
  }

  /** 授权写入目标必须由签名对象明确指定。 */
  private requireTarget(object: SyncAuthProtocolObject): string {
    if (!object.targetDeviceId?.trim()) throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', `${object.objectType} requires targetDeviceId`)
    return object.targetDeviceId
  }
}

/** 签名负载必须是对象，才能读取公钥和稳定证明。 */
export function parseAuthPayload(payloadJson: string): Record<string, unknown> {
  try {
    const value = JSON.parse(payloadJson) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('payload must be an object')
    return value as Record<string, unknown>
  } catch (error) {
    // 负载结构错误沿用 AUTH 协议的输入错误。
    throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', error instanceof Error ? error.message : 'Invalid AUTH payload')
  }
}

/** 保留 v1 的覆盖格式与错误分类。 */
export function parseCoverage(value: unknown): SyncCoverage {
  try { return normalizeSyncCoverage(value) }
  catch (error) {
    // 覆盖格式不合法时不能作为授权或恢复证据。
    throw new SyncServerError(400, 'INVALID_AUTH_OBJECT', error instanceof Error ? error.message : 'Invalid AUTH coverage')
  }
}

/** 证明与公钥不能为空，沿用历史对象的首尾空白处理。 */
function nonBlankString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** 代次切点要求双向相等，不能仅证明其未领先。 */
function coverageEquals(left: SyncCoverage, right: SyncCoverage): boolean {
  return canonicalJson(JSON.stringify(normalizeSyncCoverage(left))) === canonicalJson(JSON.stringify(normalizeSyncCoverage(right)))
}
