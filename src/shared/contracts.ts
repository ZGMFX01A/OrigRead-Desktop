import type { PublicPairingStatusDto } from './sync-pairing-status'
import type { ArticleRecord, ArticleSearchResult, FeedArticleStats, FeedRecord, GroupRecord, LibrarySnapshot, RecentArticleRecord } from './library'
import type { DesktopSettings, DesktopSettingsPatch } from './settings'
import type { RssSubscriptionResult } from './rss'
import type { RssHubSettings } from './rsshub'
import type { JsonRule, JsonBindingProbe } from './json-source'
import type { WebsiteInspectionResult, WebsiteParseCandidate, WebsiteRule } from './website'
import type { SourceDiscoveryProgress, SourceDiscoveryResult, SourceSubscriptionResult } from './source-discovery'
import type { SourceSyncBatchResult, SourceSyncItemResult } from './source-sync'
import type { FullContentFetchResult, ReaderArticleContent } from './reader'
import type { SyncRuntimeState } from './sync-runtime'
import type { SyncDesktopRunResult, SyncDesktopStatus, SyncDiscoverySnapshot, SyncEndpointConfig, SyncEndpointInput, SyncManualResult, SyncNetworkDiagnostics, SyncPairingReset, SyncPeerRegistration, SyncRunHistorySummary, SyncTrustedDeviceSummary } from './sync-control'
import type {
  OriginalArticleViewState,
  OriginalNavigationAction,
  OriginalViewBounds
} from './original-view'
import type { AiProviderPatch, AiProviderTestResult, AiSettings, AiSettingsPatch, AiSummaryDocument, AiSummaryProgress, AiSummaryRequestOptions, AiSummaryStreamUpdate } from './ai'
import type { DeepLUsage, TranslationDocument, TranslationProviderPatch, TranslationProviderTestResult, TranslationSettings, TranslationSettingsPatch, TranslationTarget, ListTranslationRequest, ListTranslationProgress, ListTranslationSnapshot } from './translation'
import type { ArticleFilterRule, ArticleFilterSnapshot, ArticleFilterRuleType } from './filter-rules'
import type { ConfigurationBackupFileResult } from './configuration-backup'
import type { FeedCatalogSnapshot } from './source-catalog'
import type { AiGeneratedRuleKind, AiRuleGenerationOptions, AiGeneratedRulePreview, AiRuleGenerationProgress } from './ai-rule'
import type { ReaderFontEntry, ReaderFontFileResult } from './reader-font'
import type { OpmlExportFileResult, OpmlImportFileResult } from './opml'
import type { UpdateCheckResult, UpdateDownloadResult } from './update'
import type { AccountConnectionTestResult, AccountCreateInput, AccountPatch, AccountRecord, AccountSnapshot } from './account'
import type { LlmChatDataApi } from './llm-ipc'
import type { LlmCustomizationSettings, LlmCustomizationSettingsPatch } from './llm-customization'
import type { LlmQuickMessage } from './llm-quick-message'
import type { LlmSkillCreateRequest, LlmSkillImportFileResult, LlmSkillManagementSnapshot, LlmSkillPreview, LlmSkillTask } from './llm-skill'
import type { WebSearchProviderKind, WebSearchProviderPatch, WebSearchProviderTestResult, WebSearchSettings, WebSearchSettingsPatch } from './web-search'
import type {
  McpConnectionSnapshot,
  McpLocalServerPatch,
  McpLocalServerTestResult,
  McpLocalSettings,
  McpRemoteServerPatch,
  McpRemoteServerTestResult,
  McpRemoteSettings,
  McpToolCatalogSnapshot
} from './mcp'

export type { RecentArticleRecord } from './library'

export interface WebsiteSourceRuleSettings {
  feedId: string
  preferredRuleId: string | null
  preferredRuleName: string | null
  dynamicRenderingEnabled: boolean
  cachedAutomaticRuleId: string | null
  cachedAutomaticRuleName: string | null
}

export interface AppInfo {
  version: string
  locale: string
  platform: string
  arch: string
}

export interface FeedSettingsPatch {
  name?: string
  url?: string
  groupId?: string
  isNotification?: boolean
  isFullContent?: boolean
  isBrowser?: boolean
}

export interface ArticleListOptions {
  limit?: number
  isUnread?: boolean
}

export interface OrigReadDesktopApi extends LlmChatDataApi {
  getAppInfo(): Promise<AppInfo>
  getLibrarySnapshot(): Promise<LibrarySnapshot>
  listFeeds(): Promise<FeedRecord[]>
  listGroups(): Promise<GroupRecord[]>
  /** List APIs return metadata with null body fields. Reader loads content through getReaderContent. */
  listArticles(options?: ArticleListOptions): Promise<ArticleRecord[]>
  listArticles(limit?: number, options?: ArticleListOptions): Promise<ArticleRecord[]>
  getArticleById(articleId: string): Promise<ArticleRecord | null>
  getArticleSummaryById(articleId: string): Promise<ArticleRecord | null>
  searchArticles(query: string, limit?: number): Promise<ArticleSearchResult[]>
  /** Metadata only, including null contentHtml/fullContentHtml. No per-source row limit. */
  listArticlesByFeed(feedId: string): Promise<ArticleRecord[]>
  listArticlesByGroup(groupId: string): Promise<ArticleRecord[]>
  listFeedArticleStats(): Promise<FeedArticleStats[]>
  recordArticleOpened(articleId: string): Promise<void>
  listRecentArticles(limit?: number): Promise<RecentArticleRecord[]>
  clearReadingHistory(): Promise<void>
  setArticleUnread(articleId: string, unread: boolean): Promise<void>
  setArticleStarred(articleId: string, starred: boolean): Promise<void>
  getAccounts(): Promise<AccountSnapshot>
  addAccount(input: AccountCreateInput): Promise<AccountRecord>
  updateAccount(patch: AccountPatch): Promise<AccountRecord>
  switchAccount(accountId: number): Promise<AccountRecord>
  deleteAccount(accountId: number): Promise<AccountRecord>
  testAccountConnection(accountId: number): Promise<AccountConnectionTestResult>
  clearAccountArticles(accountId: number): Promise<void>
  importAccountClientCertificate(accountId: number, passphrase: string): Promise<AccountRecord | null>
  clearAccountClientCertificate(accountId: number): Promise<AccountRecord>
  addGroup(name: string, parentId?: string | null): Promise<GroupRecord[]>
  renameGroup(groupId: string, name: string): Promise<GroupRecord>
  moveGroup(groupId: string, parentId?: string | null): Promise<GroupRecord>
  updateFeedSettings(feedId: string, patch: FeedSettingsPatch): Promise<FeedRecord>
  clearFeedArticles(feedId: string): Promise<void>
  deleteFeed(feedId: string): Promise<void>
  reloadFeedIcon(feedId: string): Promise<FeedRecord>
  getSettings(): Promise<DesktopSettings>
  updateSettings(patch: DesktopSettingsPatch): Promise<DesktopSettings>
  getUpdateState(): Promise<UpdateCheckResult | null>
  checkForUpdates(language: 'zh' | 'en'): Promise<UpdateCheckResult>
  downloadUpdateAsset(assetId: number): Promise<UpdateDownloadResult>
  launchDownloadedUpdate(): Promise<void>
  listReaderFonts(): Promise<ReaderFontEntry[]>
  importReaderFont(): Promise<ReaderFontFileResult>
  deleteReaderFont(id: string): Promise<ReaderFontEntry[]>
  addRssSource(inputUrl: string): Promise<RssSubscriptionResult>
  refreshRssSource(feedId: string): Promise<{ feedId: string; fetchedArticles: number; insertedArticles: number }>
  getRssHubSettings(): Promise<RssHubSettings>
  setRssHubEnabled(enabled: boolean): Promise<RssHubSettings>
  addRssHubInstance(url: string): Promise<RssHubSettings>
  setRssHubInstanceEnabled(id: string, enabled: boolean): Promise<RssHubSettings>
  deleteRssHubInstance(id: string): Promise<RssHubSettings>
  testRssHubInstance(url: string): Promise<{ ok: boolean; error: string | null }>
  restoreDefaultRssHubSettings(): Promise<RssHubSettings>
  getSourceCatalog(): Promise<FeedCatalogSnapshot>
  listJsonRules(): Promise<JsonRule[]>
  probeJsonSourceBinding(feedId: string, url: string, requestId: string): Promise<JsonBindingProbe>
  confirmJsonSourceBinding(feedId: string, requestId: string, candidateId: string): Promise<FeedRecord>
  cancelJsonSourceBindingProbe(requestId: string): Promise<boolean>
  listJsonRulesForUrl(url: string): Promise<JsonRule[]>
  importJsonRules(content: string): Promise<number>
  exportJsonRules(): Promise<string>
  exportJsonRuleTemplate(): Promise<string>
  setJsonRuleEnabled(id: string, enabled: boolean): Promise<void>
  deleteJsonRule(id: string): Promise<void>
  getRuleGuide(kind: 'website' | 'json', language: 'zh' | 'en'): Promise<string>
  getUserGuide(language: 'zh' | 'en'): Promise<string>
  generateAiRule(kind: AiGeneratedRuleKind, url: string, options?: AiRuleGenerationOptions): Promise<AiGeneratedRulePreview>
  saveAiGeneratedRule(previewId: string): Promise<void>
  onAiRuleProgress(listener: (progress: AiRuleGenerationProgress) => void): () => void
  exportRuleTemplateFile(kind: 'website' | 'json'): Promise<{ ok:boolean;cancelled:boolean;path:string|null;error:string|null }>
  inspectWebsiteStatic(url: string): Promise<WebsiteInspectionResult>
  inspectWebsiteDynamic(url: string): Promise<WebsiteInspectionResult>
  refreshWebsiteSource(feedId: string): Promise<{ feedId: string; fetchedArticles: number; insertedArticles: number; deletedArticles: number }>
  listWebsiteRules(): Promise<WebsiteRule[]>
  listWebsiteRulesForUrl(url: string): Promise<WebsiteRule[]>
  importWebsiteRules(content: string): Promise<number>
  exportWebsiteRules(): Promise<string>
  exportWebsiteRuleTemplate(): Promise<string>
  setWebsiteRuleEnabled(id: string, enabled: boolean): Promise<void>
  deleteWebsiteRule(id: string): Promise<void>
  testWebsiteRule(url: string): Promise<{ ok:boolean;articleCount:number;error:string|null }>
  discoverSource(url: string, requestId: string): Promise<SourceDiscoveryResult>
  cancelSourceDiscovery(requestId: string): Promise<boolean>
  onSourceDiscoveryProgress(listener: (progress: SourceDiscoveryProgress) => void): () => void
  subscribeSource(discoveryId: string, candidateIds: string[]): Promise<SourceSubscriptionResult[]>
  refreshJsonSource(feedId: string): Promise<{ feedId: string; fetchedArticles: number; insertedArticles: number }>
  refreshSource(feedId: string): Promise<SourceSyncItemResult>
  refreshGroup(groupId: string): Promise<SourceSyncBatchResult>
  refreshAllSources(): Promise<SourceSyncBatchResult>
  getSyncRuntimeState(): Promise<SyncRuntimeState>
  onSyncRuntimeStateChanged(listener: (state: SyncRuntimeState) => void): () => void
  /** 局域网业务投影发生变化后，刷新当前账户的阅读界面。 */
  onSyncLibraryChanged(listener: () => void): () => void
  getSyncStatus(): Promise<SyncDesktopStatus>
  getSyncRunHistory(limit?: number): Promise<SyncRunHistorySummary[]>
  activateSyncGenesis(): Promise<{ syncSpaceId: string; genesisSessionId: string; genesisBaselineId: string; crossDbCutId: string; snapshotBundleId: string; capturedAt: number; tailOperationsBuilt: number }>
  configureSyncEndpoint(input: SyncEndpointInput): Promise<SyncEndpointConfig>
  removeSyncEndpoint(endpointId: string): Promise<void>
  registerSyncPeer(input: SyncPeerRegistration): Promise<{ fingerprint: string }>
  syncNow(endpointId: string): Promise<SyncDesktopRunResult>
  discoverSyncPeers(timeoutMs?: number): Promise<SyncDiscoverySnapshot>
  toggleLanSync(enabled: boolean): Promise<{ enabled: boolean; port: number | null }>
  initiateSyncPairing(targetHost: string, targetPort: number, localBindAddress?: string): Promise<PublicPairingStatusDto>
  confirmSyncPairing(sessionId: string): Promise<PublicPairingStatusDto>
  listSyncPairingSessions(): Promise<PublicPairingStatusDto[]>
  cancelSyncPairing(sessionId: string): Promise<void>
  listSyncTrustedDevices(): Promise<SyncTrustedDeviceSummary[]>
  revokeSyncTrustedDevice(deviceId: string): Promise<void>
  connectManualSyncPeer(urlOrHost: string): Promise<SyncManualResult>
  getSyncDiagnostics(): Promise<SyncNetworkDiagnostics>
  onSyncPairingReset(listener: (reason: SyncPairingReset) => void): () => void
  onSyncPairingUpdated(listener: (session: PublicPairingStatusDto) => void): () => void
  getReaderContent(articleId: string, preferFull?: boolean): Promise<ReaderArticleContent>
  fetchFullContent(articleId: string, requestId?: string): Promise<FullContentFetchResult>
  cancelFullContent(articleId: string, requestId?: string): Promise<boolean>
  getAiSettings(): Promise<AiSettings>
  revealAiApiKey(providerId: string): Promise<string>
  updateAiSettings(patch: AiSettingsPatch): Promise<AiSettings>
  addAiProvider(): Promise<AiSettings>
  updateAiProvider(patch: AiProviderPatch): Promise<AiSettings>
  removeAiProvider(providerId: string): Promise<AiSettings>
  refreshAiModels(providerId: string, draftApiKey?: string): Promise<string[]>
  testAiProvider(providerId: string): Promise<AiProviderTestResult>
  getWebSearchSettings(): Promise<WebSearchSettings>
  revealWebSearchApiKey(providerId: string): Promise<string>
  updateWebSearchSettings(patch: WebSearchSettingsPatch): Promise<WebSearchSettings>
  addWebSearchProvider(kind: WebSearchProviderKind): Promise<WebSearchSettings>
  updateWebSearchProvider(patch: WebSearchProviderPatch): Promise<WebSearchSettings>
  removeWebSearchProvider(providerId: string): Promise<WebSearchSettings>
  testWebSearchProvider(providerId: string): Promise<WebSearchProviderTestResult>
  getMcpRemoteSettings(): Promise<McpRemoteSettings>
  revealMcpRemoteCredential(serverId: string): Promise<string>
  getMcpConnectionStates(): Promise<McpConnectionSnapshot[]>
  addMcpRemoteServer(): Promise<McpRemoteSettings>
  updateMcpRemoteServer(patch: McpRemoteServerPatch): Promise<McpRemoteSettings>
  removeMcpRemoteServer(serverId: string): Promise<McpRemoteSettings>
  testMcpRemoteServer(serverId: string): Promise<McpRemoteServerTestResult>
  connectMcpRemoteServer(serverId: string): Promise<McpConnectionSnapshot>
  authorizeMcpRemoteServer(serverId: string): Promise<McpConnectionSnapshot>
  disconnectMcpRemoteServer(serverId: string): Promise<void>
  getMcpLocalSettings(): Promise<McpLocalSettings>
  revealMcpLocalEnvironment(serverId: string): Promise<string>
  getMcpLocalConnectionStates(): Promise<McpConnectionSnapshot[]>
  addMcpLocalServer(): Promise<McpLocalSettings>
  updateMcpLocalServer(patch: McpLocalServerPatch): Promise<McpLocalSettings>
  removeMcpLocalServer(serverId: string): Promise<McpLocalSettings>
  testMcpLocalServer(serverId: string): Promise<McpLocalServerTestResult>
  connectMcpLocalServer(serverId: string): Promise<McpConnectionSnapshot>
  disconnectMcpLocalServer(serverId: string): Promise<void>
  getMcpToolCatalog(): Promise<McpToolCatalogSnapshot>
  refreshMcpToolCatalog(serverId: string): Promise<McpToolCatalogSnapshot>
  summarizeArticle(articleId: string, forceRefresh?: boolean, options?: AiSummaryRequestOptions): Promise<AiSummaryDocument>
  stopAiSummary(articleId: string): Promise<boolean>
  onAiSummaryProgress(listener: (progress: AiSummaryProgress) => void): () => void
  onAiSummaryStreamUpdate(listener: (update: AiSummaryStreamUpdate) => void): () => void
  getLlmCustomizationSettings(): Promise<LlmCustomizationSettings>
  updateLlmCustomizationSettings(patch: LlmCustomizationSettingsPatch): Promise<LlmCustomizationSettings>
  getLlmSkills(): Promise<LlmSkillManagementSnapshot>
  importLlmSkill(): Promise<LlmSkillImportFileResult>
  createLlmSkill(request: LlmSkillCreateRequest): Promise<LlmSkillImportFileResult>
  getLlmSkillPreview(skillId: string): Promise<LlmSkillPreview>
  setLlmSkillEnabled(skillId: string, enabled: boolean): Promise<LlmSkillManagementSnapshot>
  deleteLlmSkill(skillId: string): Promise<LlmSkillManagementSnapshot>
  setLlmSkillBinding(task: LlmSkillTask, skillId: string | null): Promise<LlmSkillManagementSnapshot>
  getLlmQuickMessages(language: 'zh' | 'en'): Promise<LlmQuickMessage[]>
  createLlmQuickMessage(title: string, content: string, language: 'zh' | 'en'): Promise<LlmQuickMessage[]>
  updateLlmQuickMessage(id: string, title: string, content: string, language: 'zh' | 'en'): Promise<LlmQuickMessage[]>
  setLlmQuickMessageEnabled(id: string, enabled: boolean, language: 'zh' | 'en'): Promise<LlmQuickMessage[]>
  deleteLlmQuickMessage(id: string, language: 'zh' | 'en'): Promise<LlmQuickMessage[]>
  moveLlmQuickMessage(id: string, direction: -1 | 1, language: 'zh' | 'en'): Promise<LlmQuickMessage[]>
  getTranslationSettings(): Promise<TranslationSettings>
  getTranslationApiKey(type: TranslationProviderPatch['type']): Promise<string>
  updateTranslationSettings(patch: TranslationSettingsPatch): Promise<TranslationSettings>
  updateTranslationProvider(patch: TranslationProviderPatch): Promise<TranslationSettings>
  testTranslationProvider(type: TranslationProviderPatch['type']): Promise<TranslationProviderTestResult>
  getDeepLUsage(): Promise<DeepLUsage>
  translateArticle(articleId: string, target?: TranslationTarget, forceRefresh?: boolean, requestId?: string): Promise<TranslationDocument>
  stopTranslation(articleId: string, requestId?: string): Promise<boolean>
  restoreArticleTranslation(articleId: string): Promise<TranslationDocument | null>
  restoreListTranslations(accountId: number, articleIds: string[]): Promise<ListTranslationSnapshot>
  translateList(request: ListTranslationRequest): Promise<ListTranslationProgress>
  stopListTranslation(requestId: string): Promise<boolean>
  setTranslationVisible(accountId: number, articleId: string, kind: 'LIST' | 'FULL', key: string, show: boolean): Promise<boolean>
  onListTranslationProgress(listener: (progress: ListTranslationProgress) => void): () => void
  onTranslationChanged(listener: () => void): () => void
  getArticleFilters(): Promise<ArticleFilterSnapshot>
  addArticleFilter(keyword: string, type: ArticleFilterRuleType, feedId?: string | null): Promise<ArticleFilterSnapshot>
  setArticleFilterEnabled(id: string, enabled: boolean): Promise<ArticleFilterSnapshot>
  deleteArticleFilter(id: string): Promise<ArticleFilterSnapshot>
  getWebsiteSourceRuleSettings(feedId: string): Promise<WebsiteSourceRuleSettings | null>
  evaluateWebsiteSourceRules(feedId: string): Promise<WebsiteParseCandidate[]>
  setWebsiteSourcePreferredRule(feedId: string, ruleId: string | null): Promise<WebsiteSourceRuleSettings>
  setWebsiteSourceDynamicRendering(feedId: string, enabled: boolean): Promise<WebsiteSourceRuleSettings>
  importOpml(): Promise<OpmlImportFileResult>
  exportOpml(attachInfo?: boolean): Promise<OpmlExportFileResult>
  onWebDavChanged(listener: (settings: import('./webdav').DavSettings) => void): () => void
  webdav(action: import('./webdav').DavAction): Promise<import('./webdav').DavResult>
  exportConfigurationBackup(password?: string): Promise<ConfigurationBackupFileResult>
  restoreConfigurationBackup(password?: string): Promise<ConfigurationBackupFileResult>
  importRuleFile(kind: 'website' | 'json' | 'filter'): Promise<{ ok:boolean;cancelled:boolean;count:number;error:string|null }>
  exportRuleFile(kind: 'website' | 'json' | 'filter'): Promise<{ ok:boolean;cancelled:boolean;path:string|null;error:string|null }>
  openOriginalArticle(url: string, bounds: OriginalViewBounds): Promise<OriginalArticleViewState>
  updateOriginalArticleBounds(bounds: OriginalViewBounds): Promise<void>
  navigateOriginalArticle(action: OriginalNavigationAction): Promise<OriginalArticleViewState>
  closeOriginalArticle(): Promise<void>
  getOriginalArticleState(): Promise<OriginalArticleViewState>
  onOriginalArticleStateChanged(listener: (state: OriginalArticleViewState) => void): () => void
  openExternalUrl(url: string): Promise<void>
}

export const IPC_CHANNELS = {
  getAppInfo: 'app:get-info',
  getLibrarySnapshot: 'library:get-snapshot',
  listFeeds: 'library:list-feeds',
  listGroups: 'library:list-groups',
  listArticles: 'library:list-articles',
  getArticleById: 'library:get-article-by-id',
  getArticleSummaryById: 'library:get-article-summary-by-id',
  searchArticles: 'library:search-articles',
  listArticlesByFeed: 'library:list-articles-by-feed',
  listArticlesByGroup: 'library:list-articles-by-group',
  listFeedArticleStats: 'library:list-feed-article-stats',
  recordArticleOpened: 'library:record-article-opened',
  listRecentArticles: 'library:list-recent-articles',
  clearReadingHistory: 'library:clear-reading-history',
  setArticleUnread: 'library:set-article-unread',
  setArticleStarred: 'library:set-article-starred',
  getAccounts: 'account:list',
  addAccount: 'account:add',
  updateAccount: 'account:update',
  switchAccount: 'account:switch',
  deleteAccount: 'account:delete',
  testAccountConnection: 'account:test',
  clearAccountArticles: 'account:clear-articles',
  importAccountClientCertificate: 'account:client-certificate:import',
  clearAccountClientCertificate: 'account:client-certificate:clear',
  addGroup: 'library:add-group',
  renameGroup: 'library:rename-group',
  moveGroup: 'library:move-group',
  updateFeedSettings: 'library:feed:update-settings',
  clearFeedArticles: 'library:feed:clear-articles',
  deleteFeed: 'library:feed:delete',
  reloadFeedIcon: 'library:feed:reload-icon',
  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  getUpdateState: 'update:get-state',
  checkForUpdates: 'update:check',
  downloadUpdateAsset: 'update:download-asset',
  launchDownloadedUpdate: 'update:launch-downloaded',
  listReaderFonts: 'reader-font:list',
  importReaderFont: 'reader-font:import',
  deleteReaderFont: 'reader-font:delete',
  addRssSource: 'rss:add-source',
  refreshRssSource: 'rss:refresh-source',
  getRssHubSettings: 'rsshub:settings:get',
  setRssHubEnabled: 'rsshub:settings:set-enabled',
  addRssHubInstance: 'rsshub:instance:add',
  setRssHubInstanceEnabled: 'rsshub:instance:set-enabled',
  deleteRssHubInstance: 'rsshub:instance:delete',
  testRssHubInstance: 'rsshub:instance:test',
  restoreDefaultRssHubSettings: 'rsshub:settings:restore-default',
  getSourceCatalog: 'source:catalog:get',
  listJsonRules: 'json:rules:list',
  probeJsonSourceBinding: 'json:source:probe-binding',
  confirmJsonSourceBinding: 'json:source:confirm-binding',
  cancelJsonSourceBindingProbe: 'json:source:cancel-binding-probe',
  listJsonRulesForUrl: 'json:rules:list-for-url',
  importJsonRules: 'json:rules:import',
  exportJsonRules: 'json:rules:export',
  exportJsonRuleTemplate: 'json:rules:export-template',
  setJsonRuleEnabled: 'json:rules:set-enabled',
  deleteJsonRule: 'json:rules:delete',
  getRuleGuide: 'rules:guide:get',
  getUserGuide: 'user-guide:get',
  generateAiRule: 'rules:ai:generate',
  saveAiGeneratedRule: 'rules:ai:save',
  aiRuleProgress: 'rules:ai:progress',
  exportRuleTemplateFile: 'rules:template:export-file',
  inspectWebsiteStatic: 'website:inspect-static',
  inspectWebsiteDynamic: 'website:inspect-dynamic',
  refreshWebsiteSource: 'website:refresh-source',
  listWebsiteRules: 'website:rules:list',
  listWebsiteRulesForUrl: 'website:rules:list-for-url',
  importWebsiteRules: 'website:rules:import',
  exportWebsiteRules: 'website:rules:export',
  exportWebsiteRuleTemplate: 'website:rules:export-template',
  setWebsiteRuleEnabled: 'website:rules:set-enabled',
  deleteWebsiteRule: 'website:rules:delete',
  testWebsiteRule: 'website:rules:test',
  discoverSource: 'source:discover',
  cancelSourceDiscovery: 'source:discover-cancel',
  sourceDiscoveryProgress: 'source:discover-progress',
  subscribeSource: 'source:subscribe',
  refreshJsonSource: 'json:refresh-source',
  refreshSource: 'source:refresh',
  refreshGroup: 'source:refresh-group',
  refreshAllSources: 'source:refresh-all',
  getSyncRuntimeState: 'sync:get-runtime-state',
  syncRuntimeStateChanged: 'sync:runtime-state-changed',
  /** LAN 的业务刷新独立于 RSS 定时刷新状态。 */
  syncLibraryChanged: 'sync:library-changed',
  /** 主窗口报告已恢复联网，让云端点结束故障退避。 */
  syncNetworkRestored: 'sync:network-restored',
  getSyncStatus: 'sync:get-status',
  getSyncRunHistory: 'sync:get-run-history',
  activateSyncGenesis: 'sync:activate-genesis',
  configureSyncEndpoint: 'sync:endpoint:configure',
  removeSyncEndpoint: 'sync:endpoint:remove',
  registerSyncPeer: 'sync:peer:register',
  syncNow: 'sync:run-now',
  discoverSyncPeers: 'sync:discover-peers',
  toggleLanSync: 'sync:lan:toggle',
  initiateSyncPairing: 'sync:pairing:initiate',
  confirmSyncPairing: 'sync:pairing:confirm',
  cancelSyncPairing: 'sync:pairing:cancel',
  listSyncTrustedDevices: 'sync:trusted-devices:list',
  revokeSyncTrustedDevice: 'sync:trusted-devices:revoke',
  connectManualSyncPeer: 'sync:manual-peer:connect',
  getSyncDiagnostics: 'sync:diagnostics:get',
  syncPairingUpdated: 'sync:pairing:updated',
  syncPairingReset: 'sync:pairing:reset',
  listSyncPairingSessions: 'sync:pairing:list',
  getReaderContent: 'reader:get-content',
  fetchFullContent: 'reader:fetch-full-content',
  cancelFullContent: 'reader:cancel-full-content',
  getAiSettings: 'ai:settings:get',
  revealAiApiKey: 'ai:provider:reveal-api-key',
  updateAiSettings: 'ai:settings:update',
  addAiProvider: 'ai:provider:add',
  updateAiProvider: 'ai:provider:update',
  removeAiProvider: 'ai:provider:remove',
  refreshAiModels: 'ai:provider:models',
  testAiProvider: 'ai:provider:test',
  getWebSearchSettings: 'web-search:settings:get',
  revealWebSearchApiKey: 'web-search:provider:reveal-api-key',
  updateWebSearchSettings: 'web-search:settings:update',
  addWebSearchProvider: 'web-search:provider:add',
  updateWebSearchProvider: 'web-search:provider:update',
  removeWebSearchProvider: 'web-search:provider:remove',
  testWebSearchProvider: 'web-search:provider:test',
  getMcpRemoteSettings: 'mcp:remote:settings:get',
  revealMcpRemoteCredential: 'mcp:remote:credential:reveal',
  getMcpConnectionStates: 'mcp:remote:connections:get',
  addMcpRemoteServer: 'mcp:remote:server:add',
  updateMcpRemoteServer: 'mcp:remote:server:update',
  removeMcpRemoteServer: 'mcp:remote:server:remove',
  testMcpRemoteServer: 'mcp:remote:server:test',
  connectMcpRemoteServer: 'mcp:remote:server:connect',
  authorizeMcpRemoteServer: 'mcp:remote:server:authorize',
  disconnectMcpRemoteServer: 'mcp:remote:server:disconnect',
  getMcpLocalSettings: 'mcp:local:settings:get',
  revealMcpLocalEnvironment: 'mcp:local:environment:reveal',
  getMcpLocalConnectionStates: 'mcp:local:connections:get',
  addMcpLocalServer: 'mcp:local:server:add',
  updateMcpLocalServer: 'mcp:local:server:update',
  removeMcpLocalServer: 'mcp:local:server:remove',
  testMcpLocalServer: 'mcp:local:server:test',
  connectMcpLocalServer: 'mcp:local:server:connect',
  disconnectMcpLocalServer: 'mcp:local:server:disconnect',
  getMcpToolCatalog: 'mcp:tools:catalog:get',
  refreshMcpToolCatalog: 'mcp:tools:catalog:refresh',
  summarizeArticle: 'ai:summary:generate',
  stopAiSummary: 'ai:summary:stop',
  aiSummaryProgress: 'ai:summary:progress',
  aiSummaryStreamUpdate: 'ai:summary:stream-update',
  getLlmCustomizationSettings: 'llm:customization:get',
  updateLlmCustomizationSettings: 'llm:customization:update',
  getLlmSkills: 'llm:skills:get',
  importLlmSkill: 'llm:skills:import',
  createLlmSkill: 'llm:skills:create',
  getLlmSkillPreview: 'llm:skills:preview',
  setLlmSkillEnabled: 'llm:skills:set-enabled',
  deleteLlmSkill: 'llm:skills:delete',
  setLlmSkillBinding: 'llm:skills:set-binding',
  getLlmQuickMessages: 'llm:quick-messages:get',
  createLlmQuickMessage: 'llm:quick-messages:create',
  updateLlmQuickMessage: 'llm:quick-messages:update',
  setLlmQuickMessageEnabled: 'llm:quick-messages:set-enabled',
  deleteLlmQuickMessage: 'llm:quick-messages:delete',
  moveLlmQuickMessage: 'llm:quick-messages:move',
  listLlmConversations: 'llm:conversation:list',
  createLlmConversation: 'llm:conversation:create',
  updateLlmConversation: 'llm:conversation:update',
  deleteLlmConversation: 'llm:conversation:delete',
  listLlmArticleContextCandidates: 'llm:conversation-articles:candidates',
  getLlmConversationArticles: 'llm:conversation-articles:get',
  replaceLlmConversationArticles: 'llm:conversation-articles:replace',
  getLlmMessages: 'llm:message:list',
  appendLlmUserMessage: 'llm:message:append-user',
  getLlmToolActivity: 'llm:tool-activity:list',
  resolveLlmToolApproval: 'llm:tool-approval:resolve',
  listLlmManualTools: 'llm:manual-tool:list',
  executeLlmManualTool: 'llm:manual-tool:execute',
  discardLlmManualToolContext: 'llm:manual-tool:discard-context',
  getLlmAssistantEvidence: 'llm:evidence:get-assistant',
  getLlmRestorableCitation: 'llm:evidence:get-restorable',
  startLlmExecution: 'llm:execution:start',
  cancelLlmExecution: 'llm:execution:cancel',
  llmExecutionEvent: 'llm:execution:event',
  getTranslationSettings: 'translation:settings:get',
  getTranslationApiKey: 'translation:provider:get-api-key',
  updateTranslationSettings: 'translation:settings:update',
  updateTranslationProvider: 'translation:provider:update',
  testTranslationProvider: 'translation:provider:test',
  getDeepLUsage: 'translation:deepl:usage',
  translateArticle: 'translation:article:translate',
  stopTranslation: 'translation:article:stop',
  restoreArticleTranslation: 'translation:article:restore',
  restoreListTranslations: 'translation:list:restore',
  translateList: 'translation:list:translate',
  stopListTranslation: 'translation:list:stop',
  setTranslationVisible: 'translation:visible',
  listTranslationProgress: 'translation:list:progress',
  translationChanged: 'translation:changed',
  getArticleFilters: 'rules:filter:list',
  addArticleFilter: 'rules:filter:add',
  setArticleFilterEnabled: 'rules:filter:set-enabled',
  deleteArticleFilter: 'rules:filter:delete',
  getWebsiteSourceRuleSettings: 'rules:source:get',
  evaluateWebsiteSourceRules: 'rules:source:evaluate',
  setWebsiteSourcePreferredRule: 'rules:source:set-preferred',
  setWebsiteSourceDynamicRendering: 'rules:source:set-dynamic',
  importOpml: 'opml:import',
  exportOpml: 'opml:export',
  webdavChanged: 'backup:webdav-changed',
  webdav: 'backup:webdav',
  exportConfigurationBackup: 'backup:export',
  restoreConfigurationBackup: 'backup:restore',
  importRuleFile: 'rules:file:import',
  exportRuleFile: 'rules:file:export',
  openOriginalArticle: 'reader:original:open',
  updateOriginalArticleBounds: 'reader:original:update-bounds',
  navigateOriginalArticle: 'reader:original:navigate',
  closeOriginalArticle: 'reader:original:close',
  getOriginalArticleState: 'reader:original:get-state',
  originalArticleStateChanged: 'reader:original:state-changed',
  openExternalUrl: 'shell:open-external'
} as const
