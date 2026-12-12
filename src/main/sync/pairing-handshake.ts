import { randomUUID } from 'node:crypto'
import {
  computeSharedSecret, deriveSessionKey, generateEphemeralKeyPair, pairingStartInitiatorPayload,
  pairingStartResponderPayload, SYNC_PROTOCOL_VERSION, syncDeviceFingerprint, syncSasCode,
  verifyWithSpkiKey, type PairingStartRequest, type PairingStartResponse
} from './sync-pairing'
import type { ActivePairingSession, PairingOrigin, PairingEndpoint } from './pairing-sessions'
import type { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { requireFreshTimestamp } from './pairing-signatures'

/** R11 双方交互确认窗口。 */
const SESSION_EXPIRY_MS = 180_000
/** TLS 监听端口的最大合法值；引导端口还需预留相邻端口。 */
const MAX_PORT = 65_535
/** 保持既有设备显示名前缀长度。 */
const NAME_PREFIX = 6

type UnsignedResponse = Omit<PairingStartResponse, 'signature'>
type Greeting = Pick<PairingStartResponse, 'syncSpaceId' | 'responderDeviceId' |
  'responderStaticPublicKey' | 'responderEphemeralPublicKey' | 'nonce' | 'protocolVersion'>

interface LocalHello {
  origin: PairingOrigin
  ephemeral: ReturnType<typeof generateEphemeralKeyPair>
  port: number
  publicKey: string
  name: string
}

/** 两种角色以同一字段顺序重建跨端转录，发起空间不能被目标空间替换。 */
function transcriptSas(request: PairingStartRequest, response: Greeting): string {
  return syncSasCode({
    initiator: {
      protocolVersion: request.protocolVersion,
      syncSpaceId: request.syncSpaceId,
      deviceId: request.initiatorDeviceId,
      ephemeralPublicKey: request.initiatorEphemeralPublicKey,
      nonce: request.nonce
    },
    responder: {
      protocolVersion: response.protocolVersion,
      syncSpaceId: response.syncSpaceId,
      deviceId: response.responderDeviceId,
      ephemeralPublicKey: response.responderEphemeralPublicKey,
      nonce: response.nonce
    },
    staticIdentityKeys: [request.initiatorStaticPublicKey, response.responderStaticPublicKey]
  })
}

/** 私钥只在当前握手内使用；密钥协商失败时不允许发布会话。 */
function sessionKey(local: LocalHello, remote: string, sas: string): string {
  const secret = computeSharedSecret(local.ephemeral.privateKeyPem, remote)
  return deriveSessionKey(secret, Buffer.from(sas, 'utf8')).toString('base64')
}

/** 请求、响应必须声明业务监听端口，不能回退到 TCP 源端口。 */
function validPort(port: number): boolean {
  return Number.isSafeInteger(port) && port > 0 && port <= MAX_PORT
}

/** 握手只产出待核对会话；账户复核与授权提交由各自的所有者完成。 */
export class PairingHandshake {
  constructor(private readonly keys: DesktopSyncDeviceSigningKeyStore, private readonly listenerPort: () => number) {}

  /** 为一次握手分配临时密钥，并固定签名身份和监听端口。 */
  private hello(origin: PairingOrigin): LocalHello {
    const port = this.listenerPort()
    if (!validPort(port)) throw new Error('Local LAN listener port is not ready for pairing')
    return {
      origin, port, ephemeral: generateEphemeralKeyPair(),
      publicKey: this.keys.publicKeySpkiBase64(origin.deviceId),
      name: `OrigRead-Desktop-${origin.deviceId.slice(0, NAME_PREFIX)}`
    }
  }

  /** 签出请求并保留原始参数，直到收到响应并完成本地转录比对。 */
  begin(origin: PairingOrigin, target: PairingEndpoint, mode: PairingStartRequest['mode']) {
    if (!validPort(target.port) || target.port === MAX_PORT) throw new Error('LAN bootstrap port must be between 1 and 65534')
    const local = this.hello(origin)
    const fields = {
      protocolVersion: SYNC_PROTOCOL_VERSION,
      syncSpaceId: origin.binding.syncSpaceId,
      initiatorDeviceId: origin.deviceId,
      initiatorDisplayName: local.name,
      initiatorPlatform: 'DESKTOP',
      initiatorEphemeralPublicKey: local.ephemeral.publicKeySpkiBase64,
      initiatorStaticPublicKey: local.publicKey,
      initiatorPort: local.port,
      mode,
      nonce: randomUUID().replaceAll('-', ''),
      timestamp: Date.now()
    }
    const signature = this.keys.signBase64(origin.deviceId, pairingStartInitiatorPayload(fields).toString('utf8'))
    const request = { ...fields, signature }
    return { request, local, target }
  }

  /** 应答端验证对端签名和模式后才生成本机 SAS。 */
  accept(origin: PairingOrigin, request: PairingStartRequest, host: string) {
    this.verifyStart(origin, request)
    const local = this.hello(origin)
    const response = this.respond(local, request)
    const session: ActivePairingSession = {
      origin, sessionId: response.sessionId, syncSpaceId: response.syncSpaceId,
      role: 'RESPONDER', remoteDeviceId: request.initiatorDeviceId,
      remoteDisplayName: request.initiatorDisplayName,
      remotePlatform: request.initiatorPlatform,
      remoteStaticPublicKey: request.initiatorStaticPublicKey,
      remoteFingerprint: response.initiatorFingerprint,
      localFingerprint: response.responderFingerprint,
      sasCode: response.sasCode, status: 'WAITING_CONFIRMATION',
      localConfirmed: false, remoteConfirmed: false, expiresAt: response.expiresAt,
      remoteEndpoint: { host, port: request.initiatorPort },
      sessionKeyBase64: sessionKey(local, request.initiatorEphemeralPublicKey, response.sasCode)
    }
    return { session, response }
  }

  /** 允许旧版省略 mode；显式要求匹配时不能切换发起空间。 */
  private verifyStart(origin: PairingOrigin, request: PairingStartRequest): void {
    if (request.protocolVersion !== SYNC_PROTOCOL_VERSION) throw new Error('Pairing protocol version mismatch')
    requireFreshTimestamp(request.timestamp)
    if (!validPort(request.initiatorPort)) throw new Error('Pairing request rejected: invalid or missing initiatorPort')
    const mode = request.mode ?? 'MATCH_OR_JOIN'
    if (request.syncSpaceId !== origin.binding.syncSpaceId && mode !== 'JOIN_TARGET' && mode !== 'MATCH_OR_JOIN') {
      throw new Error(`Sync Space mismatch: expected ${origin.binding.syncSpaceId}, got ${request.syncSpaceId}`)
    }
    if (!verifyWithSpkiKey(request.initiatorStaticPublicKey, pairingStartInitiatorPayload(request), request.signature)) {
      throw new Error('Initiator signature verification failed')
    }
  }

  /** 响应覆盖真实 TLS 端口和双方转录得到的 SAS。 */
  private respond(local: LocalHello, request: PairingStartRequest): PairingStartResponse {
    const { deviceId, binding } = local.origin
    const greeting = {
      protocolVersion: SYNC_PROTOCOL_VERSION, syncSpaceId: binding.syncSpaceId, responderDeviceId: deviceId,
      responderStaticPublicKey: local.publicKey, responderEphemeralPublicKey: local.ephemeral.publicKeySpkiBase64,
      nonce: randomUUID().replaceAll('-', '')
    }
    const timestamp = Date.now()
    const fields: UnsignedResponse = {
      ...greeting, sessionId: randomUUID(), responderDisplayName: local.name, responderPlatform: 'DESKTOP',
      responderPort: local.port, timestamp, sasCode: transcriptSas(request, greeting),
      initiatorFingerprint: syncDeviceFingerprint(request.initiatorStaticPublicKey),
      responderFingerprint: syncDeviceFingerprint(local.publicKey), expiresAt: timestamp + SESSION_EXPIRY_MS
    }
    const signature = this.keys.signBase64(deviceId, pairingStartResponderPayload(fields).toString('utf8'))
    return { ...fields, signature }
  }

  /** 发起端独立计算指纹与 SAS，不能信任对方提供的展示字段。 */
  finish(start: ReturnType<PairingHandshake['begin']>, response: PairingStartResponse): ActivePairingSession {
    const { local, request, target } = start
    if (!validPort(response.responderPort)) throw new Error('Responder returned invalid or missing responderPort')
    if (response.protocolVersion !== SYNC_PROTOCOL_VERSION || !response.syncSpaceId || !response.sessionId ||
        !Number.isSafeInteger(response.expiresAt)) throw new Error('Invalid pairing response')
    if (!verifyWithSpkiKey(response.responderStaticPublicKey, pairingStartResponderPayload(response), response.signature)) {
      throw new Error('Responder signature verification failed during pairing')
    }
    const sas = transcriptSas(request, response)
    if (sas !== response.sasCode) throw new Error('SAS code mismatch')
    return {
      origin: local.origin, sessionId: response.sessionId, syncSpaceId: response.syncSpaceId,
      role: 'INITIATOR', remoteDeviceId: response.responderDeviceId,
      remoteDisplayName: response.responderDisplayName, remotePlatform: response.responderPlatform,
      remoteStaticPublicKey: response.responderStaticPublicKey,
      remoteFingerprint: syncDeviceFingerprint(response.responderStaticPublicKey),
      localFingerprint: syncDeviceFingerprint(local.publicKey), sasCode: sas, status: 'WAITING_CONFIRMATION',
      localConfirmed: false, remoteConfirmed: false, expiresAt: response.expiresAt,
      remoteEndpoint: { ...target, port: response.responderPort },
      sessionKeyBase64: sessionKey(local, response.responderEphemeralPublicKey, sas)
    }
  }
}
