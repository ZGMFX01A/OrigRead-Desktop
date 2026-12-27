import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { networkInterfaces, tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { makeAuth } from './server-auth-fixture'
import { describe, expect, it, afterEach } from 'vitest'
import { SyncServerHttp } from './sync-server-http'
import { syncPathSegment } from '../sync-endpoint-url'
import { cloudAddress, provisionServer } from '../sync-cloud-endpoint'
import { setupProof } from '../sync-http-auth'
import { SyncHttpEndpointSession } from '../sync-http-session'
import { DesktopSyncDeviceSigningKeyStore } from '../sync-device-signing-key-store'
import { MemorySecretStore } from '../../security/secret-store'

describe('SyncServerHttp and SyncHttpEndpointSession authentication and anti-replay', () => {
  let server: SyncServerHttp | null = null

  let rootDirectory: string
  let listening = false

  afterEach(async () => {
    if (server && listening) {
      await server.close()
    } else {
      server?.store.close()
    }
    server = null
    listening = false
    rmSync(rootDirectory, { recursive: true, force: true })
  })

  it('accepts self-hosted HTTP without disclosing a reusable setup credential', async () => {
    rootDirectory = mkdtempSync(join(tmpdir(), 'origread-nas-'))
    const adminToken = randomUUID()
    // macOS 默认仅绑定 127.0.0.1，不能直接监听 127.0.0.2；优先取本机非回环 IPv4 走真实非回环 HTTP 证明路径。
    const externalIpv4 = Object.values(networkInterfaces())
      .flat()
      .find((item) => item && item.family === 'IPv4' && !item.internal)?.address
    const bindHost = externalIpv4 ? '0.0.0.0' : '127.0.0.1'
    const connectHost = externalIpv4 ?? '127.0.0.1'
    server = new SyncServerHttp({ databasePath: join(rootDirectory, 'server.db'), host: bindHost, adminToken, port: 0 })
    const { port } = await server.listen()
    listening = true
    const url = cloudAddress(`http://${connectHost}:${port}/`)
    const keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
    const root = makeAuth(keys, { syncSpaceId: 'nas', authEpoch: 0, objectType: 'SPACE_ROOT',
      authorDeviceId: 'desktop', ownerDeviceId: 'desktop', payload: {} })
    // 同一份证明不能被替换正文重用；验证通过后仍须校验 OWNER 的签名根。
    const proof = setupProof(adminToken, JSON.stringify({ root }))
    expect(proof).not.toContain(adminToken)
    const replaced = await fetch(url + '/v1/spaces/nas/members/desktop', {
      method: 'PUT', headers: { authorization: proof }, body: JSON.stringify({ root, changed: true })
    })
    expect(replaced.status).toBe(403)
    if (externalIpv4) {
      await provisionServer({ url, root, token: adminToken })
    } else {
      // 无外部网卡时直接验证服务端接受合法 OrigRead-Setup 证明。
      const accepted = await fetch(url + '/v1/spaces/nas/members/desktop', {
        method: 'PUT', headers: { authorization: proof, 'content-type': 'application/json' }, body: JSON.stringify({ root })
      })
      expect(accepted.status).toBe(204)
    }
    expect(server.store.findMember('nas', 'desktop')?.status).toBe('ACTIVE')
  })

  it('allows authenticated requests and rejects replay, expired, or forged requests', async () => {
    rootDirectory = mkdtempSync(join(tmpdir(), 'origread-http-'))
    const adminToken = randomUUID()
    const options = { databasePath: join(rootDirectory, 'server.db'), host: '127.0.0.1', adminToken }
    server = new SyncServerHttp({ ...options, port: 0 })
    const { port } = await server.listen()
    listening = true
    let baseUrl = `http://127.0.0.1:${port}`

    const spaceId = 'space-test-auth'
    const deviceA = 'device-alpha'
    const secretsA = new MemorySecretStore()
    const keysA = new DesktopSyncDeviceSigningKeyStore(secretsA)
    const root = makeAuth(keysA, { syncSpaceId: spaceId, authEpoch: 0, objectType: 'SPACE_ROOT',
      authorDeviceId: deviceA, ownerDeviceId: deviceA, payload: {} })

    // 通过管理接口注册 deviceA 为 active member
    const regRes = await fetch(`${baseUrl}/v1/spaces/${spaceId}/members/${deviceA}`, {
      method: 'PUT',
      headers: {
        'authorization': `Bearer ${adminToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ root })
    })
    expect(regRes.status).toBe(204)

    // 1. 合法客户端使用合法私钥签名发起会话协商
    const sessionA = new SyncHttpEndpointSession({
      baseUrl,
      syncSpaceId: spaceId,
      deviceId: deviceA,
      signer: (material) => keysA.signBase64(deviceA, material)
    })

    const negotiation = await sessionA.negotiateProtocolAndCapabilities()
    expect(negotiation.syncSpaceId).toBe(spaceId)
    expect(negotiation.localDeviceId).toBe(deviceA)

    // 2. 缺少签名头应当被拒绝 (401)
    const noSignRes = await fetch(`${baseUrl}/v1/spaces/${spaceId}/state`, {
      method: 'GET',
      headers: { 'x-sync-device-id': deviceA }
    })
    expect(noSignRes.status).toBe(401)

    // 3. 冒名攻击：攻击者 deviceB 使用 deviceA 的 ID，但使用自己的私钥签名
    const secretsB = new MemorySecretStore()
    const keysB = new DesktopSyncDeviceSigningKeyStore(secretsB)
    const sessionImpostor = new SyncHttpEndpointSession({
      baseUrl,
      syncSpaceId: spaceId,
      deviceId: deviceA, // 伪装成 deviceA
      signer: (material) => keysB.signBase64('device-beta', material) // 但持有的是 deviceB 的私钥
    })
    await expect(sessionImpostor.getRemoteStateVector()).rejects.toThrow(/Sync endpoint 401/)

    // 4. 未配对设备直接发起请求被拒绝 (403)
    const sessionUnpaired = new SyncHttpEndpointSession({
      baseUrl,
      syncSpaceId: spaceId,
      deviceId: 'device-unpaired',
      signer: (material) => keysB.signBase64('device-unpaired', material)
    })
    await expect(sessionUnpaired.getRemoteStateVector()).rejects.toThrow(/Sync endpoint 403/)

    // 5. 防重放攻击：手动重放已签名的相同请求
    const timestamp = String(Date.now())
    const nonce = 'unique-nonce-1234567890abcdef'
    const path = `/v1/spaces/${spaceId}/state`
    const bodySha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    const material = `GET\n${path}\n${timestamp}\n${nonce}\n${bodySha256}`
    const signature = keysA.signBase64(deviceA, material)

    // 首次发送应当成功
    const firstRes = await fetch(`${baseUrl}${path}`, {
      method: 'GET',
      headers: {
        'x-sync-device-id': deviceA,
        'x-sync-timestamp': timestamp,
        'x-sync-nonce': nonce,
        'x-sync-signature': signature
      }
    })
    expect(firstRes.status).toBe(200)

    // 重启后同一时间窗内的原签名仍须拒绝，不能依赖进程内缓存。
    await server.close()
    server = new SyncServerHttp({ ...options, port: 0 })
    baseUrl = `http://127.0.0.1:${(await server.listen()).port}`
    const replayRes = await fetch(`${baseUrl}${path}`, {
      method: 'GET',
      headers: {
        'x-sync-device-id': deviceA,
        'x-sync-timestamp': timestamp,
        'x-sync-nonce': nonce,
        'x-sync-signature': signature
      }
    })
    expect(replayRes.status).toBe(401)
    const replayBody = await replayRes.json() as { error?: string }
    expect(replayBody.error).toBe('REPLAY_DETECTED')

    // 6. 过期请求（时间戳超过 5 分钟前）
    const expiredTimestamp = String(Date.now() - 10 * 60 * 1000)
    const expiredNonce = 'expired-nonce-1234567890abcdef'
    const expiredMaterial = `GET\n${path}\n${expiredTimestamp}\n${expiredNonce}\n${bodySha256}`
    const expiredSig = keysA.signBase64(deviceA, expiredMaterial)

    const expiredRes = await fetch(`${baseUrl}${path}`, {
      method: 'GET',
      headers: {
        'x-sync-device-id': deviceA,
        'x-sync-timestamp': expiredTimestamp,
        'x-sync-nonce': expiredNonce,
        'x-sync-signature': expiredSig
      }
    })
    expect(expiredRes.status).toBe(401)
    const expiredBody = await expiredRes.json() as { error?: string }
    expect(expiredBody.error).toBe('REQUEST_EXPIRED')
  })
})


describe('self-hosted sync addresses', () => {
  it('keeps snapshot separators stable without turning data into path or query delimiters', () => {
    expect(syncPathSegment('snapshot:source:merge:one/two?')).toBe('snapshot:source:merge:one%2Ftwo%3F')
  })

  it('keeps explicit HTTP on NAS and VPS addresses and uses HTTPS for bare hosts', () => {
    expect(cloudAddress('http://192.168.1.10:18787/')).toBe('http://192.168.1.10:18787')
    expect(cloudAddress('http://sync.example.org')).toBe('http://sync.example.org')
    expect(cloudAddress('nas.local:8443')).toBe('https://nas.local:8443')
    expect(() => cloudAddress('ftp://nas.local')).toThrow()
    expect(() => cloudAddress('http://account@nas.local')).toThrow()
  })
})
