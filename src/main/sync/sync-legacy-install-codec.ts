import type { SyncSnapshotShardWire } from '../../shared/sync-protocol'
import { legacyMapRows, readLegacyRegisters, type LegacyEntity } from './sync-legacy-alias-fields'
import { SnapshotCorruptedError, type SnapshotTombstone } from './sync-snapshot-install-model'
import { isSnapshotEntity } from './sync-snapshot-record-lane'
import { rank } from './sync-snapshot-selection'
import { readLegacySummary } from './sync-legacy-merge-metadata'

type Raw = Record<string, unknown>

/** 旧库保存分组和订阅两个列表，只有父同步 ID 可以参与本机关系恢复。 */
function libraryEntities(parsed: Raw): LegacyEntity[] {
  const groups = (Array.isArray(parsed.groups) ? parsed.groups : []) as Array<Record<string, unknown>>
  const feeds = (Array.isArray(parsed.feeds) ? parsed.feeds : []) as Array<Record<string, unknown>>
  return [
    ...groups.map((group) => ({
      entityType: 'group',
      entitySyncId: String(group.syncId),
      fields: { name: String(group.name ?? 'Group') }
    })),
    ...feeds.map((feed) => ({
      entityType: 'feed',
      entitySyncId: String(feed.syncId),
      fields: {
        groupSyncId: feed.groupSyncId,
        groupGeneration: feed.groupGeneration ?? null,
        name: feed.name,
        icon: feed.icon ?? null,
        url: feed.url,
        sourceType: feed.sourceType,
        isNotification: feed.isNotification,
        isFullContent: feed.isFullContent,
        isBrowser: feed.isBrowser
      }
    }))
  ]
}

/** 旧文章沿用 link/date 字段名，正文仍由独立引用索引补齐。 */
function articles(rows: Raw[]): LegacyEntity[] {
  return rows.map((article) => ({
    entityType: 'article',
    entitySyncId: String(article.syncId),
    fields: {
      feedSyncId: article.feedSyncId,
      feedGeneration: article.feedGeneration ?? null,
      title: article.title,
      url: article.link,
      author: article.author ?? null,
      publishedAt: article.date,
      description: article.description ?? '',
      contentHtml: article.contentHtml ?? '',
      fullContentHash: article.fullContentHash,
      imageUrl: article.imageUrl ?? null,
      isUnread: article.isUnread,
      isStarred: article.isStarred,
      isReadLater: article.isReadLater
    }
  }))
}

/** 早期格式没有统一 entities 包装，字段别名只在协议边界处理。 */
function legacyRows(lane: string, parsed: Raw): LegacyEntity[] {
  if (lane === 'LIBRARY') return libraryEntities(parsed)
  if (lane === 'ARTICLE_STATE' && Array.isArray(parsed.articles)) return articles(parsed.articles)
  if (lane === 'CONFIG' && Array.isArray(parsed.rules)) {
    return (parsed.rules as Array<Record<string, unknown>>).map((rule, index) => ({
      entityType: 'filter_rule',
      entitySyncId: String(rule.id ?? `snapshot-rule-${index}`),
      generation: 0,
      fields: { ...rule }
    }))
  }
  return []
}

/** 兼容裸数组、统一实体包与各域首版列表，显式 entities 列必须是真数组。 */
export function parseLegacyEntities(json: string, lane: string): LegacyEntity[] {
  if (!json?.trim()) return []
  try {
    const parsed = JSON.parse(json) as Raw
    if (Array.isArray(parsed)) return parsed
    if (!parsed) return []
    if (Array.isArray(parsed.entities)) return parsed.entities
    if (Object.hasOwn(parsed, 'entities')) throw new SnapshotCorruptedError('entityStateJson entities must be an array')
    return legacyRows(lane, parsed)
  } catch (error) {
    // 只在解码边界翻译协议损坏，事务和业务依赖错误在外层传播。
    throw new SnapshotCorruptedError(`Failed to parse entityStateJson: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Android 旧版列表没有自身代次。读取同片原始摘要或旧版合并摘要，父引用代次不能代替自身代次。 */
function generationSummary(shard: SyncSnapshotShardWire): Raw {
  const direct = shard.generationSummaryJson?.trim() ? JSON.parse(shard.generationSummaryJson) : undefined
  if (direct != null && (typeof direct !== 'object' || Array.isArray(direct))) {
    throw new SnapshotCorruptedError('generationSummaryJson must contain an identity map')
  }
  if (direct && Object.keys(direct).length) return direct
  const combined = shard.deletionGenerationSummaryJson
  return combined?.trim() ? JSON.parse(combined)?.generations ?? {} : {}
}

/** 明确提供代次的摘要和候选必须相符；两者都不存在的首版实体才是零代。 */
function recordGeneration(generations: Map<string, number>, key: string, raw: unknown): void {
  if (raw === undefined) return
  const generation = typeof raw === 'string' && raw.trim() ? Number(raw) : raw
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
    throw new SnapshotCorruptedError('Invalid snapshot generation for ' + key)
  }
  if (generations.has(key) && generations.get(key) !== generation) {
    throw new SnapshotCorruptedError('Snapshot field-version generation does not match entity state: ' + key)
  }
  generations.set(key, generation)
}

/** 早期摘要使用裸同步 ID，存在类型限定键时必须优先采用。 */
function summaryValue(summary: Raw, key: string, id: string): unknown {
  if (Object.hasOwn(summary, key)) return summary[key]
  return Object.hasOwn(summary, id) ? summary[id] : undefined
}

/** 旧 Android 字段可省略类型，只有在该分片内唯一的 ID 才可作为字段所属身份。 */
function androidGenerations(shard: SyncSnapshotShardWire, entities: LegacyEntity[], fields: unknown): LegacyEntity[] {
  const summary = generationSummary(shard)
  const generations = new Map<string, number>()
  const byId = new Map<string, string | null>()
  for (const { entityType, entitySyncId: id, generation } of entities) {
    const key = entityType + ':' + id
    byId.set(id, byId.has(id) ? null : key)
    recordGeneration(generations, key, generation)
    recordGeneration(generations, key, summaryValue(summary, key, id))
  }
  if (Array.isArray(fields)) {
    for (const field of fields) {
      if (field.entityGeneration == null) continue
      const key = field.entityType ? field.entityType + ':' + field.entitySyncId : byId.get(field.entitySyncId)
      if (key) recordGeneration(generations, key, field.entityGeneration)
    }
  }
  return entities.map(entity => ({ ...entity, generation: generations.get(entity.entityType + ':' + entity.entitySyncId) ?? 0 }))
}

/** 旧协议的 AUTH 只有账本这一条实体，没有业务版本；暂停域不能通过其他分片写入。 */
function requireOwners(lane: string, entities: LegacyEntity[], raw: unknown): void {
  if (lane !== 'AUTH') {
    const wrong = entities.find(row => !isSnapshotEntity(lane, row.entityType))
    if (wrong) throw new SnapshotCorruptedError('Snapshot entity ' + wrong.entityType + ' does not belong to ' + lane)
    return
  }
  if (entities.length !== 1 || entities[0]!.entityType !== 'auth_ledger') {
    throw new SnapshotCorruptedError('AUTH Snapshot must contain exactly one auth_ledger entity')
  }
  if (!emptyVersions(raw)) throw new SnapshotCorruptedError('AUTH Snapshot cannot carry business field versions')
}

/** 只接受旧列表和旧映射明示的空集合，不能把无效结构当作没有业务版本。 */
function emptyVersions(raw: unknown): boolean {
  if (raw === undefined) return true
  if (Array.isArray(raw)) return !raw.length
  if (!raw || typeof raw !== 'object') return false
  const fields = Object.hasOwn(raw, 'fields') ? (raw as Raw).fields : raw
  return !!fields && typeof fields === 'object' && !Array.isArray(fields) && !Object.keys(fields).length
}

/** 旧数组保留所有候选；旧映射只允许使用同一分片中对应业务列的原值。 */
export function decodedRegisters(input: { syncSpaceId: string; now: number }, raw: unknown, entities: LegacyEntity[]) {
  if (raw === undefined) return
  try {
    const rows = Array.isArray(raw) ? raw : legacyMapRows(raw, entities)
    const registers = readLegacyRegisters({ space: input.syncSpaceId, now: input.now }, entities, rows)
    return { registers, map: !Array.isArray(raw) }
  } catch (error) {
    // 解码和归属校验失败属于输入损坏；存储失败不在这里包装。
    throw new SnapshotCorruptedError(`Failed to parse fieldVersionStateJson: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 临时授权检查与正式落库共用解码边界，字段数组每次解码只解析一次。 */
export function decodeLegacyShard(shard: SyncSnapshotShardWire) {
  const { replicationLaneId: lane, entityStateJson, fieldVersionStateJson } = shard
  const entities = parseLegacyEntities(entityStateJson, lane)
  try {
    const raw = fieldVersionStateJson?.trim() && fieldVersionStateJson.trim() !== '{}' ? JSON.parse(fieldVersionStateJson) : undefined
    requireOwners(lane, entities, raw)
    if (lane !== 'LIBRARY' && lane !== 'ARTICLE_STATE') return { entities, raw }
    if (!entities.some(entity => entity.generation === undefined)) return { entities, raw }
    return { entities: androidGenerations(shard, entities, raw), raw }
  } catch (error) {
    // 损坏的代次摘要或字段数组不能静默回落到零代。
    if (error instanceof SnapshotCorruptedError) throw error
    throw new SnapshotCorruptedError('Invalid generationSummaryJson or fieldVersionStateJson: ' + String(error))
  }
}

/** 旧分片没有全局删除游标，须在域内按阅读库反向依赖稳定排序。 */
export function legacyTombstones(shard: SyncSnapshotShardWire, now: number): SnapshotTombstone[] {
  const { deleted } = readLegacySummary(shard, now)
  const order = ['article', 'feed', 'group']
  return deleted.sort((a, b) => rank(order, a.entityType) - rank(order, b.entityType)
    || a.entitySyncId.localeCompare(b.entitySyncId)) as SnapshotTombstone[]
}
