import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MemorySecretStore } from '../../security/secret-store'
import { DesktopSyncDeviceSigningKeyStore } from '../sync-device-signing-key-store'
import { sha256Hex } from '../sync-http-auth'
import { syncRequestHeaders } from '../sync-http-request'
import { makeAuth } from './server-auth-fixture'
import { SyncServerHttp } from './sync-server-http'
import { BlobCancelled } from './server-blob-integrity'

/** 覆盖跨页、最后一个非整页及真实 HTTP 的断点边界。 */
const bytes = Buffer.alloc(1024 * 1024 + 1, 'x')
/** 仅验证首部时也须覆盖末尾的独立页。 */
const firstBytes = { offset: 0, length: 3 }
const hash = sha256Hex(bytes)
const path = '/v1/spaces/space/blobs/' + hash
/** 用真实 OWNER 密钥生成根、授权和撤销。 */
const owner = { syncSpaceId: 'space', authEpoch: 0, authorDeviceId: 'owner', ownerDeviceId: 'owner' }
const upload = { hash, offset: 0, totalBytes: bytes.length, isFinal: true, bytes }
let directory: string
let server: SyncServerHttp
let keys: DesktopSyncDeviceSigningKeyStore
let baseUrl: string

/** 端口、签名、数据库和正式卷均在本机创建，不复用进程内缓存。 */
async function start(): Promise<void> {
  server = new SyncServerHttp({ databasePath: join(directory, 'server.db'), port: 0 })
  baseUrl = 'http://127.0.0.1:' + (await server.listen()).port
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'origread-http-blob-'))
  await start()
  keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  server.store.initializeSpace(makeAuth(keys, { ...owner, objectType: 'SPACE_ROOT', payload: {} }))
  server.store.appendAuthObjects('space', [makeAuth(keys, { ...owner, objectType: 'MEMBER_GRANT',
    targetDeviceId: 'phone', payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('phone') } })])
  await server.store.putBlob('space', upload)
})

afterEach(async () => {
  await server.close()
  rmSync(directory, { recursive: true })
})

/** 使用和客户端相同的签名材料，避免绕开 HTTP 鉴权路径。 */
function request(target: string, init: RequestInit, deviceId = 'phone') {
  const headers = syncRequestHeaders({
    deviceId, baseUrl, syncSpaceId: 'space', signer: material => keys.signBase64(deviceId, material)
  }, { path: target, init })
  return fetch(baseUrl + target, { ...init, headers })
}

it('serves signed ranges and refuses a damaged version on read, status, retry and restart', async () => {
  const range = { headers: { range: 'bytes=1-3' } }
  const [first, tail, status] = await Promise.all([
    request(path, range), request(path, { headers: { range: 'bytes=1048576-' } }), request(path + '/status', {})
  ])
  expect(first.status).toBe(206)
  expect(first.headers.get('content-range')).toBe('bytes 1-3/' + bytes.length)
  expect(await first.text()).toBe('xxx')
  expect(await tail.text()).toBe('x')
  expect(await status.json()).toMatchObject({ receivedPrefixSha256: hash, complete: true })
  const outside = await request(path, { headers: { range: 'bytes=' + bytes.length + '-' } })
  expect(outside.status).toBe(416)
  expect(outside.headers.get('content-range')).toBe('bytes */' + bytes.length)

  // 长度不变，损坏发生在请求区间之外，缓存不得把文件名当成校验结果。
  const damaged = Buffer.from(bytes)
  damaged[bytes.length - 1] = 0
  writeFileSync(join(directory, 'blobs', sha256Hex('space'), hash), damaged)
  expect((await request(path, range)).status).toBe(409)
  expect((await request(path + '/status', {})).status).toBe(409)
  await expect(server.store.putBlob('space', upload)).rejects.toMatchObject({ code: 'BLOB_HASH' })
  await server.close()
  await start()
  expect((await request(path, range)).status).toBe(409)
})

it('does not cancel the other subscriber when one range disconnects', async () => {
  const controller = new AbortController()
  const access = { cancelled: () => controller.signal.aborted, authorize: () => controller.signal.throwIfAborted() }
  const first = server.store.getBlob('space', hash, { offset: 0, length: 1, access })
  const second = server.store.getBlob('space', hash, { offset: 1, length: 1 })
  controller.abort()
  await expect(first).rejects.toBeInstanceOf(BlobCancelled)
  expect((await second).bytes).toEqual(bytes.subarray(1, 2))
})

it('rejects an in-flight read revoked after signature verification and before first response byte', async () => {
  const revoke = makeAuth(keys, { ...owner, objectType: 'MEMBER_REVOKE', targetDeviceId: 'phone',
    revokeCutoffByActorLane: {}, payload: {} })
  // nonce 已消费后才触发真实 OWNER 撤销，避免依赖机器速度和 sleep。
  server.store.database.function('schedule_revoke', () => {
    queueMicrotask(() => server.store.appendAuthObjects('space', [revoke]))
    return null
  })
  server.store.database.exec(`CREATE TEMP TRIGGER after_phone_nonce AFTER INSERT ON sync_request_nonce
    WHEN NEW.device = 'phone' BEGIN SELECT schedule_revoke(); END`)
  const result = await request(path, { headers: { range: 'bytes=1-3' } })
  expect(result.status).toBe(403)
  expect(await result.json()).toMatchObject({ error: 'AUTH_FAILED' })
  expect((await request(path, { headers: { range: 'bytes=1-3' } }, 'owner')).status).toBe(206)
})

it('surfaces storage failure as HTTP 500 without returning database details', async () => {
  server.store.database.exec('DROP TABLE sync_server_blob_manifest')
  const failed = await request(path, {})
  expect(failed.status).toBe(500)
  expect(await failed.json()).toEqual({ error: 'INTERNAL_ERROR', message: 'Blob storage failure' })
})

it('shares a live scan but rereads unchanged metadata and rejects damage outside the selected page', async () => {
  const file = join(directory, 'blobs', sha256Hex('space'), hash)
  // 固定可恢复的 mtime；不同平台的 ctime 不能由应用回写。
  const instant = new Date('2026-01-01T00:00:00Z')
  utimesSync(file, instant, instant)
  const metadata = statSync(file, { bigint: true })
  const handle = await open(file)
  const prototype = Object.getPrototypeOf(handle) as typeof handle
  await handle.close()
  // 只观察真实 I/O，不替换 stat、文件内容或读结果。未变化的第二轮仍须完整扫描。
  const reads = vi.spyOn(prototype, 'read')
  try {
    const read = () => server.store.getBlob('space', hash, firstBytes)
    await read()
    const single = reads.mock.calls.length
    expect(single).toBeGreaterThan(1)
    reads.mockClear()
    await Promise.all([read(), read()])
    // 同一轮只多读另一个订阅者的一个命中页，不能跳过整件或再扫一遍。
    expect(reads).toHaveBeenCalledTimes(single + 1)
    const damaged = Buffer.from(bytes)
    damaged[bytes.length - 1] = 0
    writeFileSync(file, damaged)
    utimesSync(file, instant, instant)
    expect(statSync(file, { bigint: true })).toMatchObject({ ino: metadata.ino, size: metadata.size, mtimeNs: metadata.mtimeNs })
    await expect(read()).rejects.toMatchObject({ status: 409, code: 'BLOB_HASH' })
  } finally { reads.mockRestore() }
})

it('keeps status length failures distinct from missing Range content', async () => {
  const file = join(directory, 'blobs', sha256Hex('space'), hash)
  writeFileSync(file, bytes.subarray(1))
  const short = await request(path + '/status', {})
  expect(short.status).toBe(409)
  expect(await short.json()).toMatchObject({ error: 'BLOB_SIZE' })
  rmSync(file)
  const missing = await request(path + '/status', {})
  expect(missing.status).toBe(409)
  expect(await missing.json()).toMatchObject({ error: 'BLOB_SIZE' })
  const range = await request(path, { headers: { range: 'bytes=0-1' } })
  expect(range.status).toBe(404)
  expect(await range.json()).toMatchObject({ error: 'BLOB_MISSING' })
})

/** 独立于已提交样本，先发布一个可续传的真实前缀。 */
async function beginUpload() {
  const content = Buffer.alloc(bytes.length, 'z')
  const digest = sha256Hex(content)
  const prefix = content.subarray(0, content.length - 1)
  const partial = { hash: digest, totalBytes: content.length, offset: 0, bytes: prefix, isFinal: false }
  await server.store.putBlob('space', partial)
  const tail = { ...partial, offset: prefix.length, bytes: content.subarray(prefix.length), isFinal: true }
  const target = '/v1/spaces/space/blobs/' + digest
  const file = join(directory, 'blobs', sha256Hex('space'), digest)
  const finish = () => request(target, {
    method: 'PUT', body: new Uint8Array(tail.bytes),
    headers: { 'x-sync-offset': String(tail.offset), 'x-sync-total-bytes': String(content.length),
      'x-sync-final': 'true', connection: 'close' }
  })
  return { file, digest, prefix, content, tail, finish, target }
}

it('recovers only the committed prefix after rename succeeds but manifest publication fails', async () => {
  const { file, digest, prefix, content, finish, target } = await beginUpload()
  server.store.database.exec(`CREATE TEMP TRIGGER reject_publication BEFORE UPDATE ON sync_server_blob_manifest
    WHEN NEW.complete = 1 BEGIN SELECT RAISE(ABORT, 'manifest publication interrupted'); END`)
  const failed = await finish()
  expect(failed.status).toBe(500)
  expect(await failed.json()).toMatchObject({ error: 'INTERNAL_ERROR' })
  expect(readFileSync(file).equals(content)).toBe(true)
  expect(server.store.database.prepare('SELECT complete,received_bytes FROM sync_server_blob_manifest WHERE hash=?')
    .get(sha256Hex('space') + ':' + digest)).toMatchObject({ complete: 0, received_bytes: prefix.length })
  await server.close()
  await start()
  const resumed = await request(target + '/status', {})
  expect(await resumed.json()).toMatchObject({ complete: false, receivedBytes: prefix.length,
    receivedPrefixSha256: sha256Hex(prefix), replicaId: null, persistedAt: null })
  expect(existsSync(file)).toBe(false)
  expect(readFileSync(file + '.part').equals(prefix)).toBe(true)
  const accepted = await finish()
  expect(accepted.status).toBe(200)
  expect(await accepted.json()).toMatchObject({ hash: digest, totalBytes: content.length, replicaId: server.store.serverReplicaId })
  expect(readFileSync(file).equals(content)).toBe(true)
})

it('rechecks a queued writer after a signed revocation, before appending any bytes', async () => {
  const { file, digest, prefix, tail } = await beginUpload()
  const access = {
    cancelled: () => false,
    authorize: () => {
      if (server.store.findMember('space', 'phone')?.status !== 'ACTIVE') throw new Error('revoked queued writer')
    }
  }
  access.authorize()
  const reading = server.store.blobStatus('space', digest)
  const writing = server.store.putBlob('space', tail, access)
  server.store.appendAuthObjects('space', [makeAuth(keys, { ...owner, objectType: 'MEMBER_REVOKE',
    targetDeviceId: 'phone', revokeCutoffByActorLane: {}, payload: {} })])
  await expect(writing).rejects.toThrow('revoked queued writer')
  expect(await reading).toMatchObject({ complete: false, receivedBytes: prefix.length })
  expect(existsSync(file)).toBe(false)
  expect(readFileSync(file + '.part').equals(prefix)).toBe(true)
  expect(await server.store.putBlob('space', tail)).toMatchObject({ hash: digest })
})

it('drains a signed active write before closing the volume', async () => {
  const { file, digest, content, finish } = await beginUpload()
  let closing: Promise<void> | undefined
  // nonce 提交后开始最终块校验，首个异步 I/O 让出控制权时请求停服。
  server.store.database.function('schedule_close', () => {
    queueMicrotask(() => { closing = server.close() })
    return null
  })
  server.store.database.exec(`CREATE TEMP TRIGGER close_with_write AFTER INSERT ON sync_request_nonce
    WHEN NEW.device = 'phone' BEGIN SELECT schedule_close(); END`)
  const response = await finish()
  expect(response.status).toBe(200)
  const ack = await response.json()
  expect(closing).toBeDefined()
  await closing
  expect(server.store.database.isOpen).toBe(false)
  await start()
  expect(ack).toMatchObject({ hash: digest, totalBytes: content.length, replicaId: server.store.serverReplicaId })
  expect(await server.store.blobStatus('space', digest)).toMatchObject({ complete: true, receivedPrefixSha256: digest })
  expect(readFileSync(file).equals(content)).toBe(true)
})
