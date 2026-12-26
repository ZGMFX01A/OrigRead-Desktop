import {
  BUILT_IN_WEBSITE_RULES,
  normalizeWebsiteRule,
  WEBSITE_RULE_SCHEMA_VERSION,
  type WebsiteRule,
  type WebsiteRuleBundle
} from '../../../shared/website'
import { configDocument, readConfigItems, type ConfigDocument } from '../config-document'
import { compileAndroidRegex } from './website-rule-identity'

const HOST_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/

export class WebsiteRuleRepository {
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

  listRules(): WebsiteRule[] {
    const merged = new Map<string, WebsiteRule>()
    for (const rule of BUILT_IN_WEBSITE_RULES) merged.set(rule.id, rule)
    // 用户保存的状态覆盖同 id 内置规则；这样内置规则仍默认可用，但禁用状态可以持久化。
    for (const rule of this.loadCustomRules()) merged.set(rule.id, rule)
    return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  listSyncRules(): WebsiteRule[] {
    return this.loadCustomRules().sort((a, b) => a.id.localeCompare(b.id))
  }

  replaceSyncRules(rules: WebsiteRule[]): number {
    rules.forEach((rule) => this.validateRule(rule))
    const normalized = [...new Map(rules.map((rule) => [rule.id, normalizeWebsiteRule(rule)])).values()]
      .sort((a, b) => a.id.localeCompare(b.id))
    this.writeCustomRules(normalized)
    return normalized.length
  }

  findRules(url: string): WebsiteRule[] {
    return this.findConfiguredRules(url).filter((rule) => rule.enabled)
  }

  /** 返回匹配地址的全部规则，包含已停用规则，供来源设置页展示真实启用状态。 */
  findConfiguredRules(url: string): WebsiteRule[] {
    let host = ''
    try { host = new URL(url).hostname.toLowerCase() } catch { return [] }
    return this.listRules().filter((rule) => rule.hosts.some((expected) => {
      const normalized = expected.toLowerCase()
      return host === normalized || host.endsWith(`.${normalized}`)
    }))
  }

  findRule(url: string): WebsiteRule | null {
    return this.findRules(url)[0] ?? null
  }

  findRuleById(ruleId: string): WebsiteRule | null {
    return this.listRules().find((rule) => rule.id === ruleId && rule.enabled) ?? null
  }

  importRules(content: string): number {
    const incoming = this.decodeBundle(content)
    const userRules = incoming.rules.filter((rule) => !BUILT_IN_WEBSITE_RULES.some((builtIn) => builtIn.id === rule.id))
    userRules.forEach((rule) => this.validateRule(rule))
    const merged = new Map(this.loadCustomRules().map((rule) => [rule.id, rule]))
    userRules.forEach((rule) => merged.set(rule.id, rule))
    this.writeCustomRules([...merged.values()])
    return userRules.length
  }

  validateBackup(content: string): void {
    this.decodeBundle(content).rules
      .filter((rule) => !BUILT_IN_WEBSITE_RULES.some((builtIn) => builtIn.id === rule.id))
      .forEach((rule) => this.validateRule(rule))
  }

  restoreBackup(content: string): number {
    const incoming = this.decodeBundle(content)
    const userRules = incoming.rules.filter((rule) => !BUILT_IN_WEBSITE_RULES.some((builtIn) => builtIn.id === rule.id))
    userRules.forEach((rule) => this.validateRule(rule))
    this.writeCustomRules(userRules)
    return userRules.length
  }

  validateCandidate(rule: WebsiteRule): void {
    this.validateRule(rule)
  }

  saveRule(rule: WebsiteRule): void {
    if (BUILT_IN_WEBSITE_RULES.some((builtIn) => builtIn.id === rule.id)) {
      throw new Error(`内置规则不能作为用户规则保存：${rule.id}`)
    }
    this.saveCustomRule(rule)
  }

  saveCustomRule(rule: WebsiteRule): void {
    this.validateRule(rule)
    const merged = new Map(this.loadCustomRules().map((item) => [item.id, item]))
    merged.set(rule.id, normalizeWebsiteRule(rule))
    this.writeCustomRules([...merged.values()])
  }

  setEnabled(ruleId: string, enabled: boolean): void {
    const rule = this.listRules().find((item) => item.id === ruleId)
    if (!rule) throw new Error(`未找到规则：${ruleId}`)
    this.saveCustomRule({ ...rule, enabled })
  }

  deleteRule(ruleId: string): void {
    const custom = this.loadCustomRules().filter((rule) => rule.id !== ruleId)
    const builtIn = BUILT_IN_WEBSITE_RULES.find((rule) => rule.id === ruleId)
    if (builtIn) {
      custom.push({ ...builtIn, enabled: false })
      this.writeCustomRules(custom)
      return
    }
    if (custom.length === this.loadCustomRules().length) throw new Error(`未找到规则：${ruleId}`)
    this.writeCustomRules(custom)
  }

  exportRules(): string {
    const rules = this.loadCustomRules().filter((rule) => !BUILT_IN_WEBSITE_RULES.some((builtIn) => builtIn.id === rule.id))
    return JSON.stringify({ schemaVersion: WEBSITE_RULE_SCHEMA_VERSION, rules }, null, 2)
  }

  exportTemplate(): string {
    const template = normalizeWebsiteRule({
      id: 'example-news-site',
      name: 'Example News Site',
      hosts: ['news.example.com'],
      articleSelectors: ['.news-list .news-item', 'article.news-item'],
      titleSelector: 'a.title',
      linkSelector: 'a.title',
      dateRules: [{ selector: '.time', pattern: 'yyyy-MM-dd HH:mm' }],
      imageSelector: 'img',
      contentSelectors: ['article .article-content', 'main article'],
      includeUrlRegex: '^https?://news\\.example\\.com/.*$',
      excludeTitleRegexes: ['.*广告.*']
    })
    return JSON.stringify({ schemaVersion: WEBSITE_RULE_SCHEMA_VERSION, rules: [template] }, null, 2)
  }

  private validateRule(rule: WebsiteRule): void {
    if (typeof rule.enabled !== 'boolean') throw new Error('规则 enabled 必须是布尔值')
    if (!rule.id.trim()) throw new Error('规则 id 不能为空')
    if (!rule.name.trim()) throw new Error('规则名称不能为空')
    if (rule.hosts.length === 0) throw new Error('规则至少需要一个 hosts')
    for (const host of rule.hosts) {
      if (!HOST_REGEX.test(host)) throw new Error(`hosts 只能填写纯域名，不能包含协议、路径或 Markdown 链接：${host}`)
    }
    if (!rule.articleSelectors.some((selector) => selector.trim())) throw new Error('articleSelectors 不能为空')
    if (!rule.titleSelector.trim()) throw new Error('titleSelector 不能为空')
    if (!rule.linkSelector.trim()) throw new Error('linkSelector 不能为空')
    if (rule.contentSelectors.some((selector) => !selector.trim())) throw new Error('contentSelectors 不能包含空选择器')
    if (!Number.isInteger(rule.maxItems) || rule.maxItems < 1 || rule.maxItems > 200) throw new Error('maxItems 必须在 1 到 200 之间')
    if (!['NONE', 'URL_ID_RANGE'].includes(rule.cleanupMode)) throw new Error(`不支持的 cleanupMode：${String(rule.cleanupMode)}`)
    if (rule.includeUrlRegex) compileAndroidRegex(rule.includeUrlRegex)
    rule.excludeTitleRegexes.forEach(compileAndroidRegex)
    if (rule.urlIdRegex) compileAndroidRegex(rule.urlIdRegex)
  }

  private decodeBundle(content: string): WebsiteRuleBundle {
    const parsed = JSON.parse(content) as Partial<WebsiteRuleBundle>
    const schemaVersion = parsed.schemaVersion ?? WEBSITE_RULE_SCHEMA_VERSION
    if (schemaVersion !== WEBSITE_RULE_SCHEMA_VERSION) throw new Error(`不支持的规则版本：${schemaVersion}`)
    if (!Array.isArray(parsed.rules)) throw new Error('网站规则文件缺少 rules')
    return { schemaVersion: WEBSITE_RULE_SCHEMA_VERSION, rules: parsed.rules.map((rule) => {
      if (rule && 'enabled' in rule && typeof rule.enabled !== 'boolean') throw new Error('规则 enabled 必须是布尔值')
      return normalizeWebsiteRule(rule)
    }) }
  }

  private loadCustomRules(): WebsiteRule[] {
    return readConfigItems(this.document, '网站规则文件', content => this.decodeBundle(content).rules)
  }

  private writeCustomRules(rules: WebsiteRule[]): void {
    this.document.write(
      JSON.stringify({ schemaVersion: WEBSITE_RULE_SCHEMA_VERSION, rules }, null, 2)
    )
    this.onChanged?.()
  }
}
