import type { SyncCoverage } from '../../shared/sync-protocol'
import { SnapshotCorruptedError, SnapshotDependencyMissingError, SyncRebaseUnsafeError } from './sync-snapshot-install-model'

/** 依赖顺序只约束业务安装，不重排用于验签的清单。 */
const LANE_ORDER = ['CORE_META', 'CONFIG', 'AUTH', 'LIBRARY', 'ARTICLE_STATE', 'AI_HISTORY']
/** 旧包与分页都必须安装基础身份及已验证授权。 */
const CORE = ['CORE_META', 'AUTH']
/** 同一分片先写父实体，AI 引用在被引用对象之后写入。 */
export const ENTITY_TYPES = ['binding', 'device', 'group', 'feed', 'article', 'filter_rule', 'website_rule',
  'json_rule', 'rsshub_settings', 'website_parse_preference', 'conversation', 'message', 'tool_call',
  'context_ref', 'evidence_block', 'citation_ref', 'citation_annotation', 'conversation_article',
  'citation_annotation_ref', 'rsshub_subscription_source']
/** 只有 CONFIG 全量投影可以替换这些外部仓库。 */
export const CONFIG_TYPES = new Set(['filter_rule', 'website_rule', 'json_rule', 'rsshub_settings',
  'website_parse_preference', 'rsshub_subscription_source'])

/** 旧分片格式没有单独的 manifest 校验器，先拒绝重复、未知和缺少核心的域。 */
export function legacyLanes(lanes: readonly string[]): string[] {
  const manifest = new Set(lanes)
  if (manifest.size !== lanes.length || lanes.some(lane => !LANE_ORDER.includes(lane))) {
    throw new SyncRebaseUnsafeError('REBASE_UNSAFE: duplicate or unsupported snapshot lane')
  }
  for (const lane of CORE) {
    if (!manifest.has(lane)) throw new SnapshotCorruptedError('Missing required core shard: ' + lane)
  }
  return [...lanes]
}

/** 选择只影响投影和覆盖，不得将未验签的域带进安装。 */
export function selectSnapshotLanes(lanes: readonly string[], requested?: ReadonlySet<string>): ReadonlySet<string> {
  const selected = new Set(requested ?? lanes)
  for (const lane of selected) {
    if (!lanes.includes(lane)) throw new SyncRebaseUnsafeError(
      'REBASE_UNSAFE: selected Snapshot lane is absent from the signed manifest: ' + lane)
  }
  for (const lane of CORE) {
    if (!selected.has(lane)) throw new SyncRebaseUnsafeError(
      'REBASE_UNSAFE: required core Snapshot lane is paused or unsupported: ' + lane)
  }
  if (selected.has('ARTICLE_STATE') && !selected.has('LIBRARY')) {
    throw new SnapshotDependencyMissingError('ARTICLE_STATE Snapshot requires LIBRARY in the same selected Snapshot scope')
  }
  return selected
}

/** 复制选中域的覆盖向量，未选中的域继续使用本地进度。 */
export function selectedCoverage(coverage: SyncCoverage, selected: ReadonlySet<string>): SyncCoverage {
  return Object.fromEntries(Object.entries(coverage).filter(([lane]) => selected.has(lane)))
}

/** 已知域依赖固定，未知类型沿用分片原顺序。 */
export function installOrder(lanes: readonly string[]): string[] {
  return [...lanes].sort((left, right) => rank(LANE_ORDER, left) - rank(LANE_ORDER, right))
}

/** 先删文章，再移除父订阅与分组；其他域保持既有依赖顺序。 */
export function deletionOrder(lanes: readonly string[]): string[] {
  const order = ['ARTICLE_STATE', 'LIBRARY']
  return [...lanes].sort((left, right) => rank(order, left) - rank(order, right))
}

/** 不属于业务行的元数据排在明确排序的实体之后。 */
export function rank(order: readonly string[], value: string): number {
  const index = order.indexOf(value)
  return index < 0 ? order.length : index
}
