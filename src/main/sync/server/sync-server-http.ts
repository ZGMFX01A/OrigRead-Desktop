import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { URL } from 'node:url'
import { createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { BlobCancelled, type BlobAccess } from './server-blob-integrity'
import type { SyncBlobChunk, SyncAuthProtocolObject, SyncOperationEnvelope, SyncSnapshotBundleWire, SyncRange, SyncCoverage, SyncCursor } from '../../../shared/sync-protocol'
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
  private readonly pending = new Set<Promise<void>>()
  private readonly server: Server
  private readonly options: Required<Pick<SyncServerHttpOptions, 'host' | 'port'>> & SyncServerHttpOptions

  constructor(options: SyncServerHttpOptions) {
    this.options = { host: options.host ?? '127.0.0.1', port: options.port ?? 8787, ...options }
    this.store = new SyncServerStore(options)
    this.server = createServer((request, response) => {
      const task = this.handle(request, response)
      this.pending.add(task)
      void task.finally(() => this.pending.delete(task))
    })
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

  /** TCP 断开不代表校验已经退出，等文件句柄和暂存区释放后才能关闭 SQLite。 */
  async close(): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()))
    } finally {
      try { await Promise.all([...this.pending]) } finally { this.store.close() }
    }
  }

  /** 调度前验签；异步路由在此统一区分协议错误和服务异常。 */
  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let blobRequest = false
    try {
      const target = syncTarget(request)
      if (!target) return this.sendJson(response, 200, { ok: true, protocol: 'origread-sync-v1' })
      const { rawTarget, url, segments, syncSpaceId } = target
      blobRequest = segments[3] === 'blobs'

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
      const grant = this.requireMember({ request, syncSpaceId, bodyBuffer }, rawTarget)

      const route = { request, response, segments, syncSpaceId, bodyBuffer, url }
      if (blobRequest) return await this.handleFiles(route, grant)
      if (segments[3] === 'snapshots' || segments[3] === 'coverage') return this.handleSnapshots(route)
      return this.handleLog(route)
    } catch (error) {
      // 仅把业务拒绝映射为协议错误，附件存储失败保留服务端诊断。
      this.sendFailure(response, error, blobRequest)
    }
  }

  /** 文件和数据库错误不可回传本地路径或 SQL；已断开连接不再写响应。 */
  private sendFailure(response: ServerResponse, error: unknown, blobRequest: boolean): void {
    if (blobRequest && !(error instanceof SyncServerError)) {
      if (!(error instanceof BlobCancelled)) console.error('Sync Blob request failed', error)
      if (!response.destroyed) this.sendJson(response, 500, { error: 'INTERNAL_ERROR', message: 'Blob storage failure' })
      return
    }
    if (response.destroyed) return
    const failure = error instanceof SyncServerError ? error : new SyncServerError(400, 'INVALID_REQUEST', error instanceof Error ? error.message : String(error))
    this.sendJson(response, failure.status, { error: failure.code, message: failure.message })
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

  /** 在异步扫描和排队区间可能先撤销再重新授予同一设备。旧请求不能继承新授权。 */
  private async handleFiles(input: SignedRequest, grant: string): Promise<void> {
    const { request, response, segments, syncSpaceId } = input
    const hash = segments[4]
    if (!hash) throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
    const access: BlobAccess = {
      cancelled: () => response.destroyed,
      authorize: () => {
        if (response.destroyed) throw new BlobCancelled()
        if (this.activeMember(syncSpaceId, this.deviceId(request)).grant !== grant) {
          throw new SyncServerError(403, 'AUTH_FAILED', 'Blob grant changed during request')
        }
      }
    }
    if (request.method === 'GET' && segments[5] === 'status') {
      const status = await this.store.blobStatus(syncSpaceId, hash, access)
      access.authorize()
      return this.sendJson(response, 200, status)
    }
    if (request.method === 'GET') return this.sendBlob(input, hash, access)
    if (request.method !== 'PUT') throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
    const ack = await this.store.putBlob(syncSpaceId, uploadChunk(input, hash), access)
    access.authorize()
    this.sendJson(response, ack ? 200 : 204, ack)
  }

  /** 校验成功并复核授权后才写响应头，避免把半截错误体伪装成有效 Range。 */
  private async sendBlob({ request, response, syncSpaceId }: SignedRequest, hash: string, access: BlobAccess): Promise<void> {
    const range = parseByteRange(request.headers.range)
    const maximum = SYNC_SERVER_CAPABILITIES.maxBlobChunkBytes
    const chunk = await this.store.getBlob(syncSpaceId, hash, {
      offset: range?.offset ?? 0, length: Math.min(range?.length ?? maximum, maximum), access
    })
    access.authorize()
    if (range && chunk.offset >= chunk.totalBytes) {
      response.writeHead(416, { 'content-type': 'application/json', 'content-range': `bytes */${chunk.totalBytes}` })
      response.end(JSON.stringify({ error: 'RANGE_NOT_SATISFIABLE' }))
      return
    }
    response.writeHead(!range && chunk.isFinal ? 200 : 206, {
      'content-type': 'application/octet-stream',
      'content-length': chunk.bytes.byteLength,
      'x-sync-offset': chunk.offset,
      'x-sync-total-bytes': chunk.totalBytes,
      'accept-ranges': 'bytes',
      ...(range ? {
        'content-range': `bytes ${chunk.offset}-${chunk.offset + Math.max(0, chunk.bytes.byteLength - 1)}/${chunk.totalBytes}`
      } : {})
    })
    response.end(chunk.bytes)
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

  /** 成员表和签名账本必须同时授权，不能仅凭设备 ID 复用其他请求的信任。 */
  private activeMember(syncSpaceId: string, deviceId: string) {
    const member = this.store.findMember(syncSpaceId, deviceId)
    if (!member || member.status === 'REVOKED') {
      throw new SyncServerError(403, 'AUTH_FAILED', 'Registered active device authorization required')
    }
    const history = this.store.authLedger(syncSpaceId).objects
    const grant = computeActiveGrant(history, deviceId)
    if (!grant) throw new SyncServerError(403, 'AUTH_FAILED', 'Device has no current signed authorization')
    return { member, grant: grant.authGrantId }
  }

  /** 只有初次验签才消费 Nonce；异步返回前只重查当前授权。 */
  private requireMember(input: Pick<SignedRequest, 'request' | 'syncSpaceId' | 'bodyBuffer'>, targetPath: string): string {
    const { request, syncSpaceId, bodyBuffer } = input
    const deviceId = this.deviceId(request)
    const { member, grant } = this.activeMember(syncSpaceId, deviceId)

    // 检查时间戳偏差
    const { timestamp, nonce, rawTimestamp } = this.requestWindow(request)
    const signature = request.headers[HEADER_SIGNATURE]
    if (typeof signature !== 'string' || !signature.trim()) {
      throw new SyncServerError(401, 'AUTH_FAILED', `${HEADER_SIGNATURE} header is required`)
    }
    const material = canonicalSigningMaterial(request.method ?? 'GET', targetPath, rawTimestamp, nonce, sha256Hex(bodyBuffer))
    if (!verifySignatureBase64(member.publicKeySpkiBase64, material, signature.trim())) {
      throw new SyncServerError(401, 'INVALID_SIGNATURE', 'Request signature verification failed')
    }
    const witness = { space: syncSpaceId, device: deviceId, nonce, expiresAt: timestamp + MAX_CLOCK_SKEW_MS }
    if (!this.store.consumeNonce(witness, Date.now())) {
      throw new SyncServerError(401, 'REPLAY_DETECTED', 'Request nonce has already been used')
    }
    return grant
  }

  /** 签名使用时间戳原文，重放见证使用同一时间戳的毫秒值。 */
  private requestWindow(request: IncomingMessage) {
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

    return { timestamp, rawTimestamp, nonce }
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

/** 只有健康检查无需空间；原始目标用于签名，解码后的分段仅用于路由。 */
function syncTarget(request: IncomingMessage) {
  const rawTarget = request.url ?? '/'
  const url = new URL(rawTarget, `http://${request.headers.host ?? 'localhost'}`)
  if (request.method === 'GET' && url.pathname === '/healthz') return null
  const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  if (segments[0] !== 'v1' || segments[1] !== 'spaces' || !segments[2]) {
    throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
  }
  return { rawTarget, url, segments, syncSpaceId: segments[2] }
}

/** 映射已签名请求正文与 v1 续传头，持久层统一核对长度和已提交前缀。 */
function uploadChunk({ request, bodyBuffer }: SignedRequest, hash: string): SyncBlobChunk {
  return {
    hash,
    offset: Number(request.headers['x-sync-offset'] ?? 0),
    totalBytes: Number(request.headers['x-sync-total-bytes'] ?? bodyBuffer.length),
    bytes: bodyBuffer,
    isFinal: String(request.headers['x-sync-final'] ?? 'false') === 'true',
    restart: String(request.headers['x-sync-restart'] ?? 'false') === 'true'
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
