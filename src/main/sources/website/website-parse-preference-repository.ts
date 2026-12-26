import { normalizeWebsiteRule, type WebsiteParseCandidate, type WebsiteRule } from '../../../shared/website'
import { configDocument, readConfigItems, type ConfigDocument } from '../config-document'
import { AUTOMATIC_WEBSITE_RULE_ID_PREFIX } from './website-rule-identity'
import { FULL_SCAN_REUSE_INTERVAL } from './automatic-rule-stability-scorer'

export interface AutomaticRuleHistoryEntry {
  ruleId: string
  fullScanAppearances: number
  consecutiveFullScanMisses: number
  successfulSelections: number
  lastSeenAt: number | null
}

export interface WebsiteParsePreference {
  feedId: string
  dynamicRenderingEnabled: boolean
  preferredRuleId: string | null
  preferredRuleName: string | null
  lastSelectedRuleId: string | null
  lastScore: number | null
  lastArticleCount: number | null
  cachedAutomaticRule: WebsiteRule | null
  automaticRuleUpdatedAt: number | null
  automaticRuleHistory: AutomaticRuleHistoryEntry[]
  automaticLastSelectedRuleId: string | null
  automaticSelectionStreak: number
  automaticReuseSinceFullScan: number
  automaticFullScanCount: number
}

export interface WebsiteParsePreferenceUserSyncState {
  dynamicRenderingEnabled: boolean
  preferredRuleId: string | null
  preferredRuleName: string | null
}

interface PreferenceBundle { items: WebsiteParsePreference[] }

const MAX_AUTOMATIC_HISTORY_ITEMS = 12
const MAX_HISTORY_COUNTER = 10_000
const MAX_CONSECUTIVE_MISSES = 20

export class WebsiteParsePreferenceRepository {
  private readonly document: ConfigDocument

  /** 生产传入 SQLite 文档，文件参数仅用于独立导入/规则工具。 */
  constructor(input: string | ConfigDocument, private readonly onChanged?: () => void) {
    this.document = configDocument(input)
  }

  /** 旧文件工具可显式恢复原文；生产配置由当前 SQLite 事务回滚。 */
  captureFileRollback(): (() => void) | undefined { return this.document.captureFileRollback?.() }

  exportRawState(): string | null { return this.document.read() }

  // 备份失败时恢复原始文档，不生成新一轮变更通知。
  restoreRawState(raw: string | null): void { this.document.write(raw) }

  get(feedId: string): WebsiteParsePreference | null {
    return this.load().find((item) => item.feedId === feedId) ?? null
  }

  getUserSyncState(feedId: string): WebsiteParsePreferenceUserSyncState | null {
    const current = this.get(feedId)
    if (!current) return null
    const state: WebsiteParsePreferenceUserSyncState = {
      dynamicRenderingEnabled: current.dynamicRenderingEnabled,
      preferredRuleId: current.preferredRuleId,
      preferredRuleName: current.preferredRuleName
    }
    return isDefaultUserSyncState(state) ? null : state
  }

  listUserSyncStates(feedIds: Set<string>): Map<string, WebsiteParsePreferenceUserSyncState> {
    return new Map(
      this.load()
        .filter((item) => feedIds.has(item.feedId))
        .map((item) => [
          item.feedId,
          {
            dynamicRenderingEnabled: item.dynamicRenderingEnabled,
            preferredRuleId: item.preferredRuleId,
            preferredRuleName: item.preferredRuleName
          } satisfies WebsiteParsePreferenceUserSyncState
        ] as const)
        .filter(([, state]) => !isDefaultUserSyncState(state))
    )
  }

  /** 单条增量与快照共用相同的可同步字段，不覆盖自动规则缓存。 */
  applyUserSyncState(feedId: string, state: WebsiteParsePreferenceUserSyncState | null): void {
    this.applyUserSyncStates(new Map([[feedId, state]]))
  }

  /** 一个快照只读写一次偏好文档；缺失项的清除不得创建新的本机记录。 */
  applyUserSyncStates(states: ReadonlyMap<string, WebsiteParsePreferenceUserSyncState | null>): void {
    if (!states.size) return
    const current = this.load()
    const items = new Map(current.map(item => [item.feedId, item]))
    const changed: WebsiteParsePreference[] = []
    for (const [feedId, state] of states) {
      const existing = items.get(feedId)
      if (!existing && state === null) continue
      changed.push({
        ...(existing ?? defaultPreference(feedId)),
        dynamicRenderingEnabled: state?.dynamicRenderingEnabled ?? false,
        preferredRuleId: state?.preferredRuleId ?? null,
        preferredRuleName: state?.preferredRuleName ?? null
      })
    }
    if (changed.length) this.write([...current.filter(item => !states.has(item.feedId)), ...changed])
  }

  setPreferredRule(feedId: string, ruleId: string | null, ruleName: string | null = null): void {
    this.save({ ...this.getOrCreate(feedId), preferredRuleId: ruleId, preferredRuleName: ruleName })
  }

  setDynamicRenderingEnabled(feedId: string, enabled: boolean): void {
    this.save({ ...this.getOrCreate(feedId), dynamicRenderingEnabled: enabled })
  }

  delete(feedId: string): void { this.deleteByFeeds(new Set([feedId])) }

  /** 一次移除已删除订阅的用户偏好和设备缓存，历史墓碑没有残留时不重写文档。 */
  deleteByFeeds(ids: ReadonlySet<string>): void {
    const current = this.load()
    const remaining = current.filter(item => !ids.has(item.feedId))
    if (remaining.length !== current.length) this.write(remaining)
  }

  saveAutomaticRule(feedId: string, rule: WebsiteRule, updatedAt = Date.now()): void {
    if (!rule.id.startsWith(AUTOMATIC_WEBSITE_RULE_ID_PREFIX)) throw new Error('只能缓存自动 DOM 规则')
    this.save({ ...this.getOrCreate(feedId), cachedAutomaticRule: rule, automaticRuleUpdatedAt: updatedAt })
  }

  clearAutomaticRule(feedId: string): void {
    const current = this.get(feedId)
    if (!current) return
    this.save({ ...current, cachedAutomaticRule: null, automaticRuleUpdatedAt: null, automaticReuseSinceFullScan: 0 })
  }

  recordAutomaticSelection(
    feedId: string,
    selectedRuleId: string,
    observedRuleIds: Set<string>,
    fullScan: boolean,
    observedAt = Date.now()
  ): void {
    if (!selectedRuleId.startsWith(AUTOMATIC_WEBSITE_RULE_ID_PREFIX)) throw new Error('只能记录自动 DOM 规则历史')
    const current = this.getOrCreate(feedId)
    const automaticObserved = new Set([...observedRuleIds].filter((id) => id.startsWith(AUTOMATIC_WEBSITE_RULE_ID_PREFIX)))
    automaticObserved.add(selectedRuleId)
    const history = new Map(current.automaticRuleHistory.map((item) => [item.ruleId, { ...item }]))

    if (fullScan) {
      for (const [ruleId, item] of history) {
        history.set(ruleId, automaticObserved.has(ruleId)
          ? { ...item, fullScanAppearances: increment(item.fullScanAppearances), consecutiveFullScanMisses: 0, lastSeenAt: observedAt }
          : { ...item, consecutiveFullScanMisses: Math.min(MAX_CONSECUTIVE_MISSES, item.consecutiveFullScanMisses + 1) })
      }
      for (const ruleId of automaticObserved) {
        if (!history.has(ruleId)) history.set(ruleId, historyEntry(ruleId, 1, observedAt))
      }
    }

    const selected = history.get(selectedRuleId) ?? historyEntry(selectedRuleId)
    history.set(selectedRuleId, { ...selected, successfulSelections: increment(selected.successfulSelections), lastSeenAt: observedAt })
    const continuing = current.automaticLastSelectedRuleId === selectedRuleId
    this.save({
      ...current,
      automaticRuleHistory: [...history.values()]
        .sort((left, right) => (right.lastSeenAt ?? Number.MIN_SAFE_INTEGER) - (left.lastSeenAt ?? Number.MIN_SAFE_INTEGER) || right.successfulSelections - left.successfulSelections)
        .slice(0, MAX_AUTOMATIC_HISTORY_ITEMS),
      automaticLastSelectedRuleId: selectedRuleId,
      automaticSelectionStreak: continuing ? increment(current.automaticSelectionStreak) : 1,
      automaticReuseSinceFullScan: fullScan ? 0 : Math.min(FULL_SCAN_REUSE_INTERVAL, current.automaticReuseSinceFullScan + 1),
      automaticFullScanCount: fullScan ? increment(current.automaticFullScanCount) : current.automaticFullScanCount
    })
  }

  saveLastSelection(feedId: string, candidate: WebsiteParseCandidate): void {
    this.save({
      ...this.getOrCreate(feedId),
      lastSelectedRuleId: candidate.rule.id,
      lastScore: candidate.diagnostics.score,
      lastArticleCount: candidate.articles.length
    })
  }

  exportBackup(feedIds: Set<string>): string {
    return JSON.stringify({ items: this.load().filter((item) => feedIds.has(item.feedId)) }, null, 2)
  }

  validateBackup(content: string): void {
    this.decode(content)
  }

  mappedBackupFeedIds(content: string, feedIdMap: Map<string, string>): Set<string> {
    return new Set(
      this.decode(content).items
        .map((item) => feedIdMap.get(item.feedId) ?? null)
        .filter((feedId): feedId is string => feedId !== null)
    )
  }

  restoreBackup(content: string, feedIdMap: Map<string, string>): void {
    const restored = this.decode(content).items
      .map((item) => feedIdMap.get(item.feedId) ? { ...item, feedId: feedIdMap.get(item.feedId)! } : null)
      .filter((item): item is WebsiteParsePreference => item !== null)
    const affected = new Set(restored.map((item) => item.feedId))
    this.write([...this.load().filter((item) => !affected.has(item.feedId)), ...restored])
  }

  private getOrCreate(feedId: string): WebsiteParsePreference {
    return this.get(feedId) ?? defaultPreference(feedId)
  }

  private save(item: WebsiteParsePreference): void {
    this.write([...this.load().filter((existing) => existing.feedId !== item.feedId), item])
  }

  private load(): WebsiteParsePreference[] {
    return readConfigItems(this.document, '网站解析偏好文件', content => this.decode(content).items)
  }

  private decode(content: string): PreferenceBundle {
    const parsed = JSON.parse(content) as { items?: unknown }
    if (!Array.isArray(parsed.items)) throw new Error('网站解析偏好文件缺少 items')
    return { items: parsed.items.map((item) => normalizePreference(item as Partial<WebsiteParsePreference>)) }
  }

  private write(items: WebsiteParsePreference[]): void {
    this.document.write(
      JSON.stringify({ items: items.sort((a, b) => a.feedId.localeCompare(b.feedId)) }, null, 2)
    )
    this.onChanged?.()
  }
}

function defaultPreference(feedId: string): WebsiteParsePreference {
  return {
    feedId,
    dynamicRenderingEnabled: false,
    preferredRuleId: null,
    preferredRuleName: null,
    lastSelectedRuleId: null,
    lastScore: null,
    lastArticleCount: null,
    cachedAutomaticRule: null,
    automaticRuleUpdatedAt: null,
    automaticRuleHistory: [],
    automaticLastSelectedRuleId: null,
    automaticSelectionStreak: 0,
    automaticReuseSinceFullScan: 0,
    automaticFullScanCount: 0
  }
}

function normalizePreference(input: Partial<WebsiteParsePreference>): WebsiteParsePreference {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('网站解析偏好必须是对象')
  if (typeof input.feedId !== 'string' || !input.feedId) throw new Error('网站解析偏好缺少 feedId')
  for (const key of ['preferredRuleId', 'preferredRuleName', 'lastSelectedRuleId', 'automaticLastSelectedRuleId'] as const) {
    if (input[key] !== undefined && input[key] !== null && typeof input[key] !== 'string') throw new Error(`网站解析偏好 ${key} 必须是字符串或 null`)
  }
  if (input.dynamicRenderingEnabled !== undefined && typeof input.dynamicRenderingEnabled !== 'boolean') throw new Error('网站解析偏好 dynamicRenderingEnabled 必须是布尔值')
  for (const key of ['lastScore', 'lastArticleCount', 'automaticRuleUpdatedAt', 'automaticSelectionStreak', 'automaticReuseSinceFullScan', 'automaticFullScanCount'] as const) {
    const value = input[key]
    if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(`网站解析偏好 ${key} 必须是有限数值`)
    if (value === null && ['automaticSelectionStreak', 'automaticReuseSinceFullScan', 'automaticFullScanCount'].includes(key)) throw new Error(`网站解析偏好 ${key} 不能为空`)
  }
  const cachedAutomaticRule = input.cachedAutomaticRule == null ? null : normalizeWebsiteRule(input.cachedAutomaticRule)
  if (input.automaticRuleHistory !== undefined) {
    if (!Array.isArray(input.automaticRuleHistory)) throw new Error('网站解析偏好 automaticRuleHistory 必须是数组')
    for (const entry of input.automaticRuleHistory) {
      if (!entry || typeof entry.ruleId !== 'string' || !entry.ruleId.trim()) throw new Error('网站解析偏好历史缺少 ruleId')
      for (const key of ['fullScanAppearances', 'consecutiveFullScanMisses', 'successfulSelections'] as const) {
        if (!Number.isInteger(entry[key]) || entry[key] < 0) throw new Error(`网站解析偏好历史 ${key} 无效`)
      }
      if (entry.lastSeenAt !== null && (typeof entry.lastSeenAt !== 'number' || !Number.isFinite(entry.lastSeenAt))) throw new Error('网站解析偏好历史 lastSeenAt 无效')
    }
  }
  return { ...defaultPreference(input.feedId), ...input, feedId: input.feedId, cachedAutomaticRule, automaticRuleHistory: Array.isArray(input.automaticRuleHistory) ? input.automaticRuleHistory : [] }
}

function historyEntry(ruleId: string, fullScanAppearances = 0, lastSeenAt: number | null = null): AutomaticRuleHistoryEntry {
  return { ruleId, fullScanAppearances, consecutiveFullScanMisses: 0, successfulSelections: 0, lastSeenAt }
}

function increment(value: number): number { return Math.min(MAX_HISTORY_COUNTER, value + 1) }

export function isDefaultUserSyncState(state: WebsiteParsePreferenceUserSyncState): boolean {
  return !state.dynamicRenderingEnabled && state.preferredRuleId == null && state.preferredRuleName == null
}
