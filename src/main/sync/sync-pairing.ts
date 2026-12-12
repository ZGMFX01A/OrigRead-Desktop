import { createHash, generateKeyPairSync, verify, createPublicKey, createPrivateKey, diffieHellman, hkdfSync } from 'node:crypto'

/** SAS 转录与授权采用的 R11 协议版本。 */
export const SYNC_PROTOCOL_VERSION = 1
/** 与 Android 共用的 HKDF 上下文。 */
export const PAIRING_HKDF_INFO = 'OrigRead-Sync-Pairing-Session-Key-v1'

/** P-256 握手派生 256 位会话密钥。 */
const SESSION_KEY_BYTES = 32

export interface SyncHandshakeHello {
  protocolVersion: number
  syncSpaceId: string
  deviceId: string
  ephemeralPublicKey: string
  nonce: string
}

export interface SyncHandshakeTranscript {
  initiator: SyncHandshakeHello
  responder: SyncHandshakeHello
  staticIdentityKeys: string[]
}

export interface PairingStartRequest {
  protocolVersion: number
  syncSpaceId: string
  initiatorDeviceId: string
  initiatorDisplayName: string
  initiatorPlatform: string
  initiatorEphemeralPublicKey: string
  initiatorStaticPublicKey: string
  initiatorPort: number // 端口为强制绑定字段，不得为空或临时端口 (B07)
  mode?: 'MATCH_OR_JOIN' | 'JOIN_TARGET' | 'MATCH_EXISTING'
  nonce: string
  timestamp: number
  signature: string
}

export interface PairingStartResponse {
  sessionId: string
  protocolVersion: number
  syncSpaceId: string
  responderDeviceId: string
  responderDisplayName: string
  responderPlatform: string
  responderEphemeralPublicKey: string
  responderStaticPublicKey: string
  responderPort: number // 端口为强制绑定字段 (B07)
  nonce: string
  timestamp: number
  sasCode: string
  initiatorFingerprint: string
  responderFingerprint: string
  expiresAt: number
  signature: string
}

export interface PairingConfirmRequest {
  sessionId: string
  syncSpaceId: string
  deviceId: string
  sasCode: string
  confirmed: boolean
  timestamp: number
  signature: string
}

export interface PairingConfirmResponse {
  sessionId: string
  status: 'CONFIRMED' | 'WAITING_PEER' | 'REJECTED' | 'EXPIRED' | 'CANCELLED'
  message?: string
  signature?: string
  timestamp?: number
}

export interface PairingCancelRequest {
  sessionId: string
  reason: string
  deviceId: string
  timestamp: number
  signature: string // 取消请求必须带有合法签名，禁止未签名取消 (B13)
}

export type { PublicPairingStatusDto } from '../../shared/sync-pairing-status'

/** 一次握手只生成一对 P-256 临时密钥。 */
export function generateEphemeralKeyPair(): { publicKeySpkiBase64: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1'
  })
  const publicKeySpkiBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  return { publicKeySpkiBase64, privateKeyPem }
}

/** 使用对端 SPKI 验证 R11 原始载荷。 */
export function verifyWithSpkiKey(publicKeySpkiBase64: string, data: Buffer, signatureBase64: string): boolean {
  try {
    const keyDer = Buffer.from(publicKeySpkiBase64, 'base64')
    const pubKey = createPublicKey({ key: keyDer, format: 'der', type: 'spki' })
    return verify('sha256', data, pubKey, Buffer.from(signatureBase64, 'base64'))
  } catch {
    // 无法解析的对端密钥和签名均判作验签失败，不允许推动状态机。
    return false
  }
}

/** ECDH 计算失败直接中断本次握手。 */
export function computeSharedSecret(privateKeyPem: string, peerPublicKeySpkiBase64: string): Buffer {
  const privKey = createPrivateKey(privateKeyPem)
  const pubKey = createPublicKey({ key: Buffer.from(peerPublicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' })
  return diffieHellman({ privateKey: privKey, publicKey: pubKey })
}

/**
 * 遵循 RFC 5869 标准 HKDF-SHA256，双端采用统一固定常量 info (B29)
 */
export function deriveSessionKey(
  sharedSecret: Buffer,
  salt: Buffer,
  info: Buffer = Buffer.from(PAIRING_HKDF_INFO, 'utf8')
): Buffer {
  return Buffer.from(hkdfSync('sha256', sharedSecret, salt, info, SESSION_KEY_BYTES))
}

/** IPv6 zone 按 RFC 6874 转义，业务地址始终使用 LAN TLS 端口。 */
export function formatSyncUrl(host: string, port: number, path = ''): string {
  let cleanHost = host.trim()
  if (cleanHost.includes(':') && !cleanHost.startsWith('[')) {
    cleanHost = `[${cleanHost.replaceAll('%', '%25')}]`
  }
  const cleanPath = path.startsWith('/') || path === '' ? path : `/${path}`
  return `https://${cleanHost}:${port}${cleanPath}`
}

// 签名只读取协议规定字段；旧请求未声明协商模式时按 MATCH_OR_JOIN 编码。
export function pairingStartInitiatorPayload(request: Omit<PairingStartRequest, 'signature'>): Buffer {
  const { syncSpaceId, initiatorDeviceId, initiatorEphemeralPublicKey, nonce, timestamp, initiatorPort, mode } = request
  return Buffer.from(`${syncSpaceId}:${initiatorDeviceId}:${initiatorEphemeralPublicKey}:${nonce}:${timestamp}:${initiatorPort}:${mode ?? 'MATCH_OR_JOIN'}`)
}

// 双端都按 responder 的实际监听端口签名。
export function pairingStartResponderPayload(response: Omit<PairingStartResponse, 'signature'>): Buffer {
  const { sessionId, syncSpaceId, responderDeviceId, responderEphemeralPublicKey, nonce, sasCode, responderPort } = response
  return Buffer.from(`${sessionId}:${syncSpaceId}:${responderDeviceId}:${responderEphemeralPublicKey}:${nonce}:${sasCode}:${responderPort}`)
}

// 必须使用请求原值验签，不能提前代入本地 SAS。
export function pairingConfirmPayload(request: Omit<PairingConfirmRequest, 'signature'>): Buffer {
  const { sessionId, syncSpaceId, deviceId, sasCode, confirmed, timestamp } = request
  return Buffer.from(`${sessionId}:${syncSpaceId}:${deviceId}:${sasCode}:${confirmed}:${timestamp}`)
}

// 等待与完成回执的签名覆盖会话、状态与本次签发时间。
export function pairingConfirmResponsePayload(
  sessionId: string,
  status: string,
  timestamp: number
): Buffer {
  return Buffer.from(`${sessionId}:${status}:${timestamp}`, 'utf8')
}

// 取消原因同样受设备签名保护。
export function pairingCancelPayload(request: Omit<PairingCancelRequest, 'signature'>): Buffer {
  const { sessionId, deviceId, reason, timestamp } = request
  return Buffer.from(`${sessionId}:${deviceId}:${reason}:${timestamp}`)
}

/** Pairing is interactive: discovery only supplies a candidate endpoint. */
export function syncHandshakeTranscriptHash(transcript: SyncHandshakeTranscript): string {
  const canonical = JSON.stringify({
    initiator: transcript.initiator,
    responder: transcript.responder,
    staticIdentityKeys: [...transcript.staticIdentityKeys].sort()
  })
  return createHash('sha256').update(`ORIGREAD_SYNC_HANDSHAKE_V1\n${canonical}`, 'utf8').digest('hex')
}

/** 转录摘要前十二位按四位一组显示，供双方人工核对。 */
export function syncSasCode(transcript: SyncHandshakeTranscript): string {
  const digest = syncHandshakeTranscriptHash(transcript)
  return `${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}`.toUpperCase()
}

/** 双端均显示静态公钥摘要的前八组。 */
export function syncDeviceFingerprint(staticIdentityKeySpkiBase64: string): string {
  const digest = createHash('sha256').update(Buffer.from(staticIdentityKeySpkiBase64, 'base64')).digest('hex')
  return digest.match(/.{4}/g)!.slice(0, 8).join(':').toUpperCase()
}
