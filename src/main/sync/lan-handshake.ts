import type { IncomingMessage } from 'node:http'
import type { TLSSocket } from 'node:tls'
import type { DesktopPairingCoordinator } from './sync-pairing-coordinator'
import { SYNC_PROTOCOL_ID } from '../../shared/sync-protocol'
import { LanFailure, MAX_PAIRING_BODY_BYTES, parseBody, readBody, type LanIdentity, type LanReply, type LanRequest } from './lan-http'

/** 公开挑战只允许 POST 且不得携带查询参数。 */
const CHALLENGE_PATH = '/v1/auth/challenge'

/** 明文端口只能取带签名的 TLS 身份；包括健康探测在内的其余请求必须走 TLS。 */
export function openLanRequest(request: IncomingMessage): LanRequest {
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
  const challenge = request.method === 'POST' && url.pathname === CHALLENGE_PATH && !url.search
  if ((request.socket as TLSSocket).encrypted !== true && !challenge) {
    throw new LanFailure(426, 'UPGRADE_REQUIRED', 'LAN pairing and synchronization require the authenticated HTTPS endpoint')
  }
  const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  return { request, url, segments }
}

/** 只处理公开探测及配对。业务请求由调用方交给 Space 签名入口。 */
export function handshake(input: LanRequest, identity: LanIdentity & { certificate: string | null },
  pairing: DesktopPairingCoordinator): Promise<LanReply> | LanReply | undefined {
  const { request, url, segments } = input
  if (request.method === 'GET' && url.pathname === '/healthz') {
    return { status: 200, body: { ok: true, protocol: SYNC_PROTOCOL_ID } }
  }
  if (url.pathname === CHALLENGE_PATH) return answerChallenge(input, identity)
  if (segments[0] === 'v1' && segments[1] === 'pairing') return pair(input, pairing)
}

/** 把随机挑战与当前设备签名密钥绑定，供对端核对证书公钥。 */
async function answerChallenge({ request, url }: LanRequest, identity: LanIdentity & { certificate: string | null }): Promise<LanReply> {
  if (request.method !== 'POST' || url.search) {
    throw new LanFailure(405, 'METHOD_NOT_ALLOWED', 'Use POST with a JSON challenge body')
  }
  const { nonce } = parseBody<{ nonce?: unknown }>(await readBody(request))
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9._~-]{16,128}$/.test(nonce)) {
    throw new LanFailure(400, 'BAD_REQUEST', 'Invalid challenge nonce')
  }
  const device = identity.runtime.findDeviceIdentity()
  if (!device) throw new LanFailure(500, 'INTERNAL_ERROR', 'Device identity not found')
  if (!identity.certificate) throw new LanFailure(503, 'TLS_IDENTITY_UNAVAILABLE', 'LAN TLS identity is not ready')
  const { deviceId } = device
  const timestamp = Date.now()
  const signature = identity.keys.signBase64(deviceId, `CHALLENGE_RESPONSE:${deviceId}:${nonce}:${timestamp}`)
  return { status: 200, body: {
    deviceId, timestamp, nonce, signature,
    publicKeySpkiBase64: identity.keys.publicKeySpkiBase64(deviceId),
    tlsCertificateDerBase64: identity.certificate
  } }
}

/** 配对使用自己的握手签名和 SAS；状态查询只公开受控 DTO。 */
async function pair({ request, url, segments }: LanRequest, pairing: DesktopPairingCoordinator): Promise<LanReply> {
  const action = segments[2]
  if (request.method === 'GET' && action === 'status') {
    const session = pairing.getSessionPublicDto(url.searchParams.get('sessionId') ?? '')
    if (!session) throw new LanFailure(404, 'NOT_FOUND', 'Pairing session not found')
    return { status: 200, body: session }
  }
  if (request.method !== 'POST' || !['start', 'confirm', 'cancel'].includes(action ?? '')) {
    throw new LanFailure(404, 'NOT_FOUND', 'Unknown pairing endpoint')
  }
  const body = await readBody(request, MAX_PAIRING_BODY_BYTES)
  if (action === 'start') {
    const { host, port } = pairingOrigin(request)
    return { status: 200, body: pairing.handleStartRequest(parseBody(body), host, port) }
  }
  if (action === 'confirm') return { status: 200, body: await pairing.handleConfirmRequest(parseBody(body)) }
  pairing.handleCancelRequest(parseBody(body))
  return { status: 204, body: null }
}

/** 配对回连地址只取自真实套接字，规范化 IPv4 映射地址。 */
function pairingOrigin(request: IncomingMessage) {
  const host = request.socket.remoteAddress?.replace(/^::ffff:/, '') || '127.0.0.1'
  return { host, port: request.socket.remotePort || 0 }
}
