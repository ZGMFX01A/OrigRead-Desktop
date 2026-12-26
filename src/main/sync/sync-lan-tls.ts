import { createPublicKey, randomBytes, verify as verifySignature, X509Certificate, type KeyObject } from 'node:crypto'
import { request as httpRequest, type IncomingMessage, type ClientRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { SyncEndpointUrl } from './sync-endpoint-url'
import { LAN_CLOCK_SKEW_MS } from './lan-http'
import { parseSyncJson } from './sync-strict-json'

/** 身份挑战仅使用协议约定的 URL 安全字符。 */
const CHALLENGE_NONCE = /^[A-Za-z0-9._~-]{16,128}$/
/** 每次挑战使用独立随机数，防止重放身份应答。 */
const NONCE_BYTES = 24
/** 按身份响应实际字节数计量，不依赖 Content-Length 或字符数。 */
const MAX_BOOTSTRAP_RESPONSE_BYTES = 64 * 1024
/** 身份应答中单个 DER 证书的既有上限。 */
const MAX_CERTIFICATE_BYTES = 16 * 1024
/** 未单独指定时使用原有身份挑战超时。 */
const CHALLENGE_TIMEOUT_MS = 5_000
/** 仅保留原有 HTTP 错误摘要长度。 */
const ERROR_PREVIEW_LENGTH = 300
/** 同一已认证设备的 TLS 连接池容量。 */
const MAX_TLS_SOCKETS = 8
/** 未显式指定 HTTPS 端口时按协议默认值定位相邻引导端口。 */
const HTTPS_PORT = 443
/** 引导端口后一位保留给 TLS。 */
const MAX_BOOTSTRAP_PORT = 65_534

export interface SyncLanPeerTlsIdentity {
  deviceId: string
  publicKeySpkiBase64: string
  certificateDerBase64: string
  nonce: string
  timestamp: number
  signature: string
}

interface ConnectOptions {
  readonly expectedPublicKeySpkiBase64?: string
  readonly expectedDeviceId?: string
  readonly timeoutMs?: number
  readonly localAddress?: string
  readonly signal?: AbortSignal
}

interface VerifiedPeer { identity: SyncLanPeerTlsIdentity; certificate: X509Certificate }

/** 公共挑战只能用来获得待验证证书，所有配对和业务流量都经过固定公钥的 TLS。 */
export class SyncLanPeerTlsClient {
  private readonly agent: HttpsAgent
  readonly identity: SyncLanPeerTlsIdentity

  /** Android 的自签叶证书作为显式信任锚，连接时仍逐次核对设备 SPKI。 */
  private constructor(readonly baseUrl: string, peer: VerifiedPeer, private readonly localAddress?: string) {
    this.identity = peer.identity
    this.agent = new HttpsAgent({
      keepAlive: true,
      maxSockets: MAX_TLS_SOCKETS,
      ca: peer.certificate.toString(),
      rejectUnauthorized: true,
      // AndroidKeyStore emits a self-signed leaf certificate (CA=false). Node/OpenSSL will not
      // accept that leaf as an explicit trust anchor by default even though it is the exact
      // certificate authenticated by the signed bootstrap challenge. Partial-chain trust lets
      // the explicitly supplied certificate terminate verification here; checkServerIdentity
      // below still enforces the exact durable-device SPKI pin on every TLS connection.
      allowPartialTrustChain: true,
      minVersion: 'TLSv1.2',
      checkServerIdentity: (_hostname, peerCertificate) => {
        try {
          const peerKey = spkiBase64(new X509Certificate(peerCertificate.raw).publicKey)
          if (!constantTimeBase64Equal(peerKey, peer.identity.publicKeySpkiBase64)) {
            return new Error('TLS peer certificate does not match the paired device identity')
          }
          return undefined
        } catch (error) {
          // TLS 校验回调通过返回错误拒绝连接。
          return error instanceof Error ? error : new Error('TLS peer certificate is invalid')
        }
      }
    })
  }

  /** 引导请求使用相邻明文端口，只传随机挑战，不发送认证凭据和业务信息。 */
  static async connect(secureBaseUrl: string, options: ConnectOptions = {}): Promise<SyncLanPeerTlsClient> {
    const secureBase = new SyncEndpointUrl(secureBaseUrl)
    if (secureBase.protocol !== 'https:') throw new Error('LAN peer endpoint must use HTTPS')
    const bootstrapPort = Number(secureBase.port || HTTPS_PORT) - 1
    if (!Number.isSafeInteger(bootstrapPort) || bootstrapPort < 1 || bootstrapPort > MAX_BOOTSTRAP_PORT) {
      throw new Error('LAN TLS endpoint must use its adjacent bootstrap port')
    }
    secureBase.pathname = '/'
    secureBase.search = ''
    secureBase.hash = ''
    const base = secureBase.toString().replace(/\/$/, '')
    const bootstrapUrl = new SyncEndpointUrl('/v1/auth/challenge', base)
    bootstrapUrl.protocol = 'http:'
    bootstrapUrl.port = String(bootstrapPort)
    const nonce = randomBytes(NONCE_BYTES).toString('base64url')
    const response = await requestBootstrapIdentity(bootstrapUrl, JSON.stringify({ nonce }), options)
    const identity = parseChallenge(response)
    verifyChallenge(identity, nonce, options)
    const certificate = verifyCertificate(identity)
    return new SyncLanPeerTlsClient(base, { identity, certificate }, options.localAddress)
  }

  /** 保留网卡 scope 和已固定的对端，禁止跨站重定向。 */
  fetch(pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
    const url = new SyncEndpointUrl(pathOrUrl, this.baseUrl)
    const base = new SyncEndpointUrl(this.baseUrl)
    if (url.protocol !== 'https:' || url.origin !== base.origin || url.zone !== base.zone) {
      throw new Error('LAN TLS transport cannot be redirected to a different endpoint')
    }
    return requestPinnedHttps(url, init, { agent: this.agent, localAddress: this.localAddress })
  }

  /** 会话结束时关闭该设备独占的连接池。 */
  close(): void {
    this.agent.destroy()
  }
}

/** 请求明文 JSON；原生 HTTP 不自动解压，未协商的压缩内容不能作为身份应答。 */
function requestBootstrapIdentity(url: SyncEndpointUrl, body: string, options: ConnectOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: url.socketHostname, port: url.port || 80, path: url.pathname + url.search, method: 'POST',
      localAddress: options.localAddress, signal: options.signal,
      headers: {
        'content-type': 'application/json', accept: 'application/json', 'accept-encoding': 'identity',
        'content-length': Buffer.byteLength(body, 'utf8')
      }
    }, response => {
      readChallengeResponse(response).then(resolve, reject)
    })
    request.setTimeout(options.timeoutMs ?? CHALLENGE_TIMEOUT_MS, () =>
      request.destroy(new Error('LAN identity challenge timed out')))
    request.once('error', reject)
    request.end(body)
  })
}

/** 引导协议只接受未压缩的 JSON，拒绝异常编码和已知超长的声明。 */
function checkChallengeHeaders(response: IncomingMessage): void {
  const encoding = response.headers['content-encoding']
  if (encoding && encoding.toLowerCase() !== 'identity') {
    throw new Error('LAN identity challenge returned an unsupported content encoding')
  }
  const declared = Number(response.headers['content-length'] ?? 0)
  if (declared > MAX_BOOTSTRAP_RESPONSE_BYTES) throw new Error('LAN identity challenge response exceeds the size limit')
}

/** 无长度及分块响应逐块计数，超限立即关流，不等 EOF。 */
async function readChallengeResponse(response: IncomingMessage): Promise<string> {
  try {
    checkChallengeHeaders(response)
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of response) {
      total += chunk.length
      if (total > MAX_BOOTSTRAP_RESPONSE_BYTES) throw new Error('LAN identity challenge response exceeds the size limit')
      chunks.push(chunk)
    }
    const body = Buffer.concat(chunks, total).toString('utf8')
    const status = response.statusCode ?? 502
    if (status < 200 || status >= 300) {
      throw new Error(`LAN identity challenge failed: HTTP ${status} ${body.slice(0, ERROR_PREVIEW_LENGTH)}`)
    }
    return body
  } finally {
    if (!response.complete) response.destroy()
  }
}

/** 把未认证 JSON 转换为明确的签名字段，禁止重复属性产生歧义。 */
function parseChallenge(body: string): SyncLanPeerTlsIdentity {
  let value: Record<string, unknown>
  try {
    value = parseSyncJson(body)
  } catch (cause) {
    // 格式错误属于挑战失败，不能尝试以未固定的证书连接。
    throw new Error('LAN identity challenge returned invalid JSON', { cause })
  }
  if (typeof value?.deviceId !== 'string' || !value.deviceId.trim() ||
      typeof value.publicKeySpkiBase64 !== 'string' || typeof value.tlsCertificateDerBase64 !== 'string' ||
      typeof value.nonce !== 'string' || typeof value.timestamp !== 'number' ||
      !Number.isSafeInteger(value.timestamp) || typeof value.signature !== 'string') {
    throw new Error('LAN identity challenge is missing signed device or TLS certificate fields')
  }
  return {
    deviceId: value.deviceId, publicKeySpkiBase64: value.publicKeySpkiBase64,
    certificateDerBase64: value.tlsCertificateDerBase64, nonce: value.nonce,
    timestamp: value.timestamp, signature: value.signature
  }
}

/** 首次配对验证挑战签名；已配对设备还须与本机既有身份一致。 */
function verifyChallenge(identity: SyncLanPeerTlsIdentity, nonce: string, options: ConnectOptions): void {
  const { expectedDeviceId, expectedPublicKeySpkiBase64 } = options
  if (identity.nonce !== nonce || !CHALLENGE_NONCE.test(identity.nonce)) {
    throw new Error('LAN identity challenge nonce does not match this request')
  }
  if (Math.abs(Date.now() - identity.timestamp) > LAN_CLOCK_SKEW_MS) {
    throw new Error('LAN identity challenge timestamp is outside the allowed window')
  }
  if (expectedDeviceId && identity.deviceId !== expectedDeviceId) {
    throw new Error('LAN endpoint answered with a different device identity')
  }
  if (expectedPublicKeySpkiBase64 && !constantTimeBase64Equal(identity.publicKeySpkiBase64, expectedPublicKeySpkiBase64)) {
    throw new Error('LAN endpoint public key changed; pair this device again before syncing')
  }
  const bytes = decodeCanonicalBase64(identity.publicKeySpkiBase64, 'LAN identity public key')
  const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' })
  const signature = decodeCanonicalBase64(identity.signature, 'LAN challenge signature')
  const material = Buffer.from(`CHALLENGE_RESPONSE:${identity.deviceId}:${nonce}:${identity.timestamp}`, 'utf8')
  if (!verifySignature('sha256', material, key, signature)) throw new Error('LAN identity challenge signature is invalid')
}

/** 挑战只签署设备身份；独立核对证书自签名、设备公钥和有效期。 */
function verifyCertificate(identity: SyncLanPeerTlsIdentity): X509Certificate {
  const der = decodeCanonicalBase64(identity.certificateDerBase64, 'LAN TLS certificate')
  if (der.byteLength > MAX_CERTIFICATE_BYTES) throw new Error('LAN TLS certificate exceeds the size limit')
  const certificate = new X509Certificate(der)
  if (certificate.subject !== certificate.issuer || !certificate.verify(certificate.publicKey)) {
    throw new Error('LAN TLS certificate is not self-signed by its device key')
  }
  if (!constantTimeBase64Equal(spkiBase64(certificate.publicKey), identity.publicKeySpkiBase64)) {
    throw new Error('LAN TLS certificate key does not match the signed device identity')
  }
  const now = Date.now()
  if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) {
    throw new Error('LAN TLS certificate is outside its validity period')
  }
  return certificate
}

/** HTTPS 保留流式响应，直到正文关闭才解除中断信号。 */
function requestPinnedHttps(url: SyncEndpointUrl, init: RequestInit,
  transport: { agent: HttpsAgent; localAddress?: string }): Promise<Response> {
  if (init.redirect && init.redirect !== 'error') throw new Error('LAN TLS transport does not follow redirects')
  if (init.body instanceof ReadableStream) throw new Error('LAN TLS request body must be a byte buffer or string')
  return new Promise((resolve, reject) => {
    const signal = init.signal
    signal?.throwIfAborted()
    let responseBody: IncomingMessage | undefined
    const request = httpsRequest({
      hostname: url.socketHostname, port: url.port || HTTPS_PORT, path: url.pathname + url.search,
      method: (init.method ?? 'GET').toUpperCase(), headers: Object.fromEntries(new Headers(init.headers).entries()),
      ...transport
    }, incoming => {
      responseBody = incoming
      incoming.once('close', () => signal?.removeEventListener('abort', onAbort))
      resolve(streamResponse(incoming))
    })
    // 仅取消此请求及其未消费正文，不影响同一连接池中的其他传输。
    const onAbort = (): void => {
      const error = new Error('LAN HTTPS request was aborted')
      responseBody?.destroy(error)
      request.destroy(error)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    request.once('error', reject)
    request.once('close', () => {
      if (!responseBody) signal?.removeEventListener('abort', onAbort)
    })
    writeRequest(request, init.body)
  })
}

/** 仅接受调用方已签名的原始字节或字符串。 */
function writeRequest(request: ClientRequest, body: RequestInit['body']): void {
  if (body == null) request.end()
  else if (typeof body === 'string' || body instanceof Uint8Array) request.end(body)
  else if (body instanceof ArrayBuffer) request.end(Buffer.from(body))
  else request.destroy(new Error(`Unsupported LAN HTTPS request body type: ${Object.prototype.toString.call(body)}`))
}

/** 保留重复响应头和空正文状态，Range 不做全量缓冲。 */
function streamResponse(incoming: IncomingMessage): Response {
  const headers = new Headers()
  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    const name = incoming.rawHeaders[index]
    const value = incoming.rawHeaders[index + 1]
    if (name && value !== undefined) headers.append(name, value)
  }
  const status = incoming.statusCode ?? 502
  const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>
  if (body === null) incoming.resume()
  return new Response(body, { status, statusText: incoming.statusMessage, headers })
}

/** 只接受可无损往返的标准 Base64。 */
function decodeCanonicalBase64(value: string, label: string): Buffer {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.byteLength === 0 || bytes.toString('base64') !== value) throw new Error(`${label} is not canonical base64`)
  return bytes
}

/** 以配对存储格式导出证书公钥。 */
function spkiBase64(key: KeyObject): string {
  return key.export({ format: 'der', type: 'spki' }).toString('base64')
}

/** 不规范的设备公钥按身份不一致处理。 */
function constantTimeBase64Equal(left: string, right: string): boolean {
  try {
    const a = decodeCanonicalBase64(left, 'public key')
    const b = decodeCanonicalBase64(right, 'public key')
    return a.length === b.length && a.length > 0 && a.equals(b)
  } catch {
    // 解码失败说明公钥不能匹配，拒绝本次连接。
    return false
  }
}
