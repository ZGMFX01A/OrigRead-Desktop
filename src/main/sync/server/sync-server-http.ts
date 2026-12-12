import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { URL } from 'node:url'
import { createPublicKey, verify as cryptoVerify } from 'node:crypto'
import type { SyncAuthProtocolObject, SyncOperationEnvelope, SyncSnapshotBundleWire, SyncRange, SyncCoverage, SyncCursor } from '../../../shared/sync-protocol'
import { SyncServerError, SyncServerStore, SYNC_SERVER_CAPABILITIES, type SyncServerStoreOptions } from './sync-server-store'
import { computeActiveGrant } from '../sync-runtime-repository'
import {
  HEADER_DEVICE_ID,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  MAX_CLOCK_SKEW_MS,
  canonicalSigningMaterial,
  matchesSetup,
  sha256Hex
} from '../sync-http-auth'

/** v1 请求正文预算，快照及初始化分别受限，附件按协商块大小传输。 */
const MAX_DEFAULT_BODY_BYTES = 16 * 1024 * 1024
const MAX_SNAPSHOT_BODY_BYTES = 64 * 1024 * 1024
const MAX_BLOB_CHUNK_BODY_BYTES = SYNC_SERVER_CAPABILITIES.maxBlobChunkBytes
const MAX_ADMIN_BODY_BYTES = 1024 * 1024

interface SignedRequest {
  request: IncomingMessage
  response: ServerResponse
  segments: string[]
  syncSpaceId: string
  bodyBuffer: Buffer
  url: URL
}

export interface SyncServerHttpOptions extends SyncServerStoreOptions {
  host?: string
  port?: number
  adminToken?: string
}

/**
 * 桌面端/云端 HTTP 同步服务。
 *
 * 遵循 R11-R13 规范：
 * 1. 暴露 OrigRead Sync v1 HTTP(S) 协议路由；
 * 2. 强制执行基于设备公钥的数字签名校验与 Nonce 防重放（防冒名与防重放闭环）；
 * 3. 设置令牌仅用于初始化签名根，恢复只能离线执行。
 */
export class SyncServerHttp {
  readonly store: SyncServerStore
  private readonly server: Server
  private readonly options: Required<Pick<SyncServerHttpOptions, 'host' | 'port'>> & SyncServerHttpOptions

  constructor(options: SyncServerHttpOptions) {
    this.options = { host: options.host ?? '127.0.0.1', port: options.port ?? 8787, ...options }
    this.store = new SyncServerStore(options)
    this.server = createServer((request, response) => { void this.handle(request, response) })
  }

  listen(): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => { this.server.off('listening', onListening); reject(error) }
      const onListening = (): void => {
        this.server.off('error', onError)
        const address = this.server.address()
        if (!address || typeof address === 'string') return reject(new Error('Sync server did not expose a TCP address'))
        resolve({ host: address.address, port: address.port })
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(this.options.port, this.options.host)
    })
  }

  close(): Promise<void> {
    // 在途请求先完成，最后再释放 SQLite 连接。
    return new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()))
      .finally(() => this.store.close())
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const rawTarget = request.url ?? '/'
      const url = new URL(rawTarget, `http://${request.headers.host ?? 'localhost'}`)

      // 健康检查免鉴权
      if (request.method === 'GET' && url.pathname === '/healthz') {
        return this.sendJson(response, 200, { ok: true, protocol: 'origread-sync-v1' })
      }

      const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
      if (segments[0] !== 'v1' || segments[1] !== 'spaces' || !segments[2]) {
        throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
      }
      const syncSpaceId = segments[2]

      // 成员管理操作需管理员权限
      if (segments[3] === 'members' && segments[4]) {
        return await this.provision(request, response, { space: syncSpaceId, device: segments[4] })
      }

      // 读取正文前拒绝未知设备。流读取期间可能发生撤销，验签时重查正式账本。
      const identity = this.store.findMember(syncSpaceId, this.deviceId(request))
      if (identity?.status !== 'ACTIVE') throw new SyncServerError(403, 'AUTH_FAILED', 'Active membership required')
      // 读取请求体 Buffer 并计算 SHA-256；不同路由使用独立硬上限，避免大请求耗尽内存。
      const bodyBuffer = await readBody(
        request,
        requestBodyLimit(request.method ?? 'GET', url.pathname)
      )

      // 验证设备成员身份、防重放与数字签名
      this.requireMember(request, syncSpaceId, rawTarget, bodyBuffer)

      const route = { request, response, segments, syncSpaceId, bodyBuffer, url }
      if (segments[3] === 'blobs') return this.handleFiles(route)
      if (segments[3] === 'snapshots' || segments[3] === 'coverage') return this.handleSnapshots(route)
      return this.handleLog(route)
    } catch (error) {
      const serverError = error instanceof SyncServerError ? error : new SyncServerError(400, 'INVALID_REQUEST', error instanceof Error ? error.message : String(error))
      this.sendJson(response, serverError.status, { error: serverError.code, message: serverError.message })
    }
  }

  /** 鉴权、状态和操作日志只消费已验证的请求。 */
  private handleLog(input: SignedRequest): void {
    const { request, response, segments, syncSpaceId, bodyBuffer, url } = input
    if (segments[3] === 'auth' && segments[4] === 'ledger') {
      if (request.method === 'GET') return this.sendJson(response, 200, this.store.authLedger(syncSpaceId))
      if (request.method === 'POST') {
        const body = parseJson(bodyBuffer)
        const objects = Array.isArray(body.objects) ? body.objects as SyncAuthProtocolObject[] : body.object ? [body.object as SyncAuthProtocolObject] : []
        return this.sendJson(response, 200, this.store.appendAuthObjects(syncSpaceId, objects))
      }
    }
    if (segments[3] === 'session' && request.method === 'POST') {
      const deviceId = this.deviceId(request)
      return this.sendJson(response, 200, {
        syncSpaceId,
        localDeviceId: deviceId,
        remoteDeviceId: this.store.serverReplicaId,
        capabilities: SYNC_SERVER_CAPABILITIES,
        serverCursor: this.store.currentCursor(syncSpaceId)
      })
    }
    if (segments[3] === 'state' && request.method === 'GET') return this.sendJson(response, 200, this.store.state(syncSpaceId))
    if (segments[3] === 'operations') {
      if (request.method === 'GET') {
        const ranges = parseRanges(url.searchParams.get('ranges'))
        const cursor = parseCursor(url.searchParams.get('cursor'))
        return this.sendJson(response, 200, this.store.requestOperations(syncSpaceId, ranges, cursor))
      }
      if (request.method === 'POST') {
        return this.appendOperations(input)
      }
    }
    throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
  }

  /** 外层请求格式在事务外校验，正常业务拒绝由批回执表达。 */
  private appendOperations({ response, syncSpaceId, bodyBuffer }: SignedRequest): void {
    const { operations } = parseJson(bodyBuffer)
    const limit = SYNC_SERVER_CAPABILITIES.maxOperationBatch
    if (!Array.isArray(operations) || operations.length > limit) {
      throw new SyncServerError(400, 'INVALID_REQUEST', `Expected at most ${limit} operations`)
    }
    let result
    try {
      result = this.store.putOperations(syncSpaceId, operations as SyncOperationEnvelope[])
    } catch (error) {
      // 未生成完整回执即为服务端故障；保留底层诊断，但不向远端泄露数据库细节。
      console.error('Sync operation batch failed', error)
      throw new SyncServerError(500, 'INTERNAL_ERROR', 'Failed to persist operation batch')
    }
    this.sendJson(response, 200, result)
  }

  /** 不可变快照与客户端覆盖报告只消费已验证的请求。 */
  private handleSnapshots(input: SignedRequest): void {
    const { request, response, segments, syncSpaceId, bodyBuffer, url } = input
    if (segments[3] === 'snapshots' && segments[4] === 'latest' && request.method === 'GET') {
      const lanes = url.searchParams.get('lanes')?.split(',').filter(Boolean)
      return this.sendJson(response, 200, this.store.latestSnapshot(syncSpaceId, url.searchParams.get('class') as SyncSnapshotBundleWire['snapshotClass'] | null ?? undefined, lanes))
    }
    if (segments[3] === 'snapshots' && segments[4] && request.method === 'PUT') {
      const snapshot = parseJson(bodyBuffer) as unknown as SyncSnapshotBundleWire
      if (snapshot.syncSpaceId !== syncSpaceId || snapshot.snapshotBundleId !== segments[4]) {
        throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot identity does not match the endpoint scope')
      }
      this.store.putSnapshot(snapshot)
      return this.sendJson(response, 204, null)
    }
    if (segments[3] === 'snapshots' && segments[4] && segments[5] === 'accept' && request.method === 'POST') {
      const body = parseJson(bodyBuffer)
      this.store.promoteRecoverySnapshot(syncSpaceId, segments[4], body.acceptance as SyncAuthProtocolObject)
      return this.sendJson(response, 204, null)
    }
    if (segments[3] === 'coverage' && segments[4] && request.method === 'POST') {
      const body = parseJson(bodyBuffer)
      const kind = segments[4]
      if (kind !== 'received' && kind !== 'applied' && kind !== 'retained') throw new SyncServerError(404, 'NOT_FOUND', 'Unknown coverage kind')
      const coverage = (
        kind === 'received' ? body.received ?? body.coverage :
        kind === 'applied' ? body.applied ?? body.coverage :
        body.retained ?? body.coverage
      ) as SyncCoverage | undefined
      if (!coverage) throw new SyncServerError(400, 'INVALID_COVERAGE', `${kind} coverage is required`)
      this.store.putCoverage(syncSpaceId, this.deviceId(request), kind, coverage)
      return this.sendJson(response, 204, null)
    }
    throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
  }

  /** 分块上传与范围读取只消费已验证的请求。 */
  private handleFiles(input: SignedRequest): void {
    const { request, response, segments, syncSpaceId, bodyBuffer, url } = input
    if (segments[3] === 'blobs' && segments[4]) {
      if (segments[5] === 'status' && request.method === 'GET') {
        return this.sendJson(response, 200, this.store.blobStatus(syncSpaceId, segments[4]))
      }
      if (request.method === 'GET') {
        const range = parseByteRange(request.headers.range)
        const maximum = SYNC_SERVER_CAPABILITIES.maxBlobChunkBytes
        const chunk = this.store.getBlob(syncSpaceId, segments[4], range?.offset ?? 0, Math.min(range?.length ?? maximum, maximum))
        if (range && (chunk.totalBytes === 0 || chunk.offset >= chunk.totalBytes)) {
          response.writeHead(416, {
            'content-type': 'application/json',
            'content-range': `bytes */${chunk.totalBytes}`
          })
          response.end(JSON.stringify({ error: 'RANGE_NOT_SATISFIABLE' }))
          return
        }
        const status = range ? 206 : chunk.isFinal ? 200 : 206
        response.writeHead(status, {
          'content-type': 'application/octet-stream',
          'content-length': chunk.bytes.byteLength,
          'x-sync-offset': chunk.offset,
          'x-sync-total-bytes': chunk.totalBytes,
          'accept-ranges': 'bytes',
          ...(range ? {
            'content-range': `bytes ${chunk.offset}-${chunk.offset + Math.max(0, chunk.bytes.byteLength - 1)}/${chunk.totalBytes}`
          } : {})
        })
        response.end(Buffer.from(chunk.bytes))
        return
      }
      if (request.method === 'PUT') {
        const bytes = bodyBuffer
        const ack = this.store.putBlob(syncSpaceId, {
          hash: segments[4],
          offset: Number(request.headers['x-sync-offset'] ?? 0),
          totalBytes: Number(request.headers['x-sync-total-bytes'] ?? bytes.length),
          bytes,
          isFinal: String(request.headers['x-sync-final'] ?? 'false') === 'true',
          restart: String(request.headers['x-sync-restart'] ?? 'false') === 'true'
        })
        return ack ? this.sendJson(response, 200, ack) : this.sendJson(response, 204, null)
      }
    }
    throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
  }

  /** 初始化令牌只承认首次签名根；后续增删成员必须追加 OWNER 签名的 AUTH。 */
  private async provision(request: IncomingMessage, response: ServerResponse, scope: { space: string; device: string }): Promise<void> {
    if (request.method !== 'PUT') throw new SyncServerError(403, 'AUTH_BYPASS_FORBIDDEN', 'Use a signed AUTH change')
    const payload = await readBody(request, MAX_ADMIN_BODY_BYTES)
    this.requireAdmin(request, payload)
    const body = parseJson(payload)
    const root = body.root as SyncAuthProtocolObject
    if (root?.objectType !== 'SPACE_ROOT' || root.authorDeviceId !== scope.device || root.syncSpaceId !== scope.space) {
      throw new SyncServerError(400, 'AUTH_ROOT_REQUIRED', 'Setup requires a signed SPACE_ROOT for this owner')
    }
    this.store.initializeSpace(root)
    this.sendJson(response, 204, null)
  }

  /** 用原始请求字节验证设置证明，防止解析或重排 JSON 后替换签名根。 */
  private requireAdmin(request: IncomingMessage, body: Buffer): void {
    const token = this.options.adminToken
    const authorization = request.headers.authorization
    if (!token || !authorization || !matchesSetup({ token, authorization, body })) {
      throw new SyncServerError(403, 'ADMIN_REQUIRED', 'Server administrator authorization required')
    }
  }

  /**
   * 检验成员有效性、时间窗口偏差、Nonce 重放与数字签名（防冒名闭环）。
   */
  private requireMember(request: IncomingMessage, syncSpaceId: string, targetPath: string, bodyBuffer: Buffer): void {
    const deviceId = this.deviceId(request)
    const member = this.store.findMember(syncSpaceId, deviceId)
    if (!member || member.status === 'REVOKED') {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Registered active device authorization required')
    }
    const history = this.store.authLedger(syncSpaceId).objects
    if (!computeActiveGrant(history, deviceId)) throw new SyncServerError(403, 'AUTH_FAILED', 'Device has no current signed authorization')

    // 检查时间戳偏差
    const rawTimestamp = request.headers[HEADER_TIMESTAMP]
    if (typeof rawTimestamp !== 'string' || !rawTimestamp.trim()) {
      throw new SyncServerError(401, 'AUTH_FAILED', `${HEADER_TIMESTAMP} header is required`)
    }
    const timestamp = Number(rawTimestamp)
    if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > MAX_CLOCK_SKEW_MS) {
      throw new SyncServerError(401, 'REQUEST_EXPIRED', 'Request timestamp is outside the allowed window')
    }

    // 检查 Nonce 防重放
    const nonce = request.headers[HEADER_NONCE]
    if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 128) {
      throw new SyncServerError(401, 'AUTH_FAILED', `Invalid or missing ${HEADER_NONCE} header`)
    }

    // 检查数字签名
    const signature = request.headers[HEADER_SIGNATURE]
    if (typeof signature !== 'string' || !signature.trim()) {
      throw new SyncServerError(401, 'AUTH_FAILED', `${HEADER_SIGNATURE} header is required`)
    }
    const bodySha256 = sha256Hex(bodyBuffer)
    const material = canonicalSigningMaterial(
      request.method ?? 'GET',
      targetPath,
      rawTimestamp,
      nonce,
      bodySha256
    )

    const verified = verifySignatureBase64(member.publicKeySpkiBase64, material, signature.trim())
    if (!verified) {
      throw new SyncServerError(401, 'INVALID_SIGNATURE', 'Request signature verification failed')
    }
    const witness = { space: syncSpaceId, device: deviceId, nonce, expiresAt: timestamp + MAX_CLOCK_SKEW_MS }
    if (!this.store.consumeNonce(witness, Date.now())) {
      throw new SyncServerError(401, 'REPLAY_DETECTED', 'Request nonce has already been used')
    }
  }

  private deviceId(request: IncomingMessage): string {
    const value = request.headers[HEADER_DEVICE_ID]
    if (typeof value !== 'string' || !value.trim()) {
      throw new SyncServerError(401, 'AUTH_FAILED', `${HEADER_DEVICE_ID} is required`)
    }
    return value.trim()
  }

  private sendJson(response: ServerResponse, status: number, value: unknown): void {
    if (status === 204) {
      response.writeHead(204).end()
      return
    }
    const payload = JSON.stringify(value)
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload)
    })
    response.end(payload)
  }
}

function verifySignatureBase64(publicKeySpkiBase64: string, material: string, signatureBase64: string): boolean {
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(publicKeySpkiBase64, 'base64'),
      format: 'der',
      type: 'spki'
    })
    return cryptoVerify(
      'sha256',
      Buffer.from(material, 'utf8'),
      publicKey,
      Buffer.from(signatureBase64, 'base64')
    )
  } catch {
    return false
  }
}

async function readBody(request: IncomingMessage, maxBytes = MAX_DEFAULT_BODY_BYTES): Promise<Buffer> {
  const declaredLength = request.headers['content-length']
  if (typeof declaredLength === 'string') {
    const parsed = Number(declaredLength)
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxBytes) {
      throw new SyncServerError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large for this Sync route')
    }
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new SyncServerError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function requestBodyLimit(method: string, pathname: string): number {
  if ((method === 'PUT' || method === 'POST') && /^\/v1\/spaces\/[^/]+\/blobs\/[^/]+$/.test(pathname)) {
    return MAX_BLOB_CHUNK_BODY_BYTES
  }
  if (method === 'PUT' && /^\/v1\/spaces\/[^/]+\/snapshots\/[^/]+$/.test(pathname)) {
    return MAX_SNAPSHOT_BODY_BYTES
  }
  return MAX_DEFAULT_BODY_BYTES
}

function parseJson(bodyBuffer: Buffer): Record<string, unknown> {
  if (bodyBuffer.length === 0) return {}
  try {
    const parsed = JSON.parse(bodyBuffer.toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON object expected')
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new SyncServerError(400, 'INVALID_JSON', error instanceof Error ? error.message : 'Invalid JSON')
  }
}

function parseRanges(value: string | null): SyncRange[] {
  if (!value) return []
  try {
    const ranges = JSON.parse(value) as unknown
    if (!Array.isArray(ranges)) throw new Error('ranges must be an array')
    return ranges as SyncRange[]
  } catch (error) {
    throw new SyncServerError(400, 'INVALID_RANGE', error instanceof Error ? error.message : 'Invalid ranges')
  }
}

function parseCursor(value: string | null): SyncCursor | null {
  if (!value) return null
  try { return JSON.parse(value) as SyncCursor } catch { throw new SyncServerError(400, 'CURSOR_REWIND', 'Invalid cursor') }
}

function parseByteRange(value: string | undefined): { offset: number; length?: number } | null {
  if (!value) return null
  const match = /^bytes=(\d+)-(\d*)$/.exec(value)
  if (!match) throw new SyncServerError(416, 'INVALID_RANGE', 'Invalid Blob Range')
  const offset = Number(match[1])
  const end = match[2] ? Number(match[2]) : undefined
  if (!Number.isSafeInteger(offset) || offset < 0 ||
    (end != null && (!Number.isSafeInteger(end) || end < offset))) {
    throw new SyncServerError(416, 'INVALID_RANGE', 'Invalid Blob Range')
  }
  return { offset, length: end == null ? undefined : end - offset + 1 }
}
