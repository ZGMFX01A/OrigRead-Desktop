import type { ServerResponse } from 'node:http'
import { sendBlobFile } from './sync-blob-fetch-response'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { LanSpaceRequest, LanPeerAuth } from './lan-peer-auth'
import { LanFailure, parseBody, type LanReply } from './lan-http'
import type { LanBlobStaging } from './lan-blob-staging'
import type { LanBlobChunks } from './lan-blob-chunks'

interface BlobStorage {
  readonly store: DesktopSyncLocalBlobStore
  readonly staging: LanBlobStaging
  readonly chunks: LanBlobChunks
}

interface TransferAccess {
  readonly runtime: SyncRuntimeRepository
  readonly auth: LanPeerAuth
  readonly listening: () => boolean
  readonly localAccountId: () => number
}

/** 监听器关闭时中止所有在途文件流；JSON 路由与文件响应只允许一种写入方。 */
export class LanBlobRoutes {
  private readonly responses = new Set<ServerResponse>()

  constructor(private readonly access: TransferAccess, private readonly storage?: BlobStorage) {}

  /** 路由中的哈希在参与任何文件路径前先按协议校验。 */
  route(input: LanSpaceRequest, response: ServerResponse): LanReply | void {
    const { segments, request, method, body, syncSpaceId, remoteDeviceId, localDeviceId } = input
    const hash = blobHash(segments[4])
    const target = { hash, syncSpaceId, remoteDeviceId, localDeviceId }
    if (segments[5] === 'status' && method === 'GET') {
      return this.storage ? this.storage.chunks.status(target) : { status: 200, body: null }
    }
    if (segments[5] === 'reserve' && method === 'POST') {
      if (!this.storage) throw new Error('BLOB_STORE_UNAVAILABLE')
      this.storage.staging.reserve(target, parseBody(body))
      return { status: 204, body: null }
    }
    if (method === 'GET') return this.fetch(input, hash, response)
    if (['PUT', 'POST'].includes(method)) {
      if (!this.storage) throw new LanFailure(503, 'BLOB_STORE_UNAVAILABLE')
      return this.storage.chunks.push(target, request.headers, body)
    }
    throw new LanFailure(404, 'NOT_FOUND', 'Unknown endpoint')
  }

  /** 文件流可能正在等待对端消费，关闭时不能只等 server.close 自行排空。 */
  close(): void {
    for (const response of this.responses) {
      response.destroy(new Error('LAN_DISABLED: Listener closed during Blob transfer'))
    }
  }

  /** 将大小和范围交给流式发送器处理，在首字节及每个后续块前复核身份和引用。 */
  private fetch(input: LanSpaceRequest, hash: string, response: ServerResponse): void {
    if (!this.storage) throw new LanFailure(404, 'NOT_FOUND', 'Blob store not configured')
    const { staging, store } = this.storage
    const { request, syncSpaceId, remoteDeviceId } = input
    const target = { hash, syncSpaceId, remoteDeviceId }
    staging.authorize(target, 'download')
    const blobPath = store.getBlobPath(hash)
    if (!blobPath) throw new LanFailure(404, 'NOT_FOUND', 'Blob not found')
    const range = request.headers.range
    if (!store.verifyFile(hash, blobPath, !range || range.startsWith('bytes=0-'))) {
      store.remove(hash)
      throw new LanFailure(409, 'BLOB_CORRUPTED', 'Local Blob failed SHA-256 verification')
    }
    this.responses.add(response)
    response.once('close', () => this.responses.delete(response))
    sendBlobFile({ request, response, blobPath,
      authorize: () => {
        if (!this.access.listening()) throw new Error('LAN_DISABLED: Blob transfer listener is closed')
        const binding = this.access.runtime.findBinding(this.access.localAccountId())
        if (binding?.syncSpaceId !== syncSpaceId) throw new Error('SPACE_CHANGED: Blob transfer account binding changed')
        this.access.auth.requireCurrent(input)
        staging.authorize(target, 'download')
      },
      onFailure: error => console.error('LAN Blob transfer stopped:', error.message)
    })
  }
}

/** Blob 文件只以完整 SHA-256 命名，路径分隔符不能进入文件仓库。 */
function blobHash(segment?: string): string {
  if (!segment) throw new LanFailure(404, 'NOT_FOUND', 'Unknown endpoint')
  const hash = segment.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new LanFailure(400, 'INVALID_HASH', 'Blob hash must be a 64-character lowercase hex SHA-256 string')
  }
  return hash
}
