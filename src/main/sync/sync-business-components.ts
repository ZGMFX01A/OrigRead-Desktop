import type { DatabaseSync } from 'node:sqlite'
import type { Subject } from './sync-business-history'

/** 复用本连接的同代成员查询；每次合并均读取当前事务中的别名和墓碑。 */
export function memberStatement(db: DatabaseSync) {
  return db.prepare(`SELECT peer.alias_sync_id AS id
    FROM sync_entity_alias self JOIN sync_entity_alias peer
      ON peer.sync_space_id=self.sync_space_id AND peer.entity_type=self.entity_type
      AND peer.generation=self.generation AND peer.canonical_sync_id=self.canonical_sync_id
    WHERE self.sync_space_id=? AND self.entity_type=? AND self.alias_sync_id=? AND self.generation=?
      AND NOT EXISTS (SELECT 1 FROM sync_entity_tombstone t WHERE t.sync_space_id=peer.sync_space_id
        AND t.entity_type=peer.entity_type AND t.entity_sync_id=peer.alias_sync_id AND t.generation>=peer.generation)
      AND NOT EXISTS (SELECT 1 FROM sync_identity_mapping m WHERE m.sync_space_id=peer.sync_space_id
        AND m.entity_type=peer.entity_type AND m.sync_id=peer.alias_sync_id AND m.generation>peer.generation)
    ORDER BY peer.alias_sync_id`)
}

/** 只联合仍存活的同代阅读库身份。没有直接映射的别名仍可能持有独立签名寄存器。 */
export function liveMembers(statement: ReturnType<DatabaseSync['prepare']>, subject: Subject): readonly string[] {
  const { syncSpaceId, entityType, entitySyncId, entityGeneration } = subject
  if (!['article', 'feed', 'group'].includes(entityType)) return [entitySyncId]
  const rows = statement.all(syncSpaceId, entityType, entitySyncId, entityGeneration)
  return rows.length ? rows.map(row => String(row.id)) : [entitySyncId]
}

/** 同一物理行已被另一个临时操作覆盖时，沿用它写入前的原值，而非当前受污染的行。 */
export function firstSharedValues(db: DatabaseSync, subject: Subject, members: readonly string[]): Map<string, string> {
  if (members.length === 1) return new Map()
  // 无直接行的身份沿用解析器的首个同代有效本地行。rowid 表示首次写入顺序，不以网络到达顺序代替。
  const rows = db.prepare(`WITH targets AS (
      SELECT ids.value AS sync_id,m.local_id FROM json_each(?) ids
      LEFT JOIN sync_identity_mapping m ON m.sync_space_id=? AND m.entity_type=?
        AND m.generation=? AND m.sync_id=ids.value
    ), owners AS (
      SELECT sync_id,COALESCE(local_id,(SELECT local_id FROM targets WHERE local_id IS NOT NULL ORDER BY sync_id LIMIT 1))
        AS local_id FROM targets
    )
    SELECT b.field_id,b.value_json FROM sync_field_rollback_baseline b
    JOIN owners o ON b.entity_sync_id=o.sync_id
    WHERE b.sync_space_id=? AND b.entity_type=? AND b.entity_generation=?
      AND o.local_id=(SELECT local_id FROM owners WHERE sync_id=?)
    ORDER BY b.rowid DESC`).all(JSON.stringify(members), subject.syncSpaceId, subject.entityType, subject.entityGeneration,
      subject.syncSpaceId, subject.entityType, subject.entityGeneration, subject.entitySyncId)
  return new Map(rows.map(row => [String(row.field_id), String(row.value_json)]))
}

/** 只有这些阅读库字段能在授权稳定前改动物理行，快照也必须按这一集合隔离逻辑寄存器。 */
export const REVERSIBLE_FIELDS = new Map<string, readonly string[]>([
  ['group', ['name']], ['feed', ['name']], ['article', ['isUnread', 'isStarred', 'isReadLater']]
])
