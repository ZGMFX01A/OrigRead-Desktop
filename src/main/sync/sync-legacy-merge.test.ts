import { legacyTombstones } from './sync-legacy-install-codec'
import { expect, it } from 'vitest'
import type { SyncSnapshotShardWire } from '../../shared/sync-protocol'
import { mergeLegacyFields } from './sync-legacy-merge-fields'
import { aliasMembers, forwardingDeletions, mergeBlobIndexes, mergeSummaries } from './sync-legacy-merge-metadata'
import { deletionSummary } from './sync-legacy-genesis-shards'
import { SyncVersionToken } from './sync-version-token'

/** 直接覆盖旧版单包的两种字段形态；完整验签路径另由 session 持久化用例覆盖。 */
function shard(replicationLaneId: string, entities: unknown[], fields: unknown = []): SyncSnapshotShardWire {
  return { replicationLaneId, entityStateJson: JSON.stringify({ entities }), fieldVersionStateJson: JSON.stringify(fields),
    frontierJson: '[]', causalMetadataJson: '{}', genesisCoverageJson: '[]', contentHash: '',
    deletionGenerationSummaryJson: '{}', generationSummaryJson: '{}', deletionSummaryJson: '[]' }
}

const scope = { space: 'space', now: 1, deleted: [], localBaselineId: 'local', targetBaselineId: 'remote' }

it('旧父键的操作参与同一寄存器裁决，另一作者的父代次不能被沿用', () => {
  const feed = { entityType: 'feed', entitySyncId: 'f', generation: 0 }
  const local = shard('LIBRARY', [{ ...feed, fields: { groupSyncId: 'gone', groupGeneration: 5, name: 'L' } }])
  const writer = SyncVersionToken.operation('writer', 'LIBRARY', 1)
  const target = shard('LIBRARY', [{ ...feed, fields: { groupId: 'new', title: 'T' } }],
    { 'feed:f': { groupId: writer, title: writer } })
  const result = mergeLegacyFields({ ...scope, local, target, lane: 'LIBRARY' })
  expect(result.entities[0]!.fields).toEqual({ groupSyncId: 'new', groupGeneration: null, name: 'T' })
  expect(result.fieldVersions.filter(row => row.versionToken === writer).map(row => row.fieldId)).toEqual(['groupId', 'title'])
})

it('无行别名共享的显示收藏值不补成新身份的永久版本', () => {
  const core = { ...shard('CORE_META', []), causalMetadataJson: JSON.stringify({ aliasEdges: [
    { targetEntityType: 'article', leftSyncId: 'x', leftGeneration: 0, rightSyncId: 'y', rightGeneration: 0 }
  ] }) }
  const local = shard('ARTICLE_STATE', [])
  const entities = ['x', 'y'].map(entitySyncId => ({ entityType: 'article', entitySyncId, generation: 0,
    fields: { isStarred: true, isUnread: false } }))
  const target = shard('ARTICLE_STATE', entities, {
    'article:x': { isStarred: SyncVersionToken.operation('a', 'ARTICLE_STATE', 1) },
    'article:y': { isUnread: SyncVersionToken.operation('b', 'ARTICLE_STATE', 1) }
  })
  const result = mergeLegacyFields({ ...scope, lane: 'ARTICLE_STATE', local, target,
    aliases: { local: new Set(), target: aliasMembers(core) } })
  expect(result.fieldVersions.map(row => [row.entitySyncId, row.fieldId])).toEqual([['x', 'isStarred'], ['y', 'isUnread']])
})

it('正文引用仅保留胜者，声明的正文没有引用时拒绝签发', () => {
  function side(hash: string, sequence: number) {
    const entity = { entityType: 'article', entitySyncId: 'x', generation: 0, fields: { fullContentHash: hash } }
    const input = shard('ARTICLE_STATE', [entity], {
      'article:x': { fullContentHtml: SyncVersionToken.operation('author', 'ARTICLE_STATE', sequence) }
    })
    return { ...input, blobManifestIndexJson: JSON.stringify([{ hash, referenceCount: 3 }]),
      blobReferenceIndexJson: JSON.stringify([{ replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article',
        ownerEntitySyncId: 'x', ownerEntityGeneration: 0, referenceKind: 'article_full_content', hash }]) }
  }
  const local = side('previous', 1), target = side('current', 2)
  const { entities } = mergeLegacyFields({ ...scope, local, target, lane: 'ARTICLE_STATE' })
  const output = mergeBlobIndexes({ local, target }, entities)
  expect(JSON.parse(output.blobManifestIndexJson)).toEqual([{ hash: 'current', referenceCount: 1 }])
  expect(JSON.parse(output.blobReferenceIndexJson)).toEqual(JSON.parse(target.blobReferenceIndexJson))
  expect(() => mergeBlobIndexes({ local, target: { ...target, blobReferenceIndexJson: '[]' } }, entities))
    .toThrow('no matching Blob reference')
})

it('复活摘要不能抬高旧墓碑的解释代次，重新合并仍不能派生删除', () => {
  const empty = shard('LIBRARY', [])
  const old = { ...empty, generationSummaryJson: '{"feed:f":1}',
    deletionSummaryJson: '[{"entityType":"feed","entitySyncId":"f","versionToken":"prior"}]' }
  const revived = { ...empty, generationSummaryJson: '{"feed:f":2}' }
  const first = mergeSummaries(old, revived, 1)
  const rows = forwardingDeletions(first.deleted, first.unproven)
  const wire = { ...empty, ...deletionSummary(rows, Object.fromEntries(first.generations)) }
  const second = mergeSummaries(wire, empty, 2)
  expect(second.witnesses).toEqual([])
  expect(second.deleted[0]?.generation).toBe(1)
})

it('旧摘要用裸 ID 指明第 3 代时保留该代次，同代优先转发真实删除证据', () => {
  const original = shard('LIBRARY', [])
  const unproven = { ...original, generationSummaryJson: '{"f":3}',
    deletionSummaryJson: '[{"entityType":"feed","entitySyncId":"f"}]' }
  const real = { ...original,
    deletionSummaryJson: '[{"entityType":"feed","entitySyncId":"f","generation":3,"versionToken":"OPERATION_V1|proof"}]' }
  const inferred = mergeSummaries(unproven, original, 1)
  expect(inferred.deleted[0]?.generation).toBe(3)
  const combined = mergeSummaries(unproven, real, 1)
  expect(forwardingDeletions(combined.deleted, combined.unproven)).toMatchObject([{ generation: 3, versionToken: 'OPERATION_V1|proof' }])
})

it('旧格式未携带正文值时，不得用正文令牌推导出一次清空', () => {
  const local = shard('ARTICLE_STATE', [])
  const target = { ...local, entityStateJson: '{"articles":[{"syncId":"x","feedSyncId":"f"}]}',
    fieldVersionStateJson: JSON.stringify({ 'article:x': { fullContentHtml: SyncVersionToken.operation('peer', 'ARTICLE_STATE', 2) } }) }
  expect(() => mergeLegacyFields({ ...scope, local, target, lane: 'ARTICLE_STATE' })).toThrow('no matching field value')
})

it('AUTH 分片的跨域墓碑在合并时也不能重新签发', () => {
  const empty = shard('AUTH', [])
  const target = { ...empty, deletionGenerationSummaryJson: '{"deleted":[{"entityType":"article","entitySyncId":"x"}]}' }
  expect(() => mergeSummaries(empty, target, 1)).toThrow('AUTH Snapshot cannot delete article')
})

it('缺代次的旧删除安装再捕获，仍不能作为级联见证', () => {
  const shardV1 = { ...shard('LIBRARY', []), generationSummaryJson: '{"f":3}',
    deletionSummaryJson: '[{"entityType":"feed","entitySyncId":"f","versionToken":"OPERATION_V1|writer|LIBRARY|1"}]' }
  const rows = legacyTombstones(shardV1, 3)
  expect(rows[0]?.generation).toBe(3)
  const again = { ...shardV1, deletionSummaryJson: JSON.stringify(rows) }
  expect(mergeSummaries(again, shard('LIBRARY', []), 4).witnesses).toEqual([])
})
