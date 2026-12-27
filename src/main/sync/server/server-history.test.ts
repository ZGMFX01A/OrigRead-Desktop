import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SyncSnapshotBundleWire } from '../../../shared/sync-protocol'
import { MemorySecretStore } from '../../security/secret-store'
import { ownerRecoverySigningMaterial } from '../sync-auth-wire'
import { DesktopSyncDeviceSigningKeyStore } from '../sync-device-signing-key-store'
import { SyncHttpEndpointSession } from '../sync-http-session'
import { snapshotCoverageCommitment, snapshotRootHash, snapshotShardContentHash, snapshotSigningMaterial } from '../sync-snapshot-wire'
import { makeAuth, makeOperation } from './server-auth-fixture'
import { ServerAuthLedger } from './server-auth-ledger'
import { SyncServerHttp } from './sync-server-http'
import { SYNC_SERVER_CAPABILITIES } from './sync-server-store'

/** 本组使用真实 OWNER 签名的 HTTP 请求及独立的 SQLite 连接。 */
const owner = { syncSpaceId: 'space-auth', authorDeviceId: 'owner', ownerDeviceId: 'owner', authEpoch: 0 }
/** 恢复前缀包含 1 至 3；服务端只有第 1、3、4 条实际日志。 */
const baseline = { ARTICLE_STATE: { writer: 3 } }
/** 读取整段基线及其后一条增量。 */
const range = { actorIncarnationId: 'writer', replicationLaneId: 'ARTICLE_STATE', fromSequence: 1, toSequence: 4 }

let server: SyncServerHttp
let session: SyncHttpEndpointSession
let keys: DesktopSyncDeviceSigningKeyStore

beforeEach(async () => {
  keys = new DesktopSyncDeviceSigningKeyStore(new MemorySecretStore())
  server = new SyncServerHttp({ databasePath: ':memory:', port: 0 })
  server.store.initializeSpace(makeAuth(keys, { ...owner, objectType: 'SPACE_ROOT', payload: {} }))
  const { port } = await server.listen()
  session = new SyncHttpEndpointSession({ syncSpaceId: owner.syncSpaceId, deviceId: owner.authorDeviceId,
    signer: material => keys.signBase64(owner.authorDeviceId, material), baseUrl: 'http://127.0.0.1:' + port })
})

afterEach(async () => {
  await session.close()
  await server.close()
})

/** 快照内容、覆盖承诺、检查点均按 v1 正式规则签名。 */
function recovery() {
  const snapshotBundleId = 'restore'
  const checkpoint = makeAuth(keys, { ...owner, authSequence: 1, objectType: 'AUTH_STABILITY_CHECKPOINT',
    payload: { acceptedPrefixByActorLane: baseline, acceptedSnapshotBundleId: snapshotBundleId } })
  const shard = { replicationLaneId: 'ARTICLE_STATE', contentHash: '', frontierJson: JSON.stringify(baseline.ARTICLE_STATE),
    entityStateJson: '{}', fieldVersionStateJson: '{}', causalMetadataJson: '{}', genesisCoverageJson: '{}',
    deletionGenerationSummaryJson: '{}' }
  const manifest: SyncSnapshotBundleWire = {
    snapshotBundleId, syncSpaceId: owner.syncSpaceId, authorDeviceId: owner.authorDeviceId, snapshotClass: 'BOOTSTRAP_RECOVERY',
    genesisBaselineId: null, policyHash: 'policy', capturedAt: 1, rootHash: '', coverage: baseline,
    authStabilityCheckpoint: checkpoint.authObjectId, coverageCommitment: snapshotCoverageCommitment(baseline),
    shards: [{ ...shard, contentHash: snapshotShardContentHash(shard) }]
  }
  const unsigned = { ...manifest, rootHash: snapshotRootHash(manifest) }
  const snapshot = { ...unsigned, authorSignature: keys.signBase64(owner.authorDeviceId, snapshotSigningMaterial(unsigned)) }
  return { snapshot, checkpoint }
}

/** 同一签名者可拥有多个 actor，分别用于构造满页和存在缺口的区间。 */
function operation(actor: string, sequence: number) {
  return makeOperation(keys, { actor, sequence, deviceId: owner.authorDeviceId, authEpoch: owner.authEpoch })
}

it('requires the accepted baseline for leading, interior and trailing holes, but never checks beyond the page limit', async () => {
  const { snapshot, checkpoint } = recovery()
  await session.pushAuthObjects([checkpoint])
  await session.pushSnapshot(snapshot)
  expect(await session.getLatestSnapshot()).toBeNull()
  const limit = SYNC_SERVER_CAPABILITIES.maxOperationBatch
  const filler = Array.from({ length: limit }, (_, index) => operation('filler', index + 1))
  await session.pushOperations(filler)
  await session.pushOperations([1, 3, 4].map(sequence => operation('writer', sequence)))
  expect((await session.requestOperations([range])).operations.map(op => op.sequence)).toEqual([1, 3, 4])
  await session.acceptRecoverySnapshot(snapshot.snapshotBundleId, checkpoint)
  expect(await session.getLatestSnapshot()).toEqual(snapshot)
  const { coverage } = await session.getRemoteStateVector()
  expect(coverage.received.ARTICLE_STATE?.writer).toBe(1)
  expect(coverage.retained.ARTICLE_STATE?.writer).toBe(4)
  expect(coverage.snapshot).toEqual(baseline)
  const first = { ...range, actorIncarnationId: 'filler', toSequence: limit }
  const hole = { ...range, fromSequence: 2 }
  expect((await session.requestOperations([first, hole])).operations).toHaveLength(limit)
  expect((await session.requestOperations([{ ...first, fromSequence: 2 }, range])).operations).toHaveLength(limit)
  await expect(session.requestOperations([{ ...first, fromSequence: 2 }, hole])).rejects.toThrow(/409.*BASELINE_REQUIRED/)
  await expect(session.requestOperations([range])).rejects.toThrow(/409.*BASELINE_REQUIRED/)
  await expect(session.requestOperations([{ ...range, toSequence: 2 }])).rejects.toThrow(/409.*BASELINE_REQUIRED/)
  expect((await session.requestOperations([{ ...range, fromSequence: 4 }])).operations.map(op => op.sequence)).toEqual([4])
})

it('returns a storage failure and rolls back the manifest if the state write aborts', async () => {
  const { snapshot, checkpoint } = recovery()
  await session.pushAuthObjects([checkpoint])
  const db = server.store.database
  db.exec(`CREATE TEMP TRIGGER abort_state BEFORE INSERT ON sync_server_snapshot_state
    BEGIN SELECT RAISE(ROLLBACK, 'injected state failure'); END`)
  const diagnostics = vi.spyOn(console, 'error')
  try {
    await expect(session.pushSnapshot(snapshot)).rejects.toThrow(/500.*INTERNAL_ERROR.*Sync storage failure/)
    expect(diagnostics).toHaveBeenCalledWith('Sync database request failed', expect.objectContaining({ message: 'injected state failure' }))
    expect(db.isTransaction).toBe(false)
    expect(db.prepare('SELECT * FROM sync_server_snapshots').get()).toBeUndefined()
  } finally { diagnostics.mockRestore() }
  db.exec('DROP TRIGGER abort_state')
  await session.pushSnapshot(snapshot)
  await session.acceptRecoverySnapshot(snapshot.snapshotBundleId, checkpoint)
  expect(await session.getLatestSnapshot()).toEqual(snapshot)
})

it('commits a grant and owner recovery atomically and reads ordered history once per append', () => {
  const target = 'phone'
  const publicKeySpkiBase64 = keys.publicKeySpkiBase64(target)
  const grant = makeAuth(keys, { ...owner, objectType: 'MEMBER_GRANT', targetDeviceId: target, payload: { publicKeySpkiBase64 } })
  const material = ownerRecoverySigningMaterial({
    syncSpaceId: owner.syncSpaceId, authEpoch: 1, targetDeviceId: target,
    previousEpochFinalAcceptedPrefixByActorLane: {}
  })
  const recover = (signer: string) => makeAuth(keys, { ...owner, objectType: 'OWNER_RECOVERY', targetDeviceId: target,
    ownerDeviceId: target, authorDeviceId: target, authEpoch: 1, authSequence: 0,
    payload: { publicKeySpkiBase64, recoveryProof: keys.signBase64(signer, material) } })
  const { store } = server
  expect(() => store.appendAuthObjects(owner.syncSpaceId, [grant, recover(target)])).toThrow(/Invalid OWNER_RECOVERY/)
  expect(store.findMember(owner.syncSpaceId, target)).toBeNull()
  const history = vi.spyOn(ServerAuthLedger.prototype, 'authLedger')
  try {
    const transition = recover(owner.authorDeviceId)
    const receipt = store.appendAuthObjects(owner.syncSpaceId, [transition, grant, grant])
    expect(history).toHaveBeenCalledTimes(1)
    expect(receipt.ownerDeviceId).toBe(target)
    expect(receipt.objects.slice(1)).toEqual([grant, transition])
    expect(receipt).toEqual(store.authLedger(owner.syncSpaceId))
  } finally { history.mockRestore() }
})

it('merges signed coverage per device and kind without advancing the server log', async () => {
  await session.acknowledgeReceived(baseline)
  await session.acknowledgeReceived({ ARTICLE_STATE: { writer: 1, other: 2 } })
  await session.reportAppliedCoverage({ ARTICLE_STATE: { writer: 1 } })
  await session.reportRetainedCoverage({ ARTICLE_STATE: { writer: 2 } })
  const rows = server.store.database.prepare(`SELECT coverage_kind,coverage_json FROM sync_server_peer_coverage
    WHERE sync_space_id=? AND device_id=? ORDER BY coverage_kind`).all(owner.syncSpaceId, owner.authorDeviceId)
  expect(rows.map(row => [row.coverage_kind, JSON.parse(String(row.coverage_json))])).toEqual([
    ['applied', { ARTICLE_STATE: { writer: 1 } }],
    ['received', { ARTICLE_STATE: { writer: 3, other: 2 } }],
    ['retained', { ARTICLE_STATE: { writer: 2 } }]
  ])
  expect((await session.getRemoteStateVector()).coverage.retained).toEqual({})
})
