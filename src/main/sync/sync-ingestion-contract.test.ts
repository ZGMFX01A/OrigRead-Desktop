import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { applyMigrations } from '../database/migrations'
import { MemorySecretStore } from '../security/secret-store'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { toSyncOperationEnvelope } from '../../shared/sync-protocol'
import { SyncApplyCoordinator } from './sync-apply-coordinator'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import { operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'
import { operationRecordFromWire } from './sync-operation-wire'
import { makeAuth } from './server/server-auth-fixture'
import { DesktopAuthLedgerService } from './sync-auth-ledger'

/** 验签、撤销和重放共用真实的根授权与成员证明；仅有配对身份的用例跳过入账。 */
function fixture(withLedger = true) {
  const db = new DatabaseSync(':memory:')
  applyMigrations(db)
  const runtime = new SyncRuntimeRepository(db)
  const state = new SyncStateRepository(db)
  const keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  const applied: string[] = []
  const coordinator = new SyncApplyCoordinator(runtime, state, {
    apply: (op) => { applied.push(op.operationId) },
    canApplyProvisionally: () => true
  })
  const ledger = new DesktopAuthLedgerService(runtime, state, coordinator)
  const owner = { syncSpaceId: 'space', authEpoch: 0, authorDeviceId: 'owner', ownerDeviceId: 'owner' }
  const root = makeAuth(keys, { ...owner, objectType: 'SPACE_ROOT', payload: {} })
  const grant = makeAuth(keys, { ...owner, objectType: 'MEMBER_GRANT', targetDeviceId: 'author',
    payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('author') } })
  // 第二位作者也有有效授权，防止授权失败掩盖同一 actor 跨作者接管的问题。
  const otherGrant = makeAuth(keys, { ...owner, objectType: 'MEMBER_GRANT', targetDeviceId: 'other', authSequence: 2,
    payload: { publicKeySpkiBase64: keys.publicKeySpkiBase64('other') } })
  for (const deviceId of ['owner', 'author']) {
    state.registerPeer({ syncSpaceId: 'space', deviceId, status: 'ACTIVE',
      publicKeySpkiBase64: keys.publicKeySpkiBase64(deviceId), authEpoch: 0, updatedAt: 1 })
  }
  if (withLedger) ledger.append('space', [grant, root, otherGrant])
  // 保留部分字段覆盖能力，但所有变体都用真实作者重新签名。
  const operation = (overrides: Partial<SyncOperationRecord> = {}) => {
    const row: SyncOperationRecord = {
      operationId: '', syncSpaceId: 'space', authorDeviceId: 'author', actorIncarnationId: 'actor',
      replicationLaneId: 'ARTICLE_STATE', sequence: 1, logicalClock: 1,
      causalContextJson: '{}', dependencyDotsJson: '[]', entityType: 'article', entitySyncId: 'article',
      entityGeneration: 0, operationType: 'FIELD_SET', payloadSchemaVersion: 1,
      payloadJson: '{"field":"isStarred","value":true}', schemaVersion: 1,
      authGrantId: overrides.authorDeviceId === 'other' ? otherGrant.authObjectId : grant.authObjectId,
      authEpoch: 0, createdWallClock: 1, payloadHash: '', signingDigest: '',
      authorSignature: null, buildStatus: 'SIGNED', createdAt: 1, updatedAt: 1, ...overrides
    }
    row.operationId = operationId(row.syncSpaceId, row.actorIncarnationId, row.replicationLaneId, row.sequence)
    row.payloadHash = sha256Hex(row.payloadJson)
    row.signingDigest = operationSigningDigest(row)
    row.authorSignature = keys.signBase64(row.authorDeviceId, operationSigningMaterial(row))
    return toSyncOperationEnvelope(row)
  }
  const options = { resolvePeerKey: state.findPeer.bind(state) }
  return { db, runtime, state, coordinator, applied, operation, options, ledger, keys, owner }
}

describe('R10 durable receive boundary', () => {
  it('treats an echoed locally-known operation as already applied without invoking business apply', () => {
    const f = fixture()
    try {
      f.runtime.replaceDeviceIdentity({ deviceId: 'author', witnessId: 'witness', createdAt: 1, updatedAt: 1 })
      const envelope = f.operation()
      expect(f.runtime.insertOperationIgnore(operationRecordFromWire(envelope, 1))).toBe(true)

      const report = f.coordinator.ingest([envelope], f.options)

      expect(report.acceptedOperationIds).toEqual([])
      expect(report.duplicateOperationIds).toEqual([envelope.operationId])
      expect(f.state.findInbox(envelope.operationId)).toMatchObject({ state: 'APPLIED' })
      expect(f.state.getCoverage('space').received.ARTICLE_STATE?.actor).toBe(1)
      expect(f.state.getCoverage('space').applied.ARTICLE_STATE?.actor).toBe(1)
      expect(f.coordinator.applyPending('space').appliedOperationIds).toEqual([])
      expect(f.applied).toEqual([])
    } finally { f.db.close() }
  })

  it('self-heals a legacy pending inbox row for a locally-authored operation without business re-apply', () => {
    const f = fixture()
    try {
      f.runtime.replaceDeviceIdentity({ deviceId: 'author', witnessId: 'witness', createdAt: 1, updatedAt: 1 })
      const envelope = f.operation()
      const operation = operationRecordFromWire(envelope, 1)
      expect(f.runtime.insertOperationIgnore(operation)).toBe(true)
      expect(f.state.insertInbox(operation, JSON.stringify(envelope), 2)).toBe('INSERTED')

      expect(f.coordinator.applyPending('space').appliedOperationIds).toEqual([envelope.operationId])
      expect(f.state.findInbox(envelope.operationId)).toMatchObject({ state: 'APPLIED' })
      expect(f.applied).toEqual([])
      expect(f.state.getCoverage('space').received.ARTICLE_STATE?.actor).toBe(1)
      expect(f.state.getCoverage('space').applied.ARTICLE_STATE?.actor).toBe(1)
    } finally { f.db.close() }
  })

  it('reaches dependencies beyond a full deferred page', () => {
    const f = fixture()
    try {
      const z = f.operation({ actorIncarnationId: 'z' })
      const a1 = f.operation({ actorIncarnationId: 'a', dependencyDotsJson: JSON.stringify([
        { actorIncarnationId: 'z', replicationLaneId: 'ARTICLE_STATE', sequence: 1 }
      ]) })
      const a2 = f.operation({ actorIncarnationId: 'a', sequence: 2 })
      f.coordinator.ingest([a1, a2, z], f.options)
      for (let attempt = 0; attempt < 4; attempt++) f.coordinator.applyPending('space', { limit: 2 })
      expect(f.applied).toEqual([z.operationId, a1.operationId, a2.operationId])
    } finally { f.db.close() }
  })

  it('drains a contiguous actor batch without hash-order rescans', () => {
    const f = fixture()
    try {
      const operations = Array.from({ length: 100 }, (_, index) => f.operation({ sequence: index + 1 }))
      f.coordinator.ingest(operations, f.options)
      expect(f.coordinator.applyPending('space', { limit: 100 }).appliedOperationIds).toEqual(operations.map(op => op.operationId))
    } finally { f.db.close() }
  })

  it('retains a future schema without business apply or swallowing its lane gap', () => {
    const f = fixture()
    try {
      const first = f.operation({ payloadSchemaVersion: 2 })
      const second = f.operation({ sequence: 2 })
      expect(f.coordinator.ingest([second, first], f.options).acceptedOperationIds).toHaveLength(2)
      expect(f.coordinator.applyPending('space').appliedOperationIds).toEqual([])
      expect(f.applied).toEqual([])
      expect(f.state.getCoverage('space').received.ARTICLE_STATE?.actor).toBe(2)
      expect(f.state.getCoverage('space').applied).toEqual({})
    } finally { f.db.close() }
  })

  it('撤销先于应用或接收时都保留原始签名日志，但不再推进 Applied 或 Retained', () => {
    const f = fixture()
    try {
      const first = f.operation()
      const second = f.operation({ sequence: 2 })
      expect(f.coordinator.ingest([first], f.options).acceptedOperationIds).toEqual([first.operationId])
      const revoke = makeAuth(f.keys, { ...f.owner, objectType: 'MEMBER_REVOKE', authSequence: 3,
        targetDeviceId: 'author', revokeCutoffByActorLane: {}, payload: {} })
      f.ledger.append('space', [revoke])
      const result = f.coordinator.ingest([second, second], f.options)
      expect(result.rejected).toMatchObject([{ operationId: second.operationId, code: 'AUTH_REVOKED',
        rejectionDigest: 'rejected:' + second.operationId + ':0:AUTH_REVOKED' }])
      expect(result.duplicateOperationIds).toEqual([second.operationId])
      expect(result.diagnostics).toEqual([])
      expect(f.coordinator.applyPending('space')).toMatchObject({
        appliedOperationIds: [], deferredOperationIds: [], failedOperationIds: []
      })
      expect(f.applied).toEqual([])
      for (const envelope of [first, second]) {
        expect(f.state.findInbox(envelope.operationId)).toMatchObject({ state: 'REJECTED', rejectionReason: 'AUTH_REVOKED' })
        expect(f.runtime.findOperation(envelope.operationId)?.authorSignature).toBe(envelope.authorSignature)
      }
      expect(f.state.getCoverage('space')).toMatchObject({ received: { ARTICLE_STATE: { actor: 2 } } })
      expect(f.state.getCoverage('space').applied).toEqual({})
      expect(f.state.getCoverage('space').retained).toEqual({})
      expect(f.state.processedPrefix('space', 'ARTICLE_STATE', 'actor')).toBe(2)
    } finally { f.db.close() }
  })

  it('同一 Dot 的伪造签名不隔离作者，真实双签冲突留下独立证据并阻止已排队的投影', () => {
    const f = fixture()
    try {
      const first = f.operation()
      const collision = f.operation({ logicalClock: 2 })
      const forged = { ...collision, authorSignature: first.authorSignature }
      const initial = f.coordinator.ingest([first, forged], f.options)
      expect(initial.rejected[0]?.code).toBe('AUTH_FAILED')
      expect(f.runtime.isolatedActors('space').size).toBe(0)
      const other = f.operation({ actorIncarnationId: 'other' })
      const result = f.coordinator.ingest([collision, first, other], f.options)
      expect(result.rejected.map(entry => entry.code)).toEqual(['DOT_COLLISION', 'DOT_COLLISION'])
      expect(f.runtime.isolatedActors('space')).toEqual(new Set(['actor']))
      expect(f.runtime.findOperation(first.operationId)?.signingDigest).toBe(first.signingDigest)
      expect(f.coordinator.applyPending('space')).toMatchObject({
        appliedOperationIds: [other.operationId], deferredOperationIds: [first.operationId]
      })
    } finally { f.db.close() }
  })

  it('does not allow a second author to continue an existing actor sequence', () => {
    const f = fixture()
    try {
      f.coordinator.ingest([f.operation()], f.options)
      const report = f.coordinator.ingest([f.operation({ authorDeviceId: 'other', sequence: 2 })], f.options)
      expect(report.rejected[0]?.code).toBe('AUTH_FAILED')
      expect(f.state.getCoverage('space').received.ARTICLE_STATE?.actor).toBe(1)
    } finally { f.db.close() }
  })

  it('never treats a peer key registration as a Space membership grant', () => {
    const f = fixture(false)
    try {
      expect(f.coordinator.ingest([f.operation()], f.options).rejected[0]?.code).toBe('AUTH_FAILED')
      expect(f.state.getCoverage('space').received).toEqual({})
    } finally { f.db.close() }
  })

  it('retains actor ownership after its operation history has been compacted', () => {
    const f = fixture()
    try {
      f.coordinator.ingest([f.operation()], f.options)
      f.db.prepare('DELETE FROM sync_inbox_operation').run()
      f.db.prepare('DELETE FROM sync_operation_log').run()
      const report = f.coordinator.ingest([f.operation({ authorDeviceId: 'other', sequence: 2 })], f.options)
      expect(report.rejected[0]?.code).toBe('AUTH_FAILED')
      expect(f.db.prepare('SELECT author_device_id FROM sync_actor_author').get()).toMatchObject({ author_device_id: 'author' })
    } finally { f.db.close() }
  })
})
