import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { MemorySecretStore } from '../../security/secret-store'
import { DesktopSyncDeviceSigningKeyStore } from '../sync-device-signing-key-store'
import { sha256Hex } from '../sync-operation-canonicalizer'
import { makeAuth } from './server-auth-fixture'
import { initialize, requireVolume, volume } from './server-volume'
import { backup, reconcile, restore } from './server-recovery'
import { SyncServerStore } from './sync-server-store'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'origread-drill-')) })
afterEach(() => rmSync(root, { recursive: true }))

/** 演练同一实例的两个独立卷，不复用测试之外的数据库和密钥。 */
async function fixture() {
  const live = volume(join(root, 'live'), 'drill')
  const recovered = volume(join(root, 'recovered'), 'drill')
  mkdirSync(live.root)
  mkdirSync(recovered.root)
  initialize(live)
  const store = new SyncServerStore(live)
  const keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const context = { syncSpaceId: 'space', authEpoch: 0, ownerDeviceId: 'owner', authorDeviceId: 'owner' }
  const bytes = Buffer.from('归档正文')
  const hash = createHash('sha256').update(bytes).digest('hex')
  try {
    store.initializeSpace(makeAuth(keys, { ...context, objectType: 'SPACE_ROOT', payload: {} }))
    store.appendAuthObjects('space', [makeAuth(keys, { ...context, objectType: 'MEMBER_GRANT',
      targetDeviceId: 'phone', payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('phone') } })])
    await store.putBlob('space', { hash, bytes, offset: 0, totalBytes: bytes.length, isFinal: true })
  } finally { store.close() }
  const archive = join(root, 'archive')
  backup(live, archive)
  return { live, recovered, archive, keys, context, hash, bytes }
}

it('restores attachments under a new history and imports a newer signed revoke before serving', async () => {
  const { live, recovered, archive, keys, context, hash, bytes } = await fixture()
  const current = new SyncServerStore(live)
  try {
    current.appendAuthObjects('space', [makeAuth(keys, { ...context, objectType: 'MEMBER_REVOKE',
      targetDeviceId: 'phone', revokeCutoffByActorLane: {}, payload: {} })])
  } finally { current.close() }
  restore(recovered, archive)
  expect(() => requireVolume(recovered, 'SERVING')).toThrow(/recovery state/)
  reconcile(recovered, live.databasePath)
  requireVolume(recovered, 'SERVING')
  const restored = new SyncServerStore(recovered)
  try {
    expect(restored.serverEpoch).not.toBe(current.serverEpoch)
    expect(restored.serverReplicaId).not.toBe(current.serverReplicaId)
    expect(restored.findMember('space', 'phone')?.status).toBe('REVOKED')
    expect(Buffer.from((await restored.getBlob('space', hash)).bytes)).toEqual(bytes)
  } finally { restored.close() }
})

it('does not promote a corrupt restore or accept another mounted instance', async () => {
  const { live, recovered, archive, hash } = await fixture()
  expect(() => requireVolume({ ...live, instance: 'unrelated' }, 'SERVING')).toThrow(/identity/)
  writeFileSync(join(archive, 'blobs', sha256Hex('space'), hash), 'corrupt')
  expect(() => restore(recovered, archive)).toThrow(/Corrupt Blob/)
  expect(() => reconcile(recovered, live.databasePath)).toThrow(/recovery state/)
  expect(() => requireVolume(recovered, 'SERVING')).toThrow(/recovery state/)
})
