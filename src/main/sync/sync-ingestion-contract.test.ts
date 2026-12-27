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
import { canonicalJsonValue, operationId, operationSigningDigest, operationSigningMaterial, sha256Hex } from './sync-operation-canonicalizer'
import { operationRecordFromWire } from './sync-operation-wire'
import { makeAuth } from './server/server-auth-fixture'
import { DesktopAuthLedgerService } from './sync-auth-ledger'
import { DesktopSyncBusinessApplier } from './desktop-sync-business-applier'
import { DesktopAiHistoryApplier } from './desktop-ai-history-applier'
import { SyncIdentityRepository } from './sync-identity-repository'
import { SyncSnapshotBodies } from './sync-snapshot-bodies'
import { stageInstalledSnapshot } from './sync-snapshot-install-journal'
import { DesktopSyncBlobStateService } from './sync-blob-state'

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
    row.operationId = operationId(row)
    row.payloadHash = sha256Hex(row.payloadJson)
    row.signingDigest = operationSigningDigest(row)
    row.authorSignature = keys.signBase64(row.authorDeviceId, operationSigningMaterial(row))
    return toSyncOperationEnvelope(row)
  }
  const options = { resolvePeerKey: state.findPeer.bind(state) }
  return { db, runtime, state, coordinator, applied, operation, options, ledger, keys, owner }
}

/** 旧 Android 入组将整行包在 fields 内，因果向量观察上一条 Dot，但未声明显式依赖。 */
function legacyJoin(lane: 'LIBRARY' | 'AI_HISTORY') {
  const f = fixture()
  const { db, state, runtime } = f
  const identities = new SyncIdentityRepository(db)
  const ai = new DesktopAiHistoryApplier({
    database: db, state, runtime, identities, blobs: new DesktopSyncBlobStateService(db)
  }, new SyncSnapshotBodies(db, undefined))
  const receiver = new SyncApplyCoordinator(runtime, state, new DesktopSyncBusinessApplier(db, state, { ai }))
  runtime.upsertBinding({ localAccountId: 1, syncSpaceId: 'space', lifecycleState: 'ACTIVE',
    genesisSessionId: null, createdAt: 1, updatedAt: 1 })
  // 保留首条之前的空观察以及后续操作的原始作者前缀。
  const sign = (sequence: number, entity: { type: string; id: string; fields: Record<string, unknown> }, dependencies = '[]') =>
    f.operation({
      replicationLaneId: lane, sequence, logicalClock: sequence, operationType: 'UPSERT',
      entityType: entity.type, entitySyncId: entity.id, payloadJson: canonicalJsonValue({ fields: entity.fields }),
      dependencyDotsJson: dependencies, causalContextJson: canonicalJsonValue({ schemaVersion: 1, lanes: sequence === 1 ? [] :
        [{ replicationLaneId: lane, actors: [{ actorIncarnationId: 'actor', prefix: sequence - 1 }] }] })
    })
  // fixture 已有根和两份成员授权，随后才签发 OWNER 的真实稳定证明。
  const stabilize = (through: number) => f.ledger.append('space', [makeAuth(f.keys, {
    ...f.owner, objectType: 'AUTH_STABILITY_CHECKPOINT', authSequence: f.runtime.listAuthObjects('space').length,
    payload: { acceptedPrefixByActorLane: { [lane]: { actor: through } } }
  })])
  return { ...f, receiver, identities, sign, stabilize }
}

describe('旧入组日志', () => {
  it('单个父组跨越默认投影页时仍一次提交完整连续段', () => {
    const f = legacyJoin('LIBRARY')
    try {
      // 超过默认一页，确保不靠增大收件或投影批量处理反序。
      const feedCount = 120
      const feeds = Array.from({ length: feedCount }, (_, i) => f.sign(i + 1, {
        type: 'feed', id: 'feed-' + i, fields: { groupSyncId: 'g', sourceType: 'rss', url: 'https://example.org/feed/' + i }
      }))
      const group = f.sign(feeds.length + 1, { type: 'group', id: 'g', fields: { name: '批量' } })
      const rows = [...feeds, group]
      const ids = rows.map(op => op.operationId)
      expect(f.receiver.ingest(rows, f.options).acceptedOperationIds).toEqual(ids)
      f.stabilize(group.sequence)
      expect(f.receiver.applyPending('space').appliedOperationIds).toEqual(ids)
      const mapping = f.identities.findBySyncId('space', 'group', 'g')!
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM feeds WHERE group_id=?').get(mapping.localId)).toEqual({ n: feedCount })
      expect(f.state.getCoverage('space').applied.LIBRARY?.actor).toBe(rows.length)
    } finally { f.db.close() }
  })

  it('缺少指定父代次时不能使用下一代同名分组', () => {
    const f = legacyJoin('LIBRARY')
    try {
      const feed = f.sign(1, { type: 'feed', id: 'f', fields: { groupSyncId: 'g', groupGeneration: 0, sourceType: 'rss' } })
      const group = f.operation({ replicationLaneId: 'LIBRARY', sequence: 2, operationType: 'UPSERT', entityType: 'group',
        entitySyncId: 'g', entityGeneration: 1, payloadJson: '{"fields":{"name":"g"}}' })
      expect(f.receiver.ingest([feed, group], f.options).acceptedOperationIds).toEqual([feed.operationId, group.operationId])
      f.stabilize(group.sequence)
      expect(f.receiver.applyPending('space').deferredOperationIds).toEqual([feed.operationId, group.operationId])
      expect(f.identities.findBySyncId('space', 'group', 'g')).toBeNull()
      expect(f.state.processedPrefix('space', 'LIBRARY', 'actor')).toBe(0)
    } finally { f.db.close() }
  })

  it('跨页补齐两条反序订阅，缺口和未稳定父组均不能提前提交', () => {
    const f = legacyJoin('LIBRARY')
    try {
      const first = f.sign(1, { type: 'feed', id: 'a',
        fields: { name: 'a', groupSyncId: 'y', sourceType: 'rss', url: 'https://example.org/a' } })
      const second = f.sign(2, { type: 'feed', id: 'b',
        fields: { name: 'b', groupSyncId: 'x', sourceType: 'rss', url: 'https://example.org/b' } })
      const x = f.sign(3, { type: 'group', id: 'x', fields: { name: 'x' } })
      const y = f.sign(4, { type: 'group', id: 'y', fields: { name: 'y' } })
      const rows = [first, second, x, y]
      const ids = rows.map(op => op.operationId)
      expect(f.receiver.ingest([first, x, y], f.options).acceptedOperationIds).toEqual([ids[0], ids[2], ids[3]])
      f.stabilize(first.sequence)
      expect(f.receiver.applyPending('space').appliedOperationIds).toEqual([])
      expect(f.state.findInbox(first.operationId)?.lastError).toBe('Waiting for group y')
      expect(f.receiver.ingest([second], f.options).acceptedOperationIds).toEqual([second.operationId])
      expect(f.receiver.applyPending('space').appliedOperationIds).toEqual([])
      expect(f.state.processedPrefix('space', 'LIBRARY', 'actor')).toBe(0)
      expect(f.identities.findBySyncId('space', 'group', 'x')).toBeNull()
      f.stabilize(y.sequence)
      const projected = f.receiver.applyPending('space', { limit: 1 })
      expect(projected, f.state.findInbox(first.operationId)?.lastError ?? '').toMatchObject({
        appliedOperationIds: ids, deferredOperationIds: [], failedOperationIds: []
      })
      expect(f.db.prepare(`SELECT f.name,g.name AS parent FROM feeds f JOIN groups g ON g.id=f.group_id
        WHERE f.url IN (?,?) ORDER BY f.name`).all('https://example.org/a', 'https://example.org/b'))
        .toEqual([{ name: 'a', parent: 'y' }, { name: 'b', parent: 'x' }])
      expect(f.state.getCoverage('space').applied.LIBRARY?.actor).toBe(rows.length)
      for (const op of rows) expect(f.runtime.findOperation(op.operationId)?.authorSignature).toBe(op.authorSignature)
      expect(f.receiver.ingest(rows, f.options).duplicateOperationIds).toEqual(ids)
      expect(f.receiver.applyPending('space').appliedOperationIds).toEqual([])
    } finally { f.db.close() }
  })

  it('第二条订阅违反真实 URL 唯一约束时回滚整段及前缀', () => {
    const f = legacyJoin('LIBRARY')
    try {
      const fields = { groupSyncId: 'g', sourceType: 'rss', url: 'https://example.org/same' }
      const first = f.sign(1, { type: 'feed', id: 'a', fields })
      const second = f.sign(2, { type: 'feed', id: 'b', fields })
      const group = f.sign(3, { type: 'group', id: 'g', fields: { name: 'g' } })
      const rows = [first, second, group]
      expect(f.receiver.ingest(rows, f.options).acceptedOperationIds).toEqual(rows.map(row => row.operationId))
      f.stabilize(group.sequence)
      expect(f.receiver.applyPending('space').failedOperationIds).toEqual([first.operationId])
      expect(f.state.findInbox(first.operationId)?.lastError).toContain('UNIQUE constraint failed')
      expect(f.identities.findBySyncId('space', 'group', 'g')).toBeNull()
      expect(f.db.prepare('SELECT id FROM feeds WHERE url=?').all(fields.url)).toEqual([])
      expect(f.state.processedPrefix('space', 'LIBRARY', 'actor')).toBe(0)
      for (const row of rows) expect(f.state.findInboxState(row.operationId)).toBe('PENDING')
    } finally { f.db.close() }
  })

  it('父组的外部显式依赖没有满足时不物化任何业务行', () => {
    const f = legacyJoin('LIBRARY')
    try {
      const feed = f.sign(1, { type: 'feed', id: 'f', fields: { groupSyncId: 'g', sourceType: 'rss' } })
      const group = f.sign(2, { type: 'group', id: 'g', fields: { name: 'g' } },
        JSON.stringify([{ actorIncarnationId: 'unknown', replicationLaneId: 'LIBRARY', sequence: 1 }]))
      expect(f.receiver.ingest([feed, group], f.options).acceptedOperationIds).toEqual([feed.operationId, group.operationId])
      f.stabilize(group.sequence)
      expect(f.receiver.applyPending('space').deferredOperationIds).toEqual([feed.operationId, group.operationId])
      expect(f.identities.findBySyncId('space', 'group', 'g')).toBeNull()
      expect(f.state.processedPrefix('space', 'LIBRARY', 'actor')).toBe(0)
    } finally { f.db.close() }
  })

  it('反序上下文等待会话和消息，旧包装关系保留 UPSERT 原件', () => {
    const f = legacyJoin('AI_HISTORY')
    try {
      const context = f.sign(1, { type: 'context_ref', id: 'r',
        fields: { conversationSyncId: 'c', assistantMessageSyncId: 'm', contentSnapshot: '上下文' } })
      const chat = f.sign(2, { type: 'conversation', id: 'c', fields: { title: '会话' } })
      const link = f.sign(3, { type: 'conversation_article', id: 'l',
        fields: { conversationSyncId: 'c', articleSyncId: 'a', originalContent: '附件' } })
      const message = f.sign(4, { type: 'message', id: 'm', fields: { conversationSyncId: 'c', content: '回答' } })
      const rows = [context, chat, link, message]
      const ids = rows.map(op => op.operationId)
      expect(f.receiver.ingest(rows, f.options).acceptedOperationIds).toEqual(ids)
      f.stabilize(message.sequence)
      // 跨域文章未到时，Chat 的父行、子行和前缀必须一起回滚。
      expect(f.receiver.applyPending('space').deferredOperationIds).toEqual(ids)
      expect(f.identities.findBySyncId('space', 'conversation', 'c')).toBeNull()
      expect(f.state.processedPrefix('space', 'AI_HISTORY', 'actor')).toBe(0)
      f.identities.insertMapping({ syncSpaceId: 'space', entityType: 'article', localId: 'article', syncId: 'a',
        canonicalKey: null, generation: 0, createdAt: 1, updatedAt: 1 })
      expect(f.receiver.applyPending('space').appliedOperationIds).toEqual(ids)
      expect(f.db.prepare(`SELECT r.content_snapshot,m.content,c.title FROM llm_context_refs r
        JOIN llm_messages m ON m.id=r.assistant_message_id JOIN llm_conversations c ON c.id=m.conversation_id`).get())
        .toEqual({ content_snapshot: '上下文', content: '回答', title: '会话' })
      expect(f.db.prepare('SELECT original_content FROM llm_conversation_articles').get()).toEqual({ original_content: '附件' })
      expect(f.runtime.findOperation(link.operationId)).toMatchObject({ operationType: 'UPSERT', authorSignature: link.authorSignature })
      expect(f.state.getCoverage('space').applied.AI_HISTORY?.actor).toBe(rows.length)
    } finally { f.db.close() }
  })
})

describe('R10 durable receive boundary', () => {
  it.each([
    { lifecycle: 'STAGING', installedLane: 'ARTICLE_STATE', projected: 2 },
    { lifecycle: 'ACTIVE', installedLane: 'ARTICLE_STATE', projected: 0 },
    { lifecycle: 'STAGING', installedLane: 'LIBRARY', projected: 0 }
  ])('$lifecycle 安装 $installedLane 后仅补投影已安装域的快照范围内待决行', ({ lifecycle, installedLane, projected }) => {
    const f = fixture()
    try {
      const binding = { localAccountId: 1, syncSpaceId: 'space', lifecycleState: 'ACTIVE' as const,
        genesisSessionId: null, createdAt: 1, updatedAt: 1 }
      const rows = [1, 2, 3].map(sequence => f.operation({ sequence }))
      const ids = rows.map(row => row.operationId)
      expect(f.coordinator.ingest(rows, f.options).acceptedOperationIds).toEqual(ids)
      // 旧游标已到 3，新快照只覆盖 1、2，第三行不能凭旧游标获得补投影资格。
      f.state.rebaseSnapshotCoverage('space', { ARTICLE_STATE: { actor: 3 } })
      expect(f.state.processedPrefix('space', 'ARTICLE_STATE', 'actor')).toBe(3)
      f.state.rebaseSnapshotCoverage('space', { ARTICLE_STATE: { actor: 2 } })
      stageInstalledSnapshot(f.runtime, binding, {
        syncSpaceId: 'space', snapshotBundleId: 'snapshot', rootHash: 'root', installedLanes: [installedLane], now: 1
      })
      if (lifecycle === 'ACTIVE') f.runtime.upsertBinding(binding)

      expect(f.coordinator.applyPending('space')).toMatchObject({
        appliedOperationIds: ids.slice(0, projected), deferredOperationIds: ids.slice(projected), failedOperationIds: []
      })
      expect(f.applied).toEqual(ids.slice(0, projected))
      for (const id of ids.slice(projected)) expect(f.state.findInboxState(id)).toBe('PENDING')
    } finally { f.db.close() }
  })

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
