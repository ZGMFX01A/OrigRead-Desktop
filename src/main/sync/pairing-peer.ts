import { SyncLanPeerTlsClient } from './sync-lan-tls'
import { SyncHttpEndpointSession } from './sync-http-session'
import { formatSyncUrl, type PairingConfirmResponse, type PairingStartRequest, type PairingStartResponse,
  type PairingConfirmRequest, type PairingCancelRequest } from './sync-pairing'
import type { ActivePairingSession, PairingEndpoint, PairingOrigin } from './pairing-sessions'
import type { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import type { SyncAuthLedgerPage } from '../../shared/sync-protocol'

/** 沿用 LAN 身份挑战超时。 */
const CHALLENGE_MS = 5_000
/** 握手和授权读取共用原请求时限。 */
const REQUEST_MS = 15_000

interface Destination {
  endpoint: PairingEndpoint
  signal: AbortSignal
  peer?: ActivePairingSession
}

/** 首次连接验证挑战身份，之后的确认、取消和 AUTH 都固定设备密钥与网卡。 */
export class PairingPeer {
  constructor(private readonly keys: DesktopSyncDeviceSigningKeyStore) {}

  /** 发现提供 bootstrap 端口，握手使用相邻的 TLS 端口。 */
  async start(target: PairingEndpoint, request: PairingStartRequest, origin: PairingOrigin): Promise<PairingStartResponse> {
    const endpoint = { ...target, port: target.port + 1 }
    const { body, identity } = await this.post({ endpoint, signal: origin.signal }, 'start', request)
    const response = JSON.parse(body) as PairingStartResponse
    if (response.responderDeviceId !== identity.deviceId ||
        response.responderStaticPublicKey !== identity.publicKeySpkiBase64) {
      throw new Error('TLS bootstrap identity does not match the signed pairing responder identity')
    }
    return response
  }

  /** 初次确认和后台查询使用同一条已签名 POST 路径。 */
  async confirm(peer: ActivePairingSession, request: PairingConfirmRequest): Promise<PairingConfirmResponse> {
    const result = await this.post({ endpoint: peer.remoteEndpoint, signal: peer.origin.signal, peer }, 'confirm', request)
    return JSON.parse(result.body) as PairingConfirmResponse
  }

  /** 本地先结束，再等待对端确认收到取消通知。 */
  async cancel(peer: ActivePairingSession, request: PairingCancelRequest): Promise<void> {
    await this.post({ endpoint: peer.remoteEndpoint, signal: peer.origin.signal, peer }, 'cancel', request)
  }

  /** 授权拉取不占用 SQLite 事务，网络和会话连接在返回前释放。 */
  async authorization(session: ActivePairingSession): Promise<SyncAuthLedgerPage> {
    const { host, port, localBindAddress } = session.remoteEndpoint
    const { deviceId, signal } = session.origin
    const endpoint = new SyncHttpEndpointSession({
      baseUrl: formatSyncUrl(host, port),
      syncSpaceId: session.syncSpaceId,
      deviceId,
      signer: material => this.keys.signBase64(deviceId, material),
      peerPublicKeySpkiBase64: session.remoteStaticPublicKey,
      localBindAddress,
      timeoutMs: REQUEST_MS,
      signal
    })
    try {
      return await endpoint.getAuthLedger()
    } finally {
      await endpoint.close()
    }
  }

  /** 业务请求固定挑战返回的 TLS 证书，错误保留 HTTP 状态与对端正文。 */
  private async post(destination: Destination, action: string, payload: object) {
    const { endpoint, peer, signal } = destination
    signal.throwIfAborted()
    const baseUrl = formatSyncUrl(endpoint.host, endpoint.port)
    const client = await SyncLanPeerTlsClient.connect(baseUrl, {
      expectedPublicKeySpkiBase64: peer?.remoteStaticPublicKey, expectedDeviceId: peer?.remoteDeviceId,
      timeoutMs: CHALLENGE_MS, localAddress: endpoint.localBindAddress, signal
    })
    try {
      signal.throwIfAborted()
      const response = await client.fetch(`${baseUrl}/v1/pairing/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)])
      })
      const body = await response.text()
      if (!response.ok) throw new Error(`Pairing ${action} failed: HTTP ${response.status} ${body}`)
      return { identity: client.identity, body }
    } finally {
      client.close()
    }
  }
}
