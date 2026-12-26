import type { DatabaseSync } from 'node:sqlite'
import { EVICTED_PARENT_PREFIX } from './sync-evicted-article-parent'
import { fieldVersionStatements } from './sync-field-version-statements'

export interface SyncFieldVersionRecord {
  syncSpaceId: string
  entityType: string
  entitySyncId: string
  fieldId: string
  entityGeneration: number
  versionToken: string
  sourceOperationId: string | null
  valueJson: string
  causalContextJson?: string | null
  logicalClock?: number | null
  updatedAt: number
}
type FieldSubject = Pick<SyncFieldVersionRecord, 'syncSpaceId' | 'entityType' | 'entitySyncId' | 'entityGeneration'>
type FieldKey = Pick<SyncFieldVersionRecord, 'syncSpaceId' | 'entityType' | 'entitySyncId' | 'fieldId'>

/** 负责同一数据库切点的字段寄存器、历史候选与撤销索引；事务由业务操作或安装批次持有。 */
export class SyncFieldRegisterStore {
  private readonly fieldStatementCache = new WeakMap<DatabaseSync, ReturnType<typeof fieldVersionStatements>>()

  /** 每次访问由调用方提供当前连接，旧库、冻结副本与实际工作库不共享语句。 */
  constructor(private readonly connection: () => DatabaseSync) {}

  private get database() { return this.connection() }

  /** 先选择当前 cut 连接再复用语句，缓存不能绕过固定来源或执行时 fence。 */
  private get fieldStatements(): ReturnType<typeof fieldVersionStatements> {
    const database = this.database
    let statements = this.fieldStatementCache.get(database)
    if (!statements) { statements = fieldVersionStatements(database); this.fieldStatementCache.set(database, statements) }
    return statements
  }

  /** 未知代次时查询该身份当前版本；调用方依据操作代次决定是否可见。 */
  find({ syncSpaceId, entityType, entitySyncId, fieldId }: FieldKey): SyncFieldVersionRecord | null {
    const row = this.fieldStatements.find.get(syncSpaceId, entityType, entitySyncId, fieldId) as Record<string, unknown> | undefined
    return row ? toFieldVersion(row) : null
  }

  /** 新的父字段和候选证据提交后，本代文章不再需要独立驱逐见证。 */
  upsert(value: SyncFieldVersionRecord): void {
    this.retain(value)
    this.fieldStatements.upsert.run(
      value.syncSpaceId,
      value.entityType,
      value.entitySyncId,
      value.fieldId,
      value.entityGeneration,
      value.versionToken,
      value.sourceOperationId,
      value.valueJson,
      value.causalContextJson ?? null,
      value.logicalClock ?? null,
      value.updatedAt
    )
    if (value.entityType === 'article' && value.fieldId === 'feedSyncId') {
      this.forgetArticleParent(value.syncSpaceId, value.entitySyncId, value.entityGeneration)
    }
  }

  /** 本机已观察真实父字段或全局删除，使用复用的主键语句精确回收原代次见证。 */
  forgetArticleParent(space: string, article: string, generation: number): void {
    this.fieldStatements.forgetParent.run(EVICTED_PARENT_PREFIX, space, article, generation)
  }

  /** 只查找同空间、同代、同字段、同 token 且原操作 ID 和旧值都一致的历史转换。 */
  hasConversion(row: SyncFieldVersionRecord, old: string): boolean {
    const key = convertedFieldKey(row, old)
    const sql = `SELECT 1 FROM sync_field_candidate WHERE ${CONVERTED_FIELD}
      UNION ALL SELECT 1 FROM sync_field_version WHERE ${CONVERTED_FIELD} LIMIT 1`
    return Boolean(this.database.prepare(sql).get(...key, ...key))
  }

  /** 仅捕获路径可携带经原作者验签的转换证据；普通候选冲突仍不得覆盖旧值。 */
  retainCaptured(row: SyncFieldVersionRecord & { readonly convertedValueJson?: string }): void {
    if (row.convertedValueJson !== undefined) {
      const key = convertedFieldKey(row, row.convertedValueJson)
      this.database.prepare(`UPDATE sync_field_candidate SET value_json=? WHERE ${CONVERTED_FIELD}`).run(row.valueJson, ...key)
      this.database.prepare(`UPDATE sync_field_version SET value_json=? WHERE ${CONVERTED_FIELD}`).run(row.valueJson, ...key)
    }
    this.retain(row)
  }

  /** 入站和本地变更共享按原始版本去重的候选历史。 */
  retain(value: SyncFieldVersionRecord): void {
    this.fieldStatements.retain.run(value.syncSpaceId,value.entityType,value.entitySyncId,value.fieldId,value.entityGeneration,
        value.versionToken,value.sourceOperationId,value.valueJson,value.updatedAt,
        value.causalContextJson ?? null,value.logicalClock ?? null)
  }

  /** 旧单包导出完整候选时排除尚未应用或已被撤销的操作。 */
  listCandidates(syncSpaceId: string): SyncFieldVersionRecord[] {
    return (this.database.prepare(`SELECT c.* FROM sync_field_candidate c
      LEFT JOIN sync_inbox_operation i ON i.operation_id=c.source_operation_id
      WHERE c.sync_space_id=? AND (i.operation_id IS NULL OR i.state='APPLIED')
      ORDER BY c.entity_type,c.entity_sync_id,c.entity_generation,c.field_id,c.version_token`)
      .all(syncSpaceId) as Array<Record<string, unknown>>).map(toFieldVersion)
  }

  /** 单个实体只取本次需要的寄存器，旧代次字段不能污染已复活的同名实体。 */
  current(entity: FieldSubject, fields: readonly string[]): Map<string, SyncFieldVersionRecord> {
    const rows = this.fieldStatements.current
      .iterate(entity.syncSpaceId, entity.entityType, entity.entitySyncId, entity.entityGeneration, JSON.stringify(fields))
    const result = new Map<string, SyncFieldVersionRecord>()
    for (const row of rows) {
      const version = toFieldVersion(row)
      result.set(version.fieldId, row.source_context == null ? version : {
        ...version, causalContextJson: String(row.source_context), logicalClock: Number(row.source_clock)
      })
    }
    return result
  }

  /** 多字段 UPSERT 共用一次候选读取；当前尚在 PENDING 的新值由本次应用单独提供。 */
  *visible(entity: FieldSubject, fields: readonly string[]): Generator<SyncFieldVersionRecord> {
    const rows = this.fieldStatements.visible
      .iterate(entity.syncSpaceId, entity.entityType, entity.entitySyncId, entity.entityGeneration, JSON.stringify(fields))
    for (const row of rows) yield toFieldVersion(row)
  }

  /** 关系代次只取同一代的可见来源。 */
  candidates(entity: FieldSubject, fieldId: string): SyncFieldVersionRecord[] {
    return [...this.visible(entity, [fieldId])]
  }

  /** 按当前实体代次读取完整候选，分页捕获和安装不能扫描整库候选再筛选。 */
  *iterateForEntity(input: { syncSpaceId: string; entityType: string; entitySyncId: string; generation: number }): Generator<SyncFieldVersionRecord> {
    const rows = this.database.prepare(`SELECT c.* FROM sync_field_candidate c
      LEFT JOIN sync_inbox_operation i ON i.operation_id=c.source_operation_id
      WHERE c.sync_space_id=? AND c.entity_type=? AND c.entity_sync_id=? AND c.entity_generation=?
        AND (i.operation_id IS NULL OR i.state='APPLIED') ORDER BY c.field_id,c.version_token`)
      .iterate(input.syncSpaceId, input.entityType, input.entitySyncId, input.generation)
    for (const row of rows) yield toFieldVersion(row)
  }

  /** 一次扫描定位整段受影响字段，并按原操作顺序恢复，不能对每个撤销 Dot 扫描整个空间。 */
  bySources(space: string, ids: readonly string[]): SyncFieldVersionRecord[] {
    const rows = this.database.prepare(`SELECT v.* FROM sync_field_version v
      WHERE v.sync_space_id=? AND v.source_operation_id IN (SELECT value FROM json_each(?)) AND ${LIVE_VERSION}`)
      .iterate(space, JSON.stringify(ids))
    const grouped = new Map<string, SyncFieldVersionRecord[]>()
    for (const row of rows) {
      const source = String(row.source_operation_id)
      const bucket = grouped.get(source) ?? []
      bucket.push(toFieldVersion(row))
      grouped.set(source, bucket)
    }
    return ids.flatMap(id => grouped.get(id) ?? [])
  }

  /** 败选操作也可能消解其他并发候选；按实体代次和字段定位所有受影响的当前寄存器。 */
  affectedByRevocation(space: string, ids: readonly string[]): SyncFieldVersionRecord[] {
    // 物化撤销集合以建立临时索引；先按来源匹配，再定位寄存器，避免对每个候选展开一次 JSON。
    const rows = this.database.prepare(`WITH revoked AS MATERIALIZED (
        SELECT value AS id, key AS ordinal FROM json_each(?)
      ), affected AS (
        SELECT v.rowid AS target, r.ordinal FROM sync_field_version v
        JOIN revoked r ON r.id=v.source_operation_id WHERE v.sync_space_id=?
        UNION ALL
        SELECT v.rowid,r.ordinal FROM revoked r CROSS JOIN sync_operation_log o ON o.operation_id=r.id
        JOIN sync_field_version v ON v.sync_space_id=o.sync_space_id AND v.entity_type=o.entity_type
          AND v.entity_sync_id=o.entity_sync_id AND v.entity_generation=o.entity_generation
          AND v.field_id=json_extract(o.payload_json,'$.field')
        WHERE o.sync_space_id=? AND o.operation_type='FIELD_SET'
        UNION ALL
        SELECT v.rowid,r.ordinal FROM sync_field_candidate c JOIN revoked r ON r.id=c.source_operation_id
        CROSS JOIN sync_field_version v USING(sync_space_id,entity_type,entity_sync_id,entity_generation,field_id)
        WHERE c.sync_space_id=?
      )
      SELECT v.* FROM affected a CROSS JOIN sync_field_version v ON v.rowid=a.target
      WHERE ${LIVE_VERSION}
      GROUP BY v.rowid ORDER BY MIN(a.ordinal),v.rowid`).all(JSON.stringify(ids), space, space, space)
    return rows.map(toFieldVersion)
  }

  /** 撤销最后一个有效来源时只删除当前值，候选历史继续用于重算。 */
  remove({ syncSpaceId, entityType, entitySyncId, fieldId }: FieldKey): void {
    this.database.prepare(`
      DELETE FROM sync_field_version
      WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND field_id=?
    `).run(syncSpaceId, entityType, entitySyncId, fieldId)
  }
}

/** 保留旧版缺少因果列时的空值，不能自行推算时钟。 */
function toFieldVersion(row: Record<string, unknown>): SyncFieldVersionRecord {
  return {
    syncSpaceId: String(row.sync_space_id), entityType: String(row.entity_type), entitySyncId: String(row.entity_sync_id),
    fieldId: String(row.field_id), entityGeneration: Number(row.entity_generation), versionToken: String(row.version_token),
    sourceOperationId: row.source_operation_id == null ? null : String(row.source_operation_id),
    valueJson: String(row.value_json),
    causalContextJson: row.causal_context_json == null ? null : String(row.causal_context_json),
    logicalClock: row.logical_clock == null ? null : Number(row.logical_clock),
    updatedAt: Number(row.updated_at)
  }
}

/** 修复只命中旧转换留下的确切值；字段前任、其它来源、不同代次均不受影响。 */
const CONVERTED_FIELD = `sync_space_id=? AND entity_type=? AND entity_sync_id=? AND entity_generation=?
  AND field_id=? AND version_token=? AND source_operation_id=? AND value_json=?`

/** 预检与事务内更新采用完全相同的来源键及值条件。 */
function convertedFieldKey(row: SyncFieldVersionRecord, old: string) {
  return [row.syncSpaceId, row.entityType, row.entitySyncId, row.entityGeneration, row.fieldId,
    row.versionToken, row.sourceOperationId, old]
}

/** 覆盖墓碑和已复活的新代次均不能因首次撤销或重新启动而写回旧字段。 */
const LIVE_VERSION = `NOT EXISTS(SELECT 1 FROM sync_entity_tombstone t WHERE t.sync_space_id=v.sync_space_id
        AND t.entity_type=v.entity_type AND t.entity_sync_id=v.entity_sync_id AND t.generation>=v.entity_generation)
        AND NOT EXISTS(SELECT 1 FROM sync_identity_mapping m WHERE m.sync_space_id=v.sync_space_id
        AND m.entity_type=v.entity_type AND m.sync_id=v.entity_sync_id AND m.generation>v.entity_generation)`
