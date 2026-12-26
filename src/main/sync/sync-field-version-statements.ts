import { forgetParentStatement } from './sync-evicted-article-parent'
import type { DatabaseSync } from 'node:sqlite'

/** 原生字段语句属于具体连接，固定来源与活库不会共享同一语句。 */
export function fieldVersionStatements(database: DatabaseSync) {
  return {
    forgetParent: forgetParentStatement(database),
    current: database.prepare(`SELECT v.*,o.causal_context_json AS source_context,o.logical_clock AS source_clock
      FROM sync_field_version v LEFT JOIN sync_operation_log o ON o.operation_id=v.source_operation_id
      LEFT JOIN sync_inbox_operation i ON i.operation_id=v.source_operation_id
      WHERE (i.state IS NULL OR i.state<>'REJECTED') AND v.sync_space_id=? AND v.entity_type=? AND v.entity_sync_id=? AND v.entity_generation=?
        AND v.field_id IN (SELECT value FROM json_each(?))`),
    visible: database.prepare(`SELECT c.* FROM sync_field_candidate c
      LEFT JOIN sync_inbox_operation i ON i.operation_id=c.source_operation_id
      WHERE c.sync_space_id=? AND c.entity_type=? AND c.entity_sync_id=? AND c.entity_generation=?
        AND c.field_id IN (SELECT value FROM json_each(?)) AND (i.operation_id IS NULL OR i.state='APPLIED')
      ORDER BY c.field_id,c.version_token`),
    find: database.prepare(`SELECT * FROM sync_field_version
      WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND field_id=? LIMIT 1`),
    retain: database.prepare(`INSERT INTO sync_field_candidate
      (sync_space_id,entity_type,entity_sync_id,field_id,entity_generation,version_token,
       source_operation_id,value_json,updated_at,causal_context_json,logical_clock)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,entity_type,entity_sync_id,entity_generation,field_id,version_token)
      DO UPDATE SET source_operation_id=excluded.source_operation_id,
        causal_context_json=COALESCE(excluded.causal_context_json,sync_field_candidate.causal_context_json),
        logical_clock=COALESCE(excluded.logical_clock,sync_field_candidate.logical_clock)`),
    upsert: database.prepare(`INSERT INTO sync_field_version(
        sync_space_id,entity_type,entity_sync_id,field_id,entity_generation,version_token,source_operation_id,value_json,
        causal_context_json,logical_clock,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,entity_type,entity_sync_id,field_id) DO UPDATE SET
        entity_generation=excluded.entity_generation,version_token=excluded.version_token,
        source_operation_id=excluded.source_operation_id,value_json=excluded.value_json,
        causal_context_json=excluded.causal_context_json,logical_clock=excluded.logical_clock,
        updated_at=excluded.updated_at`)
  }
}
