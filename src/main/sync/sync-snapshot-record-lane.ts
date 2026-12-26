import type { SyncSnapshotRecord } from '../../shared/sync-paged-snapshot'
import { validatePagedFieldMetadata } from './sync-paged-field-metadata'

/** 各逻辑 lane 的共享业务类型；未知类型不能在已安装快照中被静默丢弃。 */
const ENTITY_TYPES: Readonly<Record<string, readonly string[]>> = {
  CORE_META: ['sync_core'], LIBRARY: ['group', 'feed'], ARTICLE_STATE: ['article'],
  CONFIG: ['filter_rule', 'website_rule', 'json_rule', 'rsshub_settings', 'website_parse_preference', 'rsshub_subscription_source'],
  AI_HISTORY: ['conversation', 'conversation_article', 'message', 'tool_call', 'context_ref', 'evidence_block',
    'citation_ref', 'citation_annotation', 'citation_annotation_ref'], AUTH: []
}

/** 单包与分页的业务域相同，AUTH 的旧账本包装由单包解码器单独识别。 */
export function isSnapshotEntity(lane: string, type: string): boolean {
  return Object.hasOwn(ENTITY_TYPES, lane) && ENTITY_TYPES[lane]!.includes(type)
}

/** 完整记录进入持久索引前检查所属 lane，禁止跨 lane 覆盖暂停域的数据。 */
export function validateSnapshotRecordLane(lane: string, record: SyncSnapshotRecord): void {
  if (!Object.hasOwn(ENTITY_TYPES, lane)) fail()
  const { kind, value } = record
  if (kind === 'TOMBSTONE' && lane === 'CORE_META' && value.entityType === 'alias_edge') return
  if (['ENTITY', 'FIELD_VERSION', 'TOMBSTONE'].includes(kind)) {
    if (!isSnapshotEntity(lane, String(value.entityType))) fail()
    if (kind === 'FIELD_VERSION') validatePagedFieldMetadata(lane, record)
    return
  }
  validateLink(lane, record)
}

/** 元数据按拥有者验证，别名关系由核心域携带，端点类型仍须是已知业务实体。 */
function validateLink(lane: string, { kind, value }: SyncSnapshotRecord): void {
  if (kind === 'BLOB_REFERENCE' &&
    (value.replicationLaneId !== lane || !isSnapshotEntity(lane, String(value.ownerEntityType)))) fail()
  if (kind === 'AUTH_OBJECT' && lane !== 'AUTH') fail()
  if (kind === 'ALIAS_EDGE' && (lane !== 'CORE_META' ||
    !Object.values(ENTITY_TYPES).some(allowed => allowed.includes(String(value.targetEntityType))))) fail()
}

/** 错误必须在安装清理业务表之前暴露，不能把遗漏实体当成成功。 */
function fail(): never { throw new Error('SNAPSHOT_CORRUPTED: Snapshot record type does not belong to its lane') }
