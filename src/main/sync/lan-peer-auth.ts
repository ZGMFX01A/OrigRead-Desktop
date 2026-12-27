import { createPublicKey, verify } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { requireSyncCompatibilityHeader, SYNC_COMPATIBILITY_HEADER } from './sync-compatibility'
import { HEADER_DEVICE_ID, HEADER_TIMESTAMP, HEADER_NONCE, HEADER_SIGNATURE, canonicalSigningMaterial, sha256Hex } from './sync-http-auth'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { computeActiveGrant } from './sync-active-grant'
import type { SyncStateRepository } from './sync-state-repository'
import { LAN_CLOCK_SKEW_MS, readBody, spaceBodyLimit, type LanRequest } from './lan-http'

/** 同一监听器的 nonce 保留五分钟，覆盖时钟窗口的两端。 */
const NONCE_TTL_MS = 300_000
/** 设备 nonce 的协议长度范围。 */
const MIN_NONCE_LENGTH = 16
/** 防止把任意长的请求头带入防重放缓存。 */
const MAX_NONCE_LENGTH = 128

export interface LanSpaceRequest extends LanRequest {
  readonly method: string
  readonly body: Buffer
  readonly syncSpaceId: string
  readonly remoteDeviceId: string
  readonly peerKey: string
  readonly localDeviceId: string
}

/** 请求头原值参与签名；判空时不可改写设备 ID 或时间戳。 */
function requiredHeader(headers: IncomingHttpHeaders, name: string, label: string): string {
  const value = headers[name]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`AUTH_FAILED: Missing ${label} header`)
  return value
}

/** 验证原始请求目标（包括转义与查询顺序）及完整正文，验证失败不消耗 nonce。 */
function verifySignature(input: LanSpaceRequest): string {
  const { request, method, body, peerKey } = input
  const rawTimestamp = requiredHeader(request.headers, HEADER_TIMESTAMP, 'timestamp')
  const timestamp = Number(rawTimestamp)
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > LAN_CLOCK_SKEW_MS) {
    throw new Error('REQUEST_EXPIRED: Timestamp skew outside allowed window')
  }
  const nonce = request.headers[HEADER_NONCE]
  if (typeof nonce !== 'string' || nonce.length < MIN_NONCE_LENGTH || nonce.length > MAX_NONCE_LENGTH) {
    throw new Error('AUTH_FAILED: Invalid or missing nonce header')
  }
  const signature = requiredHeader(request.headers, HEADER_SIGNATURE, 'signature')
  const material = canonicalSigningMaterial({
    method, path: request.url ?? '/', timestamp: rawTimestamp, nonce, bodySha256: sha256Hex(body)
  })
  const key = createPublicKey({ key: Buffer.from(peerKey, 'base64'), format: 'der', type: 'spki' })
  if (!verify('sha256', Buffer.from(material, 'utf8'), key, Buffer.from(signature, 'base64'))) {
    throw new Error('INVALID_SIGNATURE: Signature verification failed')
  }
  return nonce
}

/** 每个监听器独立管理受信任身份及防重放窗口；业务路由不再从正文或请求头猜测来源。 */
export class LanPeerAuth {
  private readonly expires = new Map<string, number>()

  constructor(private readonly runtime: SyncRuntimeRepository, private readonly state: SyncStateRepository) {}

  /** 只预热当前账户已信任的设备，持久层故障直接阻止启动。 */
  warmUp(localAccountId: number): void {
    const binding = this.runtime.findBinding(localAccountId)
    if (!binding || binding.lifecycleState !== 'ACTIVE') return
    for (const peer of this.state.listTrustedDevices(binding.syncSpaceId)) {
      if (peer.trustState !== 'TRUSTED') continue
      this.state.registerPeer({
        syncSpaceId: peer.syncSpaceId, deviceId: peer.deviceId, publicKeySpkiBase64: peer.staticPublicKey,
        status: 'ACTIVE', authEpoch: peer.authEpoch, updatedAt: peer.lastSeenAt
      })
    }
  }

  /** 兼容号必须早于正文读取，禁止跳过协商直接进入业务路由。 */
  readCompatibleBody(input: LanRequest): Promise<Buffer> {
    requireSyncCompatibilityHeader(input.request.headers[SYNC_COMPATIBILITY_HEADER])
    return readBody(input.request, spaceBodyLimit(input))
  }

  /** 正文收完后核对最新授权，验签、消费 nonce 与同步业务入口之间不让出执行权。 */
  authenticate(input: LanRequest, syncSpaceId: string, body: Buffer): LanSpaceRequest {
    const { request } = input
    const remoteDeviceId = requiredHeader(request.headers, HEADER_DEVICE_ID, 'device id')
    const peerKey = this.activeKey(syncSpaceId, remoteDeviceId)
    const localDeviceId = this.runtime.findDeviceIdentity()?.deviceId
    if (!localDeviceId) throw new Error('Device identity not found')
    const signed = { ...input, method: request.method ?? 'GET', body, syncSpaceId, remoteDeviceId, peerKey, localDeviceId }
    const nonce = verifySignature(signed)
    const now = Date.now()
    for (const [key, expiry] of this.expires) {
      if (expiry <= now) this.expires.delete(key)
    }
    const key = `${syncSpaceId}:${remoteDeviceId}:${nonce}`
    if (this.expires.has(key)) throw new Error('REPLAY_DETECTED: Nonce already used')
    this.expires.set(key, now + NONCE_TTL_MS)
    return signed
  }

  /** Blob 每块重新核验撤销与密钥变化，不重复消费已验证的 nonce。 */
  requireCurrent(input: LanSpaceRequest): void {
    if (this.activeKey(input.syncSpaceId, input.remoteDeviceId) !== input.peerKey) {
      throw new Error('AUTH_FAILED: Peer key changed during Blob transfer')
    }
  }

  /** 已有授权链的空间必须同时具备有效签名授权，旧空间保持原有信任条件。 */
  private activeKey(space: string, device: string): string {
    const peer = this.state.findPeer(space, device)
    if (!peer || peer.status === 'REVOKED') throw new Error('AUTH_FAILED: Peer device is not trusted or revoked')
    const history = this.runtime.listAuthObjects(space)
    if (history.length && !computeActiveGrant(history, device)) throw new Error('AUTH_REVOKED: Device has no active signed authorization')
    return peer.publicKeySpkiBase64
  }
}
