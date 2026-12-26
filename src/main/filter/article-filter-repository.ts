import { assertSafeRegexPattern, compileSafeRegex } from '../security/safe-regex'
import { writeAtomicTextFile, backupCorruptFileAndThrow } from '../storage/atomic-json-file'
import { randomUUID } from 'node:crypto'
import { frozenSnapshotDatabase } from '../sync/sync-frozen-database-context'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { ArticleRecord } from '../../shared/library'
import type { ArticleFilterRule, ArticleFilterRuleBundle, ArticleFilterRuleType, ArticleFilterSnapshot, ArticleFilterStats } from '../../shared/filter-rules'

const EMPTY_STATS: ArticleFilterStats = { totalFiltered: 0, lastFilteredAt: null, lastMatchedRule: null }

export class ArticleFilterRepository {
  private readonly liveDatabase?: DatabaseSync
  /** 有数据库的正式配置读取绑定 cut，显式文件工具继续使用自身文件。 */
  private get database(): DatabaseSync | undefined { return this.liveDatabase ? frozenSnapshotDatabase(this.liveDatabase) : undefined }
  private cachedRawState: string | null = null
  private cachedBundle: ArticleFilterRuleBundle | null = null
  private readonly compiledPatterns = new Map<string, RegExp>()
  constructor(private readonly file: string, database?: DatabaseSync, private readonly onChanged?: () => void) {
    this.liveDatabase = database
    // Import the legacy file once. The database becomes authoritative so CONFIG and its
    // Outbox can commit together; exports/backups continue to use the same JSON format.
    if (database && !database.prepare('SELECT 1 FROM app_settings WHERE key=?').get('article-filter.rules')) {
      this.write(this.loadLegacy())
    }
  }
  /** 文件写入后通知可能先于缓存刷新抛错，不能用缓存是否改变来判断是否需要恢复。 */
  captureFileRollback(): (() => void) | undefined {
    if (this.database) return
    const raw = this.exportRawState()
    return () => this.restoreRawState(raw)
  }

  exportRawState(): string | null {
    this.load()
    return this.cachedRawState
  }

  restoreRawState(raw: string | null): void {
    if (this.database) {
      if (raw === null) throw new Error('Missing filter backup state')
      this.persist(raw)
    } else if (raw === null) {
      if (existsSync(this.file)) unlinkSync(this.file)
    } else {
      decode(raw)
      writeAtomicTextFile(this.file, raw)
    }
    this.cachedRawState = null
    this.cachedBundle = null
    this.compiledPatterns.clear()
  }
  snapshot(): ArticleFilterSnapshot { const bundle=this.load();return{rules:structuredClone(bundle.rules),stats:{...bundle.stats}} }
  getAll():ArticleFilterRule[]{return structuredClone(this.load().rules)}
  getByFeed(feedId:string):ArticleFilterRule[]{return structuredClone(this.load().rules.filter((rule)=>rule.feedId===feedId))}
  add(keyword:string,type:ArticleFilterRuleType='KEYWORD',feedId:string|null=null,feedName:string|null=null):ArticleFilterRuleBundle{
    validatePattern(keyword,type);const bundle=this.load();const rule:ArticleFilterRule={id:randomUUID(),keyword:keyword.trim(),feedId,feedName,type,enabled:true};return this.write({...bundle,rules:normalize([...bundle.rules,rule])})
  }
  getById(id: string): ArticleFilterRule | null {
    return this.load().rules.find((rule) => rule.id === id) ?? null
  }
  upsert(rule: ArticleFilterRule): ArticleFilterRuleBundle {
    validatePattern(rule.keyword, rule.type)
    const bundle = this.load()
    const existingIndex = bundle.rules.findIndex((r) => r.id === rule.id)
    let newRules: ArticleFilterRule[]
    if (existingIndex >= 0) {
      newRules = [...bundle.rules]
      newRules[existingIndex] = { ...rule }
    } else {
      newRules = [...bundle.rules, { ...rule }]
    }
    return this.write({ ...bundle, rules: normalize(newRules) })
  }
  setEnabled(id:string,enabled:boolean):ArticleFilterRuleBundle{const bundle=this.load();return this.write({...bundle,rules:bundle.rules.map((rule)=>rule.id===id?{...rule,enabled}:rule)})}
  delete(id:string):ArticleFilterRuleBundle{const bundle=this.load();return this.write({...bundle,rules:bundle.rules.filter((rule)=>rule.id!==id)})}
  deleteByFeed(feedId: string): void { this.deleteByFeeds(new Set([feedId])) }

  /** 批量清理失效订阅，不为已清理的历史墓碑重复写规则文档或触发通知。 */
  deleteByFeeds(ids: ReadonlySet<string>): void {
    const bundle = this.load()
    const rules = bundle.rules.filter(rule => rule.feedId === null || !ids.has(rule.feedId))
    if (rules.length !== bundle.rules.length) this.write({ ...bundle, rules })
  }
  match(title:string,feedId:string):ArticleFilterRule|null{return structuredClone(matchArticleFilter(title,feedId,this.load().rules,this.compiledPatterns))}
  filterArticles(feedId:string,articles:ArticleRecord[]):{kept:ArticleRecord[];filtered:number}{const kept:ArticleRecord[]=[];const matches:ArticleFilterRule[]=[];for(const article of articles){const rule=this.match(article.title,feedId);if(rule)matches.push(rule);else kept.push(article)}if(matches.length)this.recordMatches(matches);return{kept,filtered:matches.length}}
  exportRules(accountFeedIds?:ReadonlySet<string>):string{const bundle=this.load();return JSON.stringify({...bundle,rules:accountFeedIds?bundle.rules.filter(rule=>rule.feedId===null||accountFeedIds.has(rule.feedId)):bundle.rules},null,2)}
  importRules(content:string):number{const incoming=decode(content);incoming.rules.forEach((rule)=>validatePattern(rule.keyword,rule.type));const current=this.load();this.write({...current,rules:normalize([...current.rules,...incoming.rules])});return incoming.rules.length}
  replaceRules(rules:ArticleFilterRule[]):number{rules.forEach((rule)=>validatePattern(rule.keyword,rule.type));const current=this.load();const normalized=normalize(rules);this.write({...current,rules:normalized});return normalized.length}
  validateBackup(content:string):void{decode(content).rules.forEach((rule)=>validatePattern(rule.keyword,rule.type))}
  restoreBackup(content:string,feedIdMap:Map<string,string>,currentAccountFeedIds?:ReadonlySet<string>):number{const incoming=decode(content);const rules=incoming.rules.map((rule)=>rule.feedId===null?rule:feedIdMap.has(rule.feedId)?{...rule,feedId:feedIdMap.get(rule.feedId)!}:null).filter((rule):rule is ArticleFilterRule=>Boolean(rule));rules.forEach((rule)=>validatePattern(rule.keyword,rule.type));const current=this.load();const retained=currentAccountFeedIds?current.rules.filter(rule=>rule.feedId!==null&&!currentAccountFeedIds.has(rule.feedId)):[];this.write({...incoming,stats:currentAccountFeedIds?current.stats:incoming.stats,rules:normalize([...retained,...rules])});return rules.length}
  private recordMatches(matches:ArticleFilterRule[]):void{const bundle=this.load();this.write({...bundle,stats:{totalFiltered:bundle.stats.totalFiltered+matches.length,lastFilteredAt:Date.now(),lastMatchedRule:matches.at(-1)?.keyword??null}})}
  private load(): ArticleFilterRuleBundle {
    // 快照视图和事务回滚均可能切换原始值，不能跨视图重用旧缓存。
    if (this.database) {
      const row = this.database.prepare('SELECT value FROM app_settings WHERE key=?').get('article-filter.rules')
      if (!row) throw new Error('Article filter persistence is missing')
      const raw = String(row.value)
      if (this.cachedBundle && this.cachedRawState === raw) return this.cachedBundle
      this.refreshCache(decode(raw))
      this.cachedRawState = raw
      return this.cachedBundle!
    }
    if (this.cachedBundle) return this.cachedBundle
    if (!existsSync(this.file)) return this.cachedBundle = {schemaVersion:1,rules:[],stats:{...EMPTY_STATS}}
    try {
      const raw = readFileSync(this.file, 'utf8')
      const bundle = decode(raw)
      this.refreshCache(bundle)
      this.cachedRawState = raw
      return bundle
    } catch (error) {
      return backupCorruptFileAndThrow(this.file, '过滤规则文件', error)
    }
  }
  private refreshCache(bundle: ArticleFilterRuleBundle): void {
    const compiled = new Map<string, RegExp>()
    for (const rule of bundle.rules) if (rule.type === 'REGEX') compiled.set(rule.keyword, compileSafeRegex(rule.keyword, 'i'))
    this.compiledPatterns.clear()
    for (const [pattern, regex] of compiled) this.compiledPatterns.set(pattern, regex)
    this.cachedBundle = bundle
  }
  private loadLegacy(): ArticleFilterRuleBundle {
    if (!existsSync(this.file)) return { schemaVersion: 1, rules: [], stats: { ...EMPTY_STATS } }
    return decode(readFileSync(this.file, 'utf8'))
  }
  // 正式环境与 Outbox 共用 SQLite；独立规则工具使用文件。
  private persist(raw: string): void {
    if (!this.database) return writeAtomicTextFile(this.file, raw)
    this.database.prepare(`INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run('article-filter.rules', raw, Date.now())
  }
  private write(value: ArticleFilterRuleBundle): ArticleFilterRuleBundle {
    const raw = JSON.stringify(value, null, 2)
    this.persist(raw)
    this.onChanged?.()
    this.refreshCache(value)
    this.cachedRawState = raw
    return structuredClone(value)
  }
}

export function matchArticleFilter(title:string,feedId:string,rules:ArticleFilterRule[],compiled = new Map<string, RegExp>()):ArticleFilterRule|null{return [...rules].filter((rule)=>rule.enabled&&(rule.feedId===null||rule.feedId===feedId)).sort((a,b)=>Number(b.feedId!==null)-Number(a.feedId!==null)).find((rule)=>rule.type==='KEYWORD'?title.toLocaleLowerCase().includes(rule.keyword.trim().toLocaleLowerCase()):(compiled.get(rule.keyword) ?? compileSafeRegex(rule.keyword,'i')).test(title))??null}
function validatePattern(keyword:string,type:ArticleFilterRuleType):void{if(!keyword.trim())throw new Error('过滤规则不能为空');if(type==='REGEX')assertSafeRegexPattern(keyword)}
function normalize(rules:ArticleFilterRule[]):ArticleFilterRule[]{const seen=new Set<string>();return rules.map((rule)=>({...rule,keyword:rule.keyword.trim(),feedId:rule.feedId??null,feedName:rule.feedName??null,type:rule.type==='REGEX'?'REGEX':'KEYWORD',enabled:rule.enabled!==false} as ArticleFilterRule)).filter((rule)=>{if(!rule.keyword)return false;const pattern=rule.type==='KEYWORD'?rule.keyword.toLocaleLowerCase():rule.keyword;const key=`${rule.feedId??''}\0${rule.type}\0${pattern}`;if(seen.has(key))return false;seen.add(key);return true})}
function decode(content:string):ArticleFilterRuleBundle{const parsed=JSON.parse(content) as Partial<ArticleFilterRuleBundle>;if((parsed.schemaVersion??1)!==1)throw new Error(`不支持的过滤规则版本：${parsed.schemaVersion}`);if(!Array.isArray(parsed.rules))throw new Error('过滤规则文件缺少 rules');for(const rule of parsed.rules){if(!rule||typeof rule.id!=='string'||typeof rule.keyword!=='string'||!['KEYWORD','REGEX'].includes(rule.type)|| (rule.enabled!==undefined&&typeof rule.enabled!=='boolean') || (rule.feedId!=null&&typeof rule.feedId!=='string') || (rule.feedName!=null&&typeof rule.feedName!=='string'))throw new Error('过滤规则格式非法');validatePattern(rule.keyword,rule.type)};if(parsed.stats!==undefined&&(!parsed.stats||typeof parsed.stats!=='object'||Array.isArray(parsed.stats)||(parsed.stats.totalFiltered!==undefined&&(!Number.isFinite(parsed.stats.totalFiltered)||parsed.stats.totalFiltered<0))||(parsed.stats.lastFilteredAt!=null&&(typeof parsed.stats.lastFilteredAt!=='number'||!Number.isFinite(parsed.stats.lastFilteredAt)))||(parsed.stats.lastMatchedRule!=null&&typeof parsed.stats.lastMatchedRule!=='string')))throw new Error('过滤统计格式非法');return{schemaVersion:1,rules:normalize(parsed.rules as ArticleFilterRule[]),stats:parsed.stats&&typeof parsed.stats==='object'?{totalFiltered:Number(parsed.stats.totalFiltered??0),lastFilteredAt:parsed.stats.lastFilteredAt??null,lastMatchedRule:parsed.stats.lastMatchedRule??null}:{...EMPTY_STATS}}}
