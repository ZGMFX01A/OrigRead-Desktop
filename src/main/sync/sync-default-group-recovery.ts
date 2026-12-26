import type { DatabaseSync } from 'node:sqlite'

/** 默认分组不能被本地删除；存活的默认行与同代 tombstone 并存说明旧捕获曾误删它。 */
export function hasDeletedDefaultGroup(database: DatabaseSync, input: {
  readonly accountId: number
  readonly syncSpaceId: string
}): boolean {
  return Boolean(database.prepare(`SELECT 1 FROM groups g
    JOIN sync_identity_mapping m ON m.local_id=g.id AND m.entity_type='group'
    JOIN sync_entity_tombstone t ON t.sync_space_id=m.sync_space_id
      AND t.entity_type=m.entity_type AND t.entity_sync_id=m.sync_id
    WHERE g.account_id=? AND m.sync_space_id=? AND g.is_default=1
      AND t.generation>=m.generation LIMIT 1`).get(input.accountId, input.syncSpaceId))
}

/** 只依据当前账户的本地默认标志恢复，不凭名称恢复普通用户分组。 */
export function isAccountDefaultGroup(database: DatabaseSync, input: {
  readonly accountId: number
  readonly groupId: string
}): boolean {
  return Boolean(database.prepare('SELECT 1 FROM groups WHERE account_id=? AND id=? AND is_default=1')
    .get(input.accountId, input.groupId))
}
