import type { DatabaseSync } from 'node:sqlite'
import type { ArticleParent } from './sync-article-parent-evidence'

/** 仅本机使用的驱逐见证；键按空间、文章同步 ID 和代次隔离，不作为字段、版本或配置备份导出。 */
export const EVICTED_PARENT_PREFIX = 'sync.evicted-article-parent:'

export interface EvictedArticle {
  id: string
  feed_id: string
  url: string | null
}

/** 只为实际驱逐且尚无活库父寄存器的文章保存真实父关系。原生 Genesis 的签名页可能尚未发布或随后被回收。 */
export function rememberEvictedParents(database: DatabaseSync, space: string, articles: readonly EvictedArticle[]): void {
  if (!articles.length) return
  const ids = articles.map(row => [row.id, row.feed_id])
  database.prepare(`INSERT INTO app_settings(key,value,updated_at)
    SELECT ? || json_array(a.sync_space_id,a.sync_id,a.generation),
      json_object('feedId',f.sync_id,'generation',f.generation),?
    FROM json_each(?) removed
    CROSS JOIN sync_identity_mapping a ON a.local_id=json_extract(removed.value,'$[0]')
    JOIN sync_identity_mapping f ON f.sync_space_id=a.sync_space_id AND f.entity_type='feed'
      AND f.local_id=json_extract(removed.value,'$[1]')
    WHERE a.sync_space_id=? AND a.entity_type='article'
      AND NOT EXISTS(SELECT 1 FROM sync_field_version v WHERE v.sync_space_id=a.sync_space_id
        AND v.entity_type='article' AND v.entity_sync_id=a.sync_id AND v.entity_generation=a.generation
        AND v.field_id='feedSyncId')
      AND NOT EXISTS(SELECT 1 FROM sync_entity_tombstone t WHERE t.sync_space_id=a.sync_space_id
        AND t.entity_type='article' AND t.entity_sync_id=a.sync_id AND t.generation>=a.generation)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
    .run(EVICTED_PARENT_PREFIX, Date.now(), JSON.stringify(ids), space)
}

/** 驱逐见证只补物理归属，不制造 Genesis token 或操作来源。 */
export function evictedParent(raw: string): ArticleParent {
  const value = JSON.parse(raw) as ArticleParent
  if (!value || typeof value.feedId !== 'string' || !value.feedId || !Number.isSafeInteger(value.generation) || value.generation < 0) {
    throw new Error('Invalid evicted article parent')
  }
  return value
}

/** 新的父关系已经入库或同代文章已被全局删除，原有本机见证即失效。 */
export function forgetParentStatement(database: DatabaseSync) {
  // node:sqlite 将 JS 数字绑定为 REAL；与写入时的 INTEGER 列统一，避免代次 0 和 0.0 生成不同键。
  return database.prepare(`DELETE FROM app_settings WHERE key=? || json_array(?,?,CAST(? AS INTEGER))`)
}

/** 解除绑定同时回收该空间见证；精确比较解码后的空间 ID，不能按不完整的字符串前缀误删。 */
export function forgetAccountParents(database: DatabaseSync, accountId: number): void {
  database.prepare(`DELETE FROM app_settings WHERE key GLOB ?
    AND json_extract(substr(key,length(?)+1),'$[0]')=(
      SELECT sync_space_id FROM sync_local_space_binding WHERE local_account_id=?)`)
    .run(EVICTED_PARENT_PREFIX + '*', EVICTED_PARENT_PREFIX, accountId)
}
