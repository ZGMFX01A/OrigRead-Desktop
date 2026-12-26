/** 业务实体的强依赖来自实际产品外键；可选 article/locator 链接不触发级联删除。 */
const DEPENDENCIES: Readonly<Record<string, readonly [string, string, string?][]>> = {
  feed: [['group', 'groupSyncId', 'groupGeneration']], article: [['feed', 'feedSyncId', 'feedGeneration']],
  filter_rule: [['feed', 'feedSyncId', 'feedGeneration']], website_parse_preference: [['feed', 'feedSyncId', 'feedGeneration']],
  rsshub_subscription_source: [['feed', 'feedSyncId', 'feedGeneration']],
  message: [['conversation', 'conversationSyncId']], tool_call: [['conversation', 'conversationSyncId'], ['message', 'assistantMessageSyncId']],
  context_ref: [['conversation', 'conversationSyncId'], ['message', 'assistantMessageSyncId']],
  evidence_block: [['context_ref', 'contextRefSyncId']],
  citation_ref: [['conversation', 'conversationSyncId'], ['message', 'assistantMessageSyncId'], ['context_ref', 'contextRefSyncId']],
  citation_annotation: [['conversation', 'conversationSyncId'], ['message', 'assistantMessageSyncId']],
  conversation_article: [['conversation', 'conversationSyncId']],
  citation_annotation_ref: [['citation_annotation', 'annotationSyncId'], ['citation_ref', 'citationRefSyncId']]
}

/** 子实体在父优先顺序处理，删除见证能够继续传播到任意真实级联后代。 */
export const PAGED_ENTITY_DEPENDENCY_ORDER = ['group', 'feed', 'article', 'filter_rule', 'website_parse_preference', 'rsshub_subscription_source',
  'conversation', 'message', 'tool_call', 'context_ref', 'evidence_block', 'citation_ref', 'citation_annotation',
  'conversation_article', 'citation_annotation_ref'] as const

/** 仅阅读库的旧操作允许字符串父代次。字段证据仍保留原值，只对业务实体及其外键做数字投影。 */
export function projectParentGeneration(type: string, field: string, raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const relation = type === 'feed' && field === 'groupGeneration' || type === 'article' && field === 'feedGeneration'
  if (!relation) return raw
  const value = Number(raw)
  if (!raw.trim() || !Number.isSafeInteger(value) || value < 0) throw new Error('SNAPSHOT_CORRUPTED: invalid parent generation')
  return value
}

/** 同一套依赖校验适用于原包和重建实体；不能把空字符串或非法代次序列化为 null。 */
function dependency(entityType: string, values: Readonly<Record<string, unknown>>, rule: [string, string, string?]) {
  const [type, field, generation] = rule
  const id = values[field]
  if (typeof id !== 'string' || !id) throw new Error('SNAPSHOT_CORRUPTED: missing parent identity ' + entityType + '/' + field)
  const value = generation ? projectParentGeneration(entityType, generation, values[generation]) : undefined
  if (value != null && (!Number.isSafeInteger(value) || Number(value) < 0)) throw new Error('SNAPSHOT_CORRUPTED: invalid parent generation')
  // 旧阅读库父 ID 没有配对代次时只允许零代，不能由更高代次的同名父实体满足。
  const initial = entityType === 'feed' || entityType === 'article' ? 0 : undefined
  return { entityType: type, entitySyncId: id, generation: value == null ? initial : Number(value) }
}

/** 同步身份与显式父代次共同定位依赖，缺失的强依赖直接暴露为快照损坏。 */
export function pagedEntityDependencies(entityType: string, fields: Readonly<Record<string, unknown>>): {
  entityType: string; entitySyncId: string; generation?: number
}[] {
  // 全局过滤规则没有 Feed 父实体；用户偏好和 RSSHub 来源使用协议中的嵌套载荷。
  if (entityType === 'filter_rule' && fields.feedSyncId == null) return []
  const parentFields = entityType === 'website_parse_preference' ? fields.preference
    : entityType === 'rsshub_subscription_source' ? fields.source : fields
  if (!parentFields || typeof parentFields !== 'object') throw new Error('SNAPSHOT_CORRUPTED: missing parent payload')
  const values = parentFields as Readonly<Record<string, unknown>>
  const rules = [...(DEPENDENCIES[entityType] ?? [])]
  if (entityType === 'citation_ref' && fields.evidenceBlockSyncId != null) rules.push(['evidence_block', 'evidenceBlockSyncId'])
  return rules.map(rule => dependency(entityType, values, rule))
}
