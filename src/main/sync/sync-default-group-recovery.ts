import type { DatabaseSync } from 'node:sqlite'
import type { SyncWritableActorContext } from '../../shared/sync-runtime'
import type { SyncLaneWriterStateRecord } from './sync-runtime-repository'
import { parseOperationVersionToken } from './sync-version-token'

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

/** 旧默认组误删占据不能交付的 Dot，退休通道只能证明它之前的连续前缀，不能阻塞新代次恢复。 */
export function recoverableWriterPrefixes(database: DatabaseSync, writers: SyncLaneWriterStateRecord[],
  { actorIncarnationId: active, localAccountId }: SyncWritableActorContext): SyncLaneWriterStateRecord[] {
  const retired = writers.find(row => row.actorIncarnationId !== active && row.replicationLaneId === 'LIBRARY')
  if (!retired) return writers
  const rows = database.prepare(`SELECT t.version_token FROM sync_local_space_binding b
    JOIN groups g ON g.account_id=b.local_account_id AND g.is_default=1
    JOIN sync_identity_mapping m ON m.sync_space_id=b.sync_space_id AND m.entity_type='group' AND m.local_id=g.id
    JOIN sync_entity_tombstone t ON t.sync_space_id=m.sync_space_id AND t.entity_type='group' AND t.entity_sync_id=m.sync_id
    WHERE b.sync_space_id=? AND g.account_id=?`).iterate(retired.syncSpaceId, localAccountId)
  const limits = new Map<string, number>()
  for (const row of rows) {
    const dot = parseOperationVersionToken(String(row.version_token))
    if (dot?.replicationLaneId === 'LIBRARY') limits.set(dot.actorIncarnationId, dot.sequence - 1)
  }
  return writers.map(writer => {
    if (writer.replicationLaneId !== 'LIBRARY' || writer.actorIncarnationId === active) return writer
    const limit = limits.get(writer.actorIncarnationId)
    return limit == null ? writer : { ...writer, lastSequence: Math.min(limit, writer.lastSequence) }
  })
}
