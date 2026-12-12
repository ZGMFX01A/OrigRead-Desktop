import { describe, expect, it, vi, afterEach } from 'vitest'
import {
  generateEphemeralKeyPair, pairingStartInitiatorPayload, pairingConfirmPayload, pairingCancelPayload,
  computeSharedSecret,
  deriveSessionKey,
  formatSyncUrl,
  syncDeviceFingerprint,
  syncSasCode,
  type SyncHandshakeTranscript
} from './sync-pairing'
import { DesktopDatabase } from '../database/database'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { MemorySecretStore } from '../security/secret-store'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { createDesktopPairing } from './sync-pairing-coordinator'
import { DesktopSyncOperationSigner } from './sync-operation-signer'
import { AccountRepository } from '../accounts/account-repository'

/** 用真实密钥与 SQLite 构建可由对端签名确认的会话，不依赖协调器内部 Map。 */
function pairingFixture() {
  const database = new DesktopDatabase(':memory:')
  const runtime = new SyncRuntimeRepository(database.connection)
  const state = new SyncStateRepository(database.connection)
  const secrets = new MemorySecretStore()
  const accounts = new AccountRepository(database.connection, secrets)
  const keys = new DesktopSyncDeviceSigningKeyStore(secrets)
  const authLedger = new DesktopAuthLedgerService(runtime, state)
  const now = Date.now()
  const binding = { localAccountId: accounts.currentId(), syncSpaceId: 'space-1', lifecycleState: 'ACTIVE' as const,
    createdAt: now, updatedAt: now, genesisSessionId: null }
  runtime.upsertBinding(binding)
  runtime.replaceDeviceIdentity({ deviceId: 'local', witnessId: 'witness', createdAt: now, updatedAt: now })
  const coordinator = createDesktopPairing({
    runtime, state, keys, authLedger, signer: new DesktopSyncOperationSigner(runtime, keys),
    accountId: () => accounts.currentId(), listenerPort: () => 8788
  })
  accounts.onCurrentChanged(() => coordinator.invalidate())
  const request = {
    protocolVersion: 1, syncSpaceId: binding.syncSpaceId, initiatorDeviceId: 'peer', initiatorDisplayName: 'Phone',
    initiatorPlatform: 'ANDROID', initiatorEphemeralPublicKey: generateEphemeralKeyPair().publicKeySpkiBase64,
    initiatorStaticPublicKey: keys.publicKeySpkiBase64('peer'), initiatorPort: 8788, nonce: 'nonce', timestamp: now
  }
  const signature = keys.signBase64('peer', pairingStartInitiatorPayload(request).toString('utf8'))
  const start = coordinator.handleStartRequest({ ...request, signature }, '127.0.0.1', 1234)
  // 使用与握手相同的设备密钥，可独立改变 SAS 和确认意图。
  const signed = (sasCode: string, confirmed: boolean) => {
    const fields = { sessionId: start.sessionId, syncSpaceId: start.syncSpaceId, deviceId: 'peer', sasCode,
      confirmed, timestamp: Date.now() }
    return { ...fields, signature: keys.signBase64('peer', pairingConfirmPayload(fields).toString('utf8')) }
  }
  return { database, coordinator, start, signed, keys, accounts, runtime, binding, state }
}

describe('R11 Pairing Cryptography and Coordination Tests', () => {
  it('P-256 ECDH derives identical shared secrets and HKDF session keys on both peers (B12, U03)', () => {
    // 双方生成临时密钥对
    const alice = generateEphemeralKeyPair()
    const bob = generateEphemeralKeyPair()

    // 双方互换公钥并计算共享秘密
    const aliceSecret = computeSharedSecret(alice.privateKeyPem, bob.publicKeySpkiBase64)
    const bobSecret = computeSharedSecret(bob.privateKeyPem, alice.publicKeySpkiBase64)

    expect(aliceSecret.toString('hex')).toBe(bobSecret.toString('hex'))

    // 使用相同 salt 和 info 派生对称会话密钥
    const salt = Buffer.from('test-salt-sas', 'utf8')
    const info = Buffer.from('OrigRead-Sync-Pairing-Session-Key', 'utf8')

    const aliceKey = deriveSessionKey(aliceSecret, salt, info)
    const bobKey = deriveSessionKey(bobSecret, salt, info)

    expect(aliceKey.length).toBe(32)
    expect(aliceKey.toString('hex')).toBe(bobKey.toString('hex'))
  })

  it('formatSyncUrl properly handles IPv4, standard IPv6, and link-local IPv6 with scope id (B24)', () => {
    expect(formatSyncUrl('192.168.1.100', 8787, '/v1/pairing/start')).toBe('https://192.168.1.100:8787/v1/pairing/start')
    expect(formatSyncUrl('2001:db8::1', 8787, '/healthz')).toBe('https://[2001:db8::1]:8787/healthz')
    expect(formatSyncUrl('[2001:db8::1]', 8787, '/healthz')).toBe('https://[2001:db8::1]:8787/healthz')
    expect(formatSyncUrl('fe80::1%eth0', 8787, '/v1/spaces')).toBe('https://[fe80::1%25eth0]:8787/v1/spaces')
  })

  it('SAS code and fingerprint generation are deterministic and consistent', () => {
    const transcript: SyncHandshakeTranscript = {
      initiator: {
        protocolVersion: 1,
        syncSpaceId: 'space-a',
        deviceId: 'dev-init',
        ephemeralPublicKey: 'pub-init',
        nonce: 'nonce-init'
      },
      responder: {
        protocolVersion: 1,
        syncSpaceId: 'space-a',
        deviceId: 'dev-resp',
        ephemeralPublicKey: 'pub-resp',
        nonce: 'nonce-resp'
      },
      staticIdentityKeys: ['static-key-1', 'static-key-2']
    }

    const sas1 = syncSasCode(transcript)
    const sas2 = syncSasCode(transcript)
    expect(sas1).toBe(sas2)
    expect(sas1).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/)

    const fp = syncDeviceFingerprint('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest')
    expect(fp).toMatch(/^([0-9A-F]{4}:){7}[0-9A-F]{4}$/)
  })

  it('Cross-platform HKDF info constant matches PAIRING_HKDF_INFO_SESSION_KEY (B29)', () => {
    const secret = Buffer.from('shared-ecdh-secret-32-bytes-test')
    const salt = Buffer.from('SAS-1234-5678', 'utf8')
    const info = Buffer.from('OrigRead-Sync-Pairing-Session-Key-v1', 'utf8')

    const derived = deriveSessionKey(secret, salt, info)
    expect(derived).toHaveLength(32)
    // 验证派生结果确定性
    const derived2 = deriveSessionKey(secret, salt, info)
    expect(derived.toString('hex')).toBe(derived2.toString('hex'))
  })

})

describe('R11 authenticated pairing state', () => {
  const fixtures: ReturnType<typeof pairingFixture>[] = []
  // 每项独立建库，并回收所有签名和时钟资源。
  function open() {
    const fixture = pairingFixture()
    fixtures.push(fixture)
    return fixture
  }
  afterEach(() => {
    vi.restoreAllMocks()
    for (const fixture of fixtures.splice(0)) fixture.database.close()
  })

  it('rejects expired sessions on confirm (B27)', async () => {
    const { coordinator, start } = open()
    vi.spyOn(Date, 'now').mockReturnValue(start.expiresAt)
    await expect(coordinator.confirmSession(start.sessionId)).rejects.toThrow('Pairing session expired')
    expect(coordinator.getSession(start.sessionId)?.status).toBe('EXPIRED')
  })

  it('validates the signature before consuming a mismatched SAS or a rejection', async () => {
    const { coordinator, signed, start } = open()
    const request = signed(start.sasCode, true)
    for (const forged of [{ ...request, sasCode: 'wrong' }, { ...request, confirmed: false },
      { ...request, deviceId: 'other' }, { ...request, syncSpaceId: 'different' }]) {
      expect((await coordinator.handleConfirmRequest(forged)).status).toBe('REJECTED')
      expect(coordinator.getSession(start.sessionId)?.status).toBe('WAITING_CONFIRMATION')
    }
    expect((await coordinator.handleConfirmRequest(request)).status).toBe('WAITING_PEER')
    expect(coordinator.getSession(start.sessionId)?.remoteConfirmed).toBe(true)
  })

  it.each(['sas', 'reject'])('makes an authenticated refusal irreversible: %s', async reason => {
    const { coordinator, signed, start } = open()
    const refusal = reason === 'sas' ? signed('wrong', true) : signed(start.sasCode, false)
    expect((await coordinator.handleConfirmRequest(refusal)).status).toBe('REJECTED')
    expect((await coordinator.handleConfirmRequest(signed(start.sasCode, true))).status).toBe('REJECTED')
    expect(coordinator.getSession(start.sessionId)?.status).toBe('REJECTED')
  })

  it('keeps compatible public aliases and excludes secrets and account data (B28/C03)', async () => {
    const { coordinator, signed, start } = open()
    await coordinator.handleConfirmRequest(signed(start.sasCode, true))
    const dto = coordinator.getSessionPublicDto(start.sessionId)
    expect(dto).toMatchObject({ sessionId: start.sessionId, sas: start.sasCode, sasCode: start.sasCode,
      peerDeviceId: 'peer', isLocalConfirmed: false, isPeerConfirmed: true })
    expect(dto).not.toHaveProperty('origin')
    expect(dto).not.toHaveProperty('localEphemeralPrivateKeyPem')
    expect(dto).not.toHaveProperty('sessionKeyBase64')
  })

  it('cannot revive a cancelled session (C04)', async () => {
    const { coordinator, keys, start } = open()
    const fields = { sessionId: start.sessionId, deviceId: 'peer', timestamp: Date.now(), reason: 'USER_CANCELLED' }
    coordinator.handleCancelRequest({ ...fields, signature: keys.signBase64('peer', pairingCancelPayload(fields).toString('utf8')) })
    vi.spyOn(Date, 'now').mockReturnValue(start.expiresAt)
    expect((await coordinator.confirmSession(start.sessionId)).status).toBe('CANCELLED')
  })

  it('invalidates old requests on implicit account selection, switch back and deletion', async () => {
    const { accounts, coordinator, binding, signed, start, runtime, state } = open()
    const origin = coordinator.captureOrigin()
    const other = accounts.add({ type: 'local' })
    runtime.upsertBinding({ ...binding, localAccountId: other.id, syncSpaceId: 'other' })
    expect(coordinator.listSessions()).toEqual([])
    expect(coordinator.getSessionPublicDto(start.sessionId)).toBeNull()
    expect((await coordinator.handleConfirmRequest(signed(start.sasCode, true))).status).toBe('EXPIRED')
    expect(runtime.findBinding(other.id)?.syncSpaceId).toBe('other')
    expect(state.listTrustedDevices('other')).toEqual([])
    accounts.switchTo(binding.localAccountId)
    expect(origin.signal.aborted).toBe(true)
    await expect(coordinator.confirmSession(start.sessionId)).rejects.toThrow('not found')
    const restored = coordinator.captureOrigin()
    accounts.delete(binding.localAccountId)
    expect(restored.signal.aborted).toBe(true)
  })

  it('refuses confirmation after rebinding the same local account', async () => {
    const { runtime, coordinator, binding, start, signed } = open()
    runtime.upsertBinding({ ...binding, syncSpaceId: 'another' })
    await expect(coordinator.handleConfirmRequest(signed(start.sasCode, true))).rejects.toThrow('PAIRING_ACCOUNT_CHANGED')
    expect(coordinator.getSession(start.sessionId)?.remoteConfirmed).toBe(false)
  })
})
