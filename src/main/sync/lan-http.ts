import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HEADER_TIMESTAMP, HEADER_NONCE, HEADER_SIGNATURE, sha256Hex } from './sync-http-auth'
import type { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { parseSyncJson } from './sync-strict-json'

/** 双向 LAN 身份时钟窗口与独立服务不同。 */
export const LAN_CLOCK_SKEW_MS = 120_000
/** 普通业务正文和公开挑战请求的既有接收上限。 */
const MAX_DEFAULT_BODY_BYTES = 16 * 1024 * 1024
/** 快照及旧分片路径的传输上限，路由仍按兼容号决定是否接受。 */
const MAX_SNAPSHOT_BODY_BYTES = 64 * 1024 * 1024
/** Blob 单块请求上限，区别于能力协商推荐的块大小。 */
const MAX_BLOB_CHUNK_BODY_BYTES = 2 * 1024 * 1024
/** 配对签名信封的接收上限。 */
export const MAX_PAIRING_BODY_BYTES = 256 * 1024

export interface LanReply { readonly status: number; readonly body: unknown }
export interface LanIdentity {
  readonly runtime: SyncRuntimeRepository
  readonly keys: DesktopSyncDeviceSigningKeyStore
}
export interface LanRequest {
  readonly request: IncomingMessage
  readonly url: URL
  readonly segments: readonly string[]
}

/** 保留业务协议明确规定的错误码，不让通用异常映射覆盖 403、409 或 507。 */
export class LanFailure extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message)
  }
}

/** 协商不兼容与旧版请求错误有独立响应，客户端据此决定是否提示升级。 */
export function failureReply(error: unknown): LanReply {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof LanFailure) {
    return { status: error.status, body: { error: error.code, message: message || undefined } }
  }
  if (message.startsWith('SYNC_VERSION_MISMATCH:')) {
    return { status: 409, body: { error: 'SYNC_VERSION_MISMATCH', message } }
  }
  const status = message.includes('AUTH') || message.includes('expired') ? 401 : 400
  return { status, body: { error: 'REQUEST_ERROR', message } }
}

/** JSON 的 null 也必须参与签名；只有 204 使用空正文。 */
export function sendLanJson(response: ServerResponse, reply: LanReply, identity: LanIdentity): void {
  const { status, body } = reply
  const payload = status === 204 ? '' : JSON.stringify(body)
  const timestamp = String(Date.now())
  const nonce = randomUUID()
  const material = `SYNC_LAN_RESPONSE\n${status}\n${timestamp}\n${nonce}\n${sha256Hex(payload)}`
  const device = identity.runtime.findDeviceIdentity()
  if (!device) throw new Error('Device identity not found')
  const signature = identity.keys.signBase64(device.deviceId, material)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
    connection: 'close',
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: signature
  })
  response.end(payload)
}

/** 签名覆盖原始字节，先按路由限制实际流量，再一次合并供验签和解析。 */
export async function readBody(request: IncomingMessage, maxBytes = MAX_DEFAULT_BODY_BYTES): Promise<Buffer> {
  const declared = Number(request.headers['content-length'] ?? 0)
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > maxBytes) {
    request.destroy()
    throw new Error('Request body exceeded maximum allowed size for this Sync route')
  }
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    length += chunk.length
    if (length > maxBytes) throw new Error('Request body exceeded maximum allowed size for this Sync route')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length)
}

/** 与业务路由共用解码后的分段，避免编码路径获得更宽的正文限额。 */
export function spaceBodyLimit({ request, segments }: LanRequest): number {
  if (request.method !== 'PUT' && request.method !== 'POST') return MAX_DEFAULT_BODY_BYTES
  if (segments[3] === 'blobs' && segments.length === 5) return MAX_BLOB_CHUNK_BODY_BYTES
  if (segments[3] !== 'snapshots') return MAX_DEFAULT_BODY_BYTES
  const shard = segments[5] === 'stream' && segments[6] === 'shards' && segments.length === 8
  return segments.length === 5 || shard ? MAX_SNAPSHOT_BODY_BYTES : MAX_DEFAULT_BODY_BYTES
}

/** 空请求沿用空对象语义，非空签名正文拒绝重复字段。 */
export function parseBody<T>(body: Buffer): T {
  return parseSyncJson<T>(body.length ? body.toString('utf8') : '{}')
}
