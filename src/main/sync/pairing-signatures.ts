import type { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import type { ActivePairingSession } from './pairing-sessions'
import {
  pairingCancelPayload, pairingConfirmPayload, pairingConfirmResponsePayload, verifyWithSpkiKey,
  type PairingCancelRequest, type PairingConfirmRequest, type PairingConfirmResponse
} from './sync-pairing'

/** R11 允许的双端时钟差，握手、确认及取消共用。 */
const MAX_CLOCK_SKEW_MS = 120_000

/** 拒绝缺失、非整数或窗口外的时间，不能让 NaN 绕过比较。 */
function fresh(timestamp: number | undefined): timestamp is number {
  return typeof timestamp === 'number' && Number.isSafeInteger(timestamp) && Math.abs(Date.now() - timestamp) <= MAX_CLOCK_SKEW_MS
}

/** 远端时间不能用本地时间填充。 */
export function requireFreshTimestamp(timestamp: number | undefined): asserts timestamp is number {
  if (!fresh(timestamp)) throw new Error('Pairing timestamp is expired or invalid')
}

/** 不改变会话状态；只有验证通过的请求才能解释 SAS 和用户意图。 */
export function confirmationError(session: ActivePairingSession, request: PairingConfirmRequest): string | null {
  if (request.syncSpaceId !== session.syncSpaceId || request.deviceId !== session.remoteDeviceId ||
      !fresh(request.timestamp) || typeof request.confirmed !== 'boolean' || typeof request.sasCode !== 'string') {
    return 'Pairing confirmation identity or timestamp is invalid'
  }
  if (!verifyWithSpkiKey(session.remoteStaticPublicKey, pairingConfirmPayload(request), request.signature)) {
    return 'Confirm signature verification failed'
  }
  return null
}

/** 旧端拒绝、过期、取消仅经固定公钥的 TLS 返回，成功和等待必须另验签。 */
export function verifyReceipt(session: ActivePairingSession, response: PairingConfirmResponse): void {
  if (response.sessionId !== session.sessionId) throw new Error('Pairing response session ID does not match')
  if (['REJECTED', 'EXPIRED', 'CANCELLED'].includes(response.status)) return
  if (response.status !== 'CONFIRMED' && response.status !== 'WAITING_PEER') throw new Error('Invalid confirmation status')
  requireFreshTimestamp(response.timestamp)
  const payload = pairingConfirmResponsePayload(session.sessionId, response.status, response.timestamp)
  if (!response.signature || !verifyWithSpkiKey(session.remoteStaticPublicKey, payload, response.signature)) {
    throw new Error('Pairing response signature verification failed')
  }
}

/** 幂等取消也必须来自原对端。 */
export function verifyCancellation(session: ActivePairingSession, request: PairingCancelRequest): void {
  if (!request.signature || !request.deviceId || !Number.isSafeInteger(request.timestamp) || !request.reason?.trim()) {
    throw new Error('AUTH_FAILED: Cancel request missing required authentication fields')
  }
  if (!fresh(request.timestamp)) throw new Error('AUTH_FAILED: Cancel request expired: clock skew too large')
  if (request.deviceId !== session.remoteDeviceId) throw new Error('AUTH_FAILED: Cancel request device mismatch')
  if (!verifyWithSpkiKey(session.remoteStaticPublicKey, pairingCancelPayload(request), request.signature)) {
    throw new Error('AUTH_FAILED: Invalid signature on cancel request')
  }
}

/** 出站消息锁定握手身份，每次重放重新签发时间戳。 */
export class PairingSignatures {
  constructor(private readonly keys: DesktopSyncDeviceSigningKeyStore) {}

  /** 用户确认和轮询发送同样的签名请求。 */
  confirm(session: ActivePairingSession): PairingConfirmRequest {
    const { sessionId, syncSpaceId, sasCode, origin: { deviceId } } = session
    const fields = { sessionId, syncSpaceId, deviceId, sasCode, confirmed: true, timestamp: Date.now() }
    return { ...fields, signature: this.keys.signBase64(deviceId, pairingConfirmPayload(fields).toString('utf8')) }
  }

  /** 不能因为回包丢失而重复签发授权，重放只重新生成回执。 */
  receipt(session: ActivePairingSession): PairingConfirmResponse {
    const status = session.status === 'CONFIRMED' ? 'CONFIRMED' : 'WAITING_PEER'
    const timestamp = Date.now()
    const payload = pairingConfirmResponsePayload(session.sessionId, status, timestamp)
    const signature = this.keys.signBase64(session.origin.deviceId, payload.toString('utf8'))
    return { sessionId: session.sessionId, status, timestamp, signature, message: session.failureMessage }
  }

  /** 取消签名覆盖会话、原因和设备身份。 */
  cancel(session: ActivePairingSession, reason: string): PairingCancelRequest {
    const { sessionId, origin: { deviceId } } = session
    const fields = { sessionId, deviceId, reason, timestamp: Date.now() }
    return { ...fields, signature: this.keys.signBase64(deviceId, pairingCancelPayload(fields).toString('utf8')) }
  }
}
