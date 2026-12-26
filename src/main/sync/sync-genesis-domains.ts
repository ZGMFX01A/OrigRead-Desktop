import { statSync } from 'node:fs'
import type { SyncEntityType } from '../../shared/sync-identity'
import { LlmChatRepository } from '../llm/chat-repository'
import { resolveLlmSyncPayloadReferences } from './llm-sync-mutation-capture'
import { syncPayloadBlobRefs } from './sync-blob-payload'
import { SyncIdentityRepository } from './sync-identity-repository'
import { type GenesisRows, registerGenesisBlob } from './sync-genesis-reader'
import type { GenesisEntity } from './sync-genesis-model'
import type { SyncPagedSnapshotCapture } from './sync-paged-snapshot-capture'

/** 非阅读库实体按冻结映射寻址；本地 ID 不能作为缺失同步身份的替代。 */
function lookup(input: GenesisRows) {
  const find = input.database.prepare(`SELECT sync_id,generation FROM sync_identity_mapping
    WHERE sync_space_id=? AND entity_type=? AND local_id=?`)
  return (entityType: string, id: string) => {
    const row = find.get(input.cut.syncSpaceId, entityType, id)
    if (!row) throw new Error(`Missing Genesis mapping for ${entityType}/${id}`)
    return { entityType, entitySyncId: String(row.sync_id), generation: Number(row.generation) }
  }
}

/** 保留当前配置与已删除偏好的缺席候选，不把未启用的配置仓库解释为删除。 */
export function captureConfigurations(input: GenesisRows, emit: (entity: GenesisEntity) => void, capture?: SyncPagedSnapshotCapture): void {
  const find = lookup(input)
  // 每个配置只在其拥有域内查找一次身份。
  const add = (type: string, localId: string, fields: Record<string, unknown>) => emit({ ...find(type, localId), fields })
  filterRules(input, add)
  if (input.websiteRules) for (const rule of input.websiteRules.listSyncRules()) add('website_rule', rule.id, { rule })
  if (input.jsonRules) for (const rule of input.jsonRules.listSyncRules()) add('json_rule', rule.id, { rule })
  if (input.rssHubSettings) add('rsshub_settings', 'rsshub-settings', { settings: input.rssHubSettings.current() })
  feedConfigurations(input, add, find)
  capture?.appendAbsentFeedConfigs(input.account, row => add(row.type, row.localId, row.fields))
}

/** 父关系必须携带同一代次，设置、来源和订阅共享确定性身份。 */
function feedConfigurations(input: GenesisRows, add: (type: SyncEntityType, id: string, fields: Record<string, unknown>) => void,
  find: ReturnType<typeof lookup>): void {
  const { database, account } = input
  if (input.websiteParsePreferences) {
    const rows = database.prepare('SELECT id FROM feeds WHERE account_id=?').all(account)
    const ids = new Set(rows.map(row => String(row.id)))
    for (const [id, preference] of input.websiteParsePreferences.listUserSyncStates(ids)) {
      const feed = find('feed', id)
      add('website_parse_preference', feed.entitySyncId, { preference: {
        feedSyncId: feed.entitySyncId, feedGeneration: feed.generation, dynamicRenderingEnabled: preference.dynamicRenderingEnabled,
        preferredRuleId: preference.preferredRuleId, preferredRuleName: preference.preferredRuleName
      } })
    }
  }
  const rows = database.prepare(`SELECT r.feed_id,r.source_url FROM rsshub_source_urls r
    JOIN feeds f ON f.id=r.feed_id WHERE f.account_id=? ORDER BY r.feed_id`).iterate(account)
  for (const row of rows) {
    const feed = find('feed', String(row.feed_id))
    add('rsshub_subscription_source', feed.entitySyncId, { source: {
      feedSyncId: feed.entitySyncId, feedGeneration: feed.generation, sourceUrl: row.source_url
    } })
  }
}

/** 聊天快照与增量共用终态业务图及附件转换，不按会话、助手和证据逐层查询。 */
export function* chatRows(input: GenesisRows): Generator<GenesisEntity> {
  const find = lookup(input)
  const identities = new SyncIdentityRepository(input.database)
  const chat = new LlmChatRepository(input.database)
  for (const seed of chat.iterateGenesisPayloads(input.localBlobStore)) {
    const owner = find(seed.entityType, seed.localId)
    const fields = JSON.parse(resolveLlmSyncPayloadReferences(identities, input.cut.syncSpaceId, seed.payloadJson))
    for (const ref of syncPayloadBlobRefs(fields)) {
      if (!input.deferred) verifyAttachment(input, ref.manifest)
      registerGenesisBlob(input, owner, ref)
    }
    yield { ...owner, fields }
  }
}

/** Worker 由页发布阶段校验；直接输出包必须先完成本地文件检查。 */
function verifyAttachment(input: GenesisRows, manifest: { hash: string; totalBytes: number }): void {
  const store = input.localBlobStore
  if (!store) throw new Error('AI_HISTORY Genesis requires the local Blob store')
  const path = store.getBlobPath(manifest.hash)
  if (!path || !store.verifyFile(manifest.hash, path) || statSync(path).size !== manifest.totalBytes) {
    throw new Error(`Genesis AI_HISTORY Blob is missing or invalid: ${manifest.hash}`)
  }
}

/** 同时支持早期保存同步 ID 的筛选规则和现行本机 ID，不逐条访问映射库。 */
function filterRules(input: GenesisRows, add: (type: string, id: string, fields: Record<string, unknown>) => void): void {
  const feeds = new SyncIdentityRepository(input.database).listByType(input.cut.syncSpaceId, 'feed')
  const byId = new Map(feeds.map(feed => [feed.localId, feed]))
  const bySyncId = new Map(feeds.map(feed => [feed.syncId, feed]))
  for (const rule of input.articleFilters.getAll()) {
    const feed = rule.feedId ? byId.get(rule.feedId) ?? bySyncId.get(rule.feedId) : null
    if (rule.feedId && !feed) throw new Error('Filter rule ' + rule.id + ' references an unmapped feed ' + rule.feedId)
    add('filter_rule', rule.id, { keyword: rule.keyword, feedSyncId: feed?.syncId ?? null, feedGeneration: feed?.generation ?? null,
      feedName: rule.feedName, type: rule.type, enabled: rule.enabled })
  }
}
