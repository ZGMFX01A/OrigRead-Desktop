import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { applyMigrations } from '../database/migrations'
import { emptySyncCoverageVector, type SyncAuthProtocolObject } from '../../shared/sync-protocol'
import { SYNC_REPLICATION_LANES } from '../../shared/sync-runtime'
import { PAGED_SNAPSHOT_FORMAT, type SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import type { SyncPagedSnapshotTransfer } from './sync-paged-snapshot-transfer'
import { SyncPagedSessionSnapshots } from './sync-paged-session-snapshots'
import { SyncMemoryHub } from './sync-memory-session'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { SessionRecovery } from './sync-session-recovery'
import { SessionMaintenance } from './sync-session-maintenance'
import { maintenanceDue } from './sync-maintenance-schedule'
import { SessionScope, negotiate } from './sync-session-scope'
import { SessionInbox, pendingGenesis } from './sync-session-inbox'
import { confirmedBatch } from './sync-session-push'
import type { LegacySessionSnapshots } from './sync-session-legacy-snapshots'

/** 局部数据库真实保存收件箱和维护时钟，网络与快照执行器按契约注入。 */
function fixture() {
  const db = new DatabaseSync(':memory:')
  applyMigrations(db)
  const runtime = new SyncRuntimeRepository(db)
  const state = new SyncStateRepository(db)
  const session = new SyncMemoryHub().session('space', 'desktop')
  return { db, runtime, state, session }
}

/** 本机 preview、对外恢复变体和 GC 两个范围使用不同 ID，避免测试漏掉身份混用。 */
function snapshots({ session, runtime }: ReturnType<typeof fixture>) {
  const events: string[] = []
  const preview: SyncPagedSnapshotManifest = {
    snapshotBundleId: 'preview', coverage: { ARTICLE_STATE: { actor: 1 } }, formatVersion: PAGED_SNAPSHOT_FORMAT,
    sourceSnapshotBundleId: 'source', syncSpaceId: 'space', snapshotClass: 'WORKING', genesisBaselineId: 'genesis',
    crossDbCutId: 'cut', policyHash: 'policy', capturedAt: 1, lanes: [], requiredCoreShardIds: ['CORE_META', 'AUTH'],
    authStabilityCheckpoint: null, coverageCommitment: null, authorDeviceId: 'desktop', rootHash: 'root', authorSignature: 'sig'
  }
  const genesis = {
    pagedSnapshotStore: { lifecycle: { hold: vi.fn(() => 'lease'), release: vi.fn(), collect: vi.fn() } },
    runPagedAsync: vi.fn(async () => ({ snapshotBundleId: 'preview' })),
    exportPagedManifest: ({ snapshotBundleId }: { snapshotBundleId: string }) => ({ ...preview, snapshotBundleId }),
    pagedVariantId: () => 'recovery',
    promotePaged: ({ snapshotClass, selectedLanes }: { snapshotClass: string; selectedLanes: Set<string> }) =>
      snapshotClass === 'BOOTSTRAP_RECOVERY' ? 'recovery' : selectedLanes.has('AI_HISTORY') ? 'full' : 'core'
  } as unknown as DesktopGenesisSnapshotService
  const activateAfterTail = vi.fn()
  const installer = {
    verifyPaged: vi.fn(), installPagedAsync: vi.fn(async () => ({ snapshotBundleId: 'preview' })), activateAfterTail
  } as unknown as DesktopSnapshotInstallService
  const transfer = {
    push: async ({ manifest }: { manifest: SyncPagedSnapshotManifest }) => { events.push('commit:' + manifest.snapshotBundleId) },
    blobIndexes: (manifest: SyncPagedSnapshotManifest) => [
      { replicationLaneId: 'ARTICLE_STATE', blobReferenceIndexJson: manifest.snapshotBundleId }
    ]
  } as unknown as SyncPagedSnapshotTransfer
  const authorize = vi.fn()
  const paged = new SyncPagedSessionSnapshots({ runtime, genesis, installer, transfer, session, peer: 'phone', authorize, now: 1,
    fetchBlobs: vi.fn(), uploadBlobs: async index => { events.push('body:' + index.blobReferenceIndexJson) } })
  return { paged, installer, activateAfterTail, genesis, events, authorize }
}

/** 真实调度、两范围晋升与延迟正文队列，只替换外部执行器。 */
function maintenance(local: ReturnType<typeof fixture>, source: ReturnType<typeof snapshots>) {
  const { runtime } = local
  const { events, paged, genesis } = source
  const gc = { compact: vi.fn(), sweepUnreferencedBlobs: vi.fn() }
  gc.compact.mockImplementation((id: string) => { events.push('compact:' + id) })
  const service = new SessionMaintenance({ runtime, genesis, gc })
  const checkpoint = { objectType: 'AUTH_STABILITY_CHECKPOINT', authObjectId: 'proof' } as SyncAuthProtocolObject
  const ledger = vi.spyOn(runtime, 'listAuthObjects').mockReturnValue([checkpoint])
  const round = {
    space: 'space', now: 1, automatic: true, explicit: false, localAccountId: 1, supportsGc: true,
    lanes: new Set(SYNC_REPLICATION_LANES), channel: { kind: 'paged', snapshots: paged } as const,
    isOwner: () => true, moreWork: () => false, pushTail: vi.fn()
  }
  return { service, gc, ledger, round }
}

describe('会话回执与待处理依赖', () => {
  it.each([
    { acceptedOperationIds: ['a'], duplicateOperationIds: [] },
    { acceptedOperationIds: ['a', 'b'], duplicateOperationIds: ['extra'] },
    { acceptedOperationIds: ['a', 'b'], duplicateOperationIds: ['b'] },
    { acceptedOperationIds: ['a', 'a'], duplicateOperationIds: [] }
  ])('拒绝缺失、批外或重复回执：%o', ack => {
    expect(() => confirmedBatch(['a', 'b'], { ...ack, rejected: [], coverage: emptySyncCoverageVector() })).toThrow()
  })

  it('允许稀疏但完整的独立 ACK，不推算前缀', () => {
    const coverage = emptySyncCoverageVector()
    expect(confirmedBatch(['a', 'b'], {
      acceptedOperationIds: ['b'], duplicateOperationIds: ['a'], rejected: [], coverage
    })).toEqual(['b', 'a'])
    expect(coverage.received).toEqual({})
  })

  it.each(['{', '{"causalContextJson":"{"}', '{"causalContextJson":"[]"}',
    JSON.stringify({ causalContextJson: JSON.stringify({ observedGenesisBaselinesByLane: { LIBRARY: 'bad' } }) })
  ])('损坏的收件记录携带操作 ID 失败：%s', operationJson => {
    expect(() => pendingGenesis({ operationId: 'bad-id', operationJson })).toThrow('INVALID_OPERATION: invalid pending operation bad-id')
  })

  it('空向量不构成缺口，暂停域不触发恢复，启用后能发现第二页的未观察 Genesis', () => {
    const { db, runtime, state } = fixture()
    try {
      const insert = db.prepare(`INSERT INTO sync_inbox_operation(
        operation_id,sync_space_id,actor_incarnation_id,replication_lane_id,sequence,state,operation_json,received_at)
        VALUES(?,'space','actor','LIBRARY',?,'PENDING',?,1)`)
      insert.run('first', 1, JSON.stringify({ causalContextJson: '{}' }))
      insert.run('second', 2, JSON.stringify({ causalContextJson: JSON.stringify({
        observedGenesisBaselinesByLane: { AI_HISTORY: ['unseen'] }
      }) }))
      const inbox = new SessionInbox({ snapshots: runtime.snapshots, state, apply: { applyPending: vi.fn() }, progress: { applied: vi.fn() } },
        { space: 'space', now: 1, limits: { maxOperations: 1, maxBatches: 1, maxBlobChunkBytes: 1 } })
      expect(inbox.hasMissingGenesis({ AI_HISTORY: 'PAUSED' })).toBe(false)
      expect(inbox.hasMissingGenesis({})).toBe(true)
    } finally { db.close() }
  })
})

describe('分页安装和稳定发布', () => {
  it.each([true, false])('无远端清单时始终激活本机 preview，retained 足够：%s', async retained => {
    const local = fixture()
    const { db, runtime, state, session } = local
    const { paged, installer, activateAfterTail, events } = snapshots(local)
    try {
      session.getLatestPagedSnapshot = vi.fn(async () => null)
      const contract = await negotiate(session, { resolvePeerKey: () => null },
        { space: 'space', deviceId: () => 'desktop', policy: {} })
      const vector = await session.getRemoteStateVector()
      if (retained) vector.coverage.retained = { ARTICLE_STATE: { actor: 1 } }
      vi.spyOn(session, 'getRemoteStateVector').mockResolvedValue(vector)
      const scope = await SessionScope.read(session, contract)
      const accept = vi.fn(async () => ({ authObjectId: 'proof' } as SyncAuthProtocolObject))
      const commit = vi.spyOn(session, 'acceptRecoverySnapshot')
      const recovery = new SessionRecovery({ runtime, state, scope, installer, channel: { kind: 'paged', snapshots: paged },
        auth: { isOwner: () => true, accept }, push: vi.fn(), report: vi.fn() },
        { localAccountId: 1, space: 'space', now: 1 })
      await recovery.baseline()
      expect(activateAfterTail).not.toHaveBeenCalled()
      expect(events).toEqual([retained ? 'commit:preview' : 'commit:recovery'])
      if (retained) expect(accept).not.toHaveBeenCalled()
      else expect(commit).toHaveBeenCalledWith('recovery', { authObjectId: 'proof' })
      await recovery.activate()
      expect(activateAfterTail).toHaveBeenCalledWith(1, {
        syncSpaceId: 'space', snapshotBundleId: 'preview', rootHash: 'root', installedLanes: [], authorDeviceId: 'desktop'
      }, { now: 1, pausedLanes: [], authorize: expect.any(Function) })
    } finally { paged.close(); db.close() }
  })

  it('GC 新入队的两个范围正文都在压缩之前发送，且同日不重复发布', async () => {
    const local = fixture()
    const source = snapshots(local)
    try {
      const { service, round } = maintenance(local, source)
      await source.paged.flushLazyBlobs()
      await Promise.all([service.finish(round), service.finish(round)])
      expect(source.events).toEqual(['commit:core', 'commit:full', 'body:core', 'body:full', 'compact:full'])
      expect(maintenanceDue(local.db, round.space, round.now)).toBe(false)
    } finally { source.paged.close(); local.db.close() }
  })

  it('延迟正文前撤销授权会终止压缩且不占用当日发布机会', async () => {
    const local = fixture()
    const source = snapshots(local)
    try {
      const { service, gc, round } = maintenance(local, source)
      source.authorize.mockImplementation(() => {
        if (source.events.includes('commit:full')) throw new Error('AUTH_REVOKED')
      })
      await expect(service.finish(round)).rejects.toThrow('AUTH_REVOKED')
      expect(gc.compact).not.toHaveBeenCalled()
      expect(maintenanceDue(local.db, round.space, round.now)).toBe(true)
    } finally { source.paged.close(); local.db.close() }
  })

  it('非 OWNER 或缺少稳定证明不生成快照、不占用发布机会', async () => {
    const local = fixture()
    const source = snapshots(local)
    try {
      const { service, ledger, round } = maintenance(local, source)
      expect(await service.finish({ ...round, isOwner: () => false })).toBe('AUTH_STABILITY_PENDING')
      ledger.mockReturnValue([])
      expect(await service.finish(round)).toBe('AUTH_STABILITY_PENDING')
      expect(source.genesis.runPagedAsync).not.toHaveBeenCalled()
      expect(maintenanceDue(local.db, round.space, round.now)).toBe(true)
    } finally { source.paged.close(); local.db.close() }
  })

  it('单包完整范围晋升失败不得压缩或掩盖异常，同日再次请求仍可发布', async () => {
    const local = fixture()
    const source = snapshots(local)
    try {
      const { service, gc, round } = maintenance(local, source)
      const promote = vi.fn().mockReturnValueOnce('core').mockImplementationOnce(() => { throw new Error('promotion failed') })
        .mockReturnValueOnce('core').mockReturnValueOnce('full')
      source.genesis.run = vi.fn().mockReturnValue({ snapshotBundleId: 'working' })
      source.genesis.promoteLegacy = promote
      const legacy = { push: vi.fn(async (id: string) => id) } as unknown as LegacySessionSnapshots
      const request = { ...round, channel: { kind: 'legacy', snapshots: legacy } as const }
      await expect(service.finish(request)).rejects.toThrow('promotion failed')
      expect(gc.compact).not.toHaveBeenCalled()
      expect(maintenanceDue(local.db, round.space, round.now)).toBe(true)
      await service.finish(request)
      expect(gc.compact).toHaveBeenCalledWith('full', round.now)
    } finally { source.paged.close(); local.db.close() }
  })
})
