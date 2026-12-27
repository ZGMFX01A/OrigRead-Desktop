import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { X509Certificate } from 'node:crypto'
import selfsigned from 'selfsigned'
import type { DesktopPairingCoordinator } from './sync-pairing-coordinator'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { SyncLocalLanePolicy } from './sync-local-lane-policy'
import { LanPeerAuth } from './lan-peer-auth'
import { handshake, openLanRequest } from './lan-handshake'
import { failureReply, LanFailure, sendLanJson, type LanIdentity, type LanReply } from './lan-http'
import { LanBlobStaging } from './lan-blob-staging'
import { LanBlobChunks } from './lan-blob-chunks'
import { LanBlobRoutes } from './lan-blob-routes'
import { lanCapabilities, routeSpace, type SpaceServices } from './lan-space-routes'

/** 引导端口必须为相邻的 TLS 端口留出一个位置。 */
const MAX_BOOTSTRAP_PORT = 65_534
/** 系统自动分配时重新尝试占用一对相邻端口的既有次数。 */
const DYNAMIC_PORT_ATTEMPTS = 32
/** 证书生效时间回拨一分钟，容纳邻近设备的小幅时钟偏差。 */
const CERTIFICATE_BACKDATE_MS = 60_000
/** LAN 自签名证书的有效年限。 */
const CERTIFICATE_YEARS = 5
/** 同步请求只有 2xx 响应可以继续使用当前 TLS 连接。 */
const HTTP_SUCCESS = { min: 200, max: 299 } as const

export interface DesktopSyncLanListenerOptions {
  host: string
  port: number
  /** 接收端事务提交后通知宿主，保持被动同步的界面可见。 */
  onBusinessDataChanged?: (syncSpaceId: string) => void
}

interface ListenerServices extends LanIdentity, Omit<SpaceServices, 'policy' | 'blobs' | 'changed'> {
  readonly pairing: DesktopPairingCoordinator
  readonly localBlobStore?: DesktopSyncLocalBlobStore
}

interface TlsIdentity { key: string; cert: string; certificate: string }
interface ListenerPair {
  bootstrap: ReturnType<typeof createHttpServer>
  secure: ReturnType<typeof createHttpsServer>
  bootstrapPort: number
  tlsPort: number
}

/** 监听器只负责端口对、证书、请求准入与响应所有权。 */
export class DesktopSyncLanListener {
  private servers?: ListenerPair
  private readonly auth: LanPeerAuth
  private readonly spaces: SpaceServices

  /** 所有端口共享同一防重放窗口和文件传输登记表。 */
  constructor(private readonly services: ListenerServices, private readonly options: DesktopSyncLanListenerOptions) {
    const { runtime, state, localAccountId, localBlobStore: store } = services
    this.auth = new LanPeerAuth(runtime, state)
    const policy = new SyncLocalLanePolicy(runtime.databaseHandle())
    const access = { runtime, localAccountId, auth: this.auth, listening: () => !!this.servers?.secure.listening }
    const blobs = new LanBlobRoutes(access, store && this.blobStorage(store, policy))
    this.spaces = { ...services, policy, blobs, changed: options.onBusinessDataChanged }
  }

  /** 分块落盘和文件响应必须使用同一仓库、预约和策略。 */
  private blobStorage(store: DesktopSyncLocalBlobStore, policy: SyncLocalLanePolicy) {
    const { runtime, state } = this.services
    const staging = new LanBlobStaging(runtime.databaseHandle(), policy, store)
    return { store, staging, chunks: new LanBlobChunks(store, state, staging) }
  }

  get bootstrapPort(): number { return this.servers?.bootstrapPort ?? 0 }
  get tlsPort(): number { return this.servers?.tlsPort ?? 0 }
  get capabilities() { return lanCapabilities(this.spaces.snapshotInstaller?.snapshotJobs != null) }

  async listen(): Promise<{ host: string; port: number }> {
    return this.start()
  }

  /** 固定端口绑定失败直接上报；动态端口仅在相邻端口对未能建立时重试。 */
  async start(): Promise<{ host: string; port: number }> {
    const { host, port } = this.options
    if (this.servers?.bootstrap.listening) return { host, port: this.bootstrapPort }
    const identity = await this.prepareTlsIdentity()
    this.auth.warmUp(this.services.localAccountId())
    if (!Number.isSafeInteger(port) || port < 0 || port > MAX_BOOTSTRAP_PORT) {
      throw new Error('LAN bootstrap port must be between 0 and 65534')
    }
    let lastError: unknown
    const attempts = port === 0 ? DYNAMIC_PORT_ATTEMPTS : 1
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        this.servers = await this.bindPair(identity)
        return { host, port: this.bootstrapPort }
      } catch (error) {
        // bindPair 已释放本次占用；原始错误保留到最后一次失败后上报。
        lastError = error
      }
    }
    throw new Error(`Could not bind adjacent LAN bootstrap/TLS ports: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }

  /** 先终止被反压的文件流，再等待 HTTP 和 TLS 两端排空。 */
  async close(): Promise<void> {
    this.spaces.blobs.close()
    if (!this.servers) return
    await Promise.all([this.closeServer(this.servers.bootstrap), this.closeServer(this.servers.secure)])
    this.servers = undefined
  }

  /** 绑定的引导请求只返回这一对端口使用的证书。 */
  private async bindPair(identity: TlsIdentity): Promise<ListenerPair> {
    const { port, host } = this.options
    const handler = (request: IncomingMessage, response: ServerResponse): void => {
      this.handle(request, response, identity.certificate).catch(error => {
        // 响应签名或写入失败绝不能退化成未签名的成功。
        console.error('Unhandled LAN listener error:', error)
        if (response.headersSent) return response.destroy(error)
        response.writeHead(500, { 'content-type': 'application/json; charset=utf-8', connection: 'close' })
        response.end(JSON.stringify({ error: 'INTERNAL_ERROR', message: String(error) }))
      })
    }
    const bootstrap = createHttpServer(handler)
    const secure = createHttpsServer({
      key: identity.key, cert: identity.cert, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3'
    }, handler)
    try {
      const bootstrapPort = await this.listenServer(bootstrap, port, host)
      if (bootstrapPort > MAX_BOOTSTRAP_PORT) throw new Error('Allocated LAN bootstrap port cannot be paired with an adjacent TLS port')
      const tlsPort = await this.listenServer(secure, bootstrapPort + 1, host)
      return { bootstrap, secure, bootstrapPort, tlsPort }
    } catch (error) {
      // 任一端失败都不保留半开的引导监听。
      await Promise.all([this.closeServer(bootstrap), this.closeServer(secure)])
      throw error
    }
  }

  /** 所有 JSON 结果统一签名；文件流已接管响应时不再重复写头。 */
  private async handle(request: IncomingMessage, response: ServerResponse, certificate: string): Promise<void> {
    let reply: LanReply | void
    let reusable = false
    try {
      const input = openLanRequest(request)
      const { runtime, keys, pairing } = this.services
      const publicReply = handshake(input, { runtime, keys, certificate }, pairing)
      if (publicReply) {
        reply = await publicReply
      } else {
        const [version, route, space] = input.segments
        if (version !== 'v1' || route !== 'spaces' || !space) throw new LanFailure(404, 'NOT_FOUND', 'Unknown endpoint')
        const body = await this.auth.readCompatibleBody(input)
        const signed = this.auth.authenticate(input, space, body)
        reply = await routeSpace(this.spaces, signed, response)
        if (!reply) return
        reusable = this.canReuseConnection(reply)
      }
    } catch (error) {
      // 已开始的流不能再返回 JSON；尚未写头的错误按原协议映射。
      if (response.headersSent) throw error
      reply = failureReply(error)
    }
    // 公开握手、未读完正文或鉴权失败时仍关闭；成功时由 Node 尊重客户端的 Connection 协商。
    if (!reusable) response.setHeader('connection', 'close')
    sendLanJson(response, reply, this.services)
  }

  /** 只在读完正文并逐请求鉴权后判断；异步任务返回时监听可能已经关闭。 */
  private canReuseConnection({ status }: LanReply): boolean {
    return this.servers?.secure.listening === true && status >= HTTP_SUCCESS.min && status <= HTTP_SUCCESS.max
  }

  /** 使用持久设备密钥生成证书并逐项核对自签名和 SPKI，不生成临时替代身份。 */
  private async prepareTlsIdentity(): Promise<TlsIdentity> {
    const { runtime, keys } = this.services
    const localDevice = runtime.findDeviceIdentity()
    if (!localDevice) throw new Error('Sync Device Identity is not initialized; LAN TLS cannot start')
    const keyPair = keys.lanTlsKeyPairPem(localDevice.deviceId)
    const validFrom = new Date(Date.now() - CERTIFICATE_BACKDATE_MS)
    const validTo = new Date(Date.now())
    validTo.setFullYear(validTo.getFullYear() + CERTIFICATE_YEARS)
    const generated = await selfsigned.generate(
      [{ name: 'commonName', value: 'OrigRead LAN Sync Device' }],
      {
        keyType: 'ec',
        curve: 'P-256',
        algorithm: 'sha256',
        notBeforeDate: validFrom,
        notAfterDate: validTo,
        keyPair: { privateKey: keyPair.privateKeyPem, publicKey: keyPair.publicKeyPem },
        extensions: [
          { name: 'basicConstraints', cA: true, critical: true },
          { name: 'keyUsage', digitalSignature: true, keyCertSign: true, cRLSign: true, critical: true },
          { name: 'extKeyUsage', serverAuth: true },
          { name: 'subjectAltName', altNames: [{ type: 6, value: `urn:origread:device:${localDevice.deviceId}` }] }
        ]
      }
    )
    const certificate = new X509Certificate(generated.cert)
    if (certificate.subject !== certificate.issuer || !certificate.verify(certificate.publicKey)) {
      throw new Error('Failed to create a self-signed LAN TLS certificate')
    }
    const certKey = certificate.publicKey.export({ type: 'spki', format: 'der' })
    const deviceKey = Buffer.from(keys.publicKeySpkiBase64(localDevice.deviceId), 'base64')
    if (!certKey.equals(deviceKey)) throw new Error('LAN TLS certificate key does not match the persistent device identity')
    return { certificate: certificate.raw.toString('base64'), key: keyPair.privateKeyPem, cert: generated.cert }
  }

  /** 等待实际绑定的端口号，供发现与配对共同使用。 */
  private listenServer(server: ReturnType<typeof createHttpServer>, port: number, host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        const address = server.address()
        if (!address || typeof address === 'string') return reject(new Error('LAN listener failed to bind'))
        resolve(address.port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })
  }

  /** 绑定失败时未监听的另一端无需再次关闭。 */
  private closeServer(server: ListenerPair['bootstrap'] | ListenerPair['secure']): Promise<void> {
    if (!server.listening) return Promise.resolve()
    return new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
}
