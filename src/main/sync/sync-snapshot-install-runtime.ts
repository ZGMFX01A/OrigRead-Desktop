import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { SqliteConfigDocument } from '../sources/config-document'
import { JsonRuleRepository } from '../sources/json/json-rule-repository'
import { RssHubSettingsRepository } from '../sources/rsshub/rsshub-settings-repository'
import { WebsiteRuleRepository } from '../sources/website/website-rule-repository'
import { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { SyncSnapshotBodies } from './sync-snapshot-bodies'
import { DesktopAiHistoryApplier } from './desktop-ai-history-applier'
import { DesktopSyncBusinessApplier } from './desktop-sync-business-applier'
import { SyncApplyCoordinator } from './sync-apply-coordinator'
import { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { DesktopSyncAliasResolver } from './sync-alias-protocol'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { SyncLocalLanePolicy } from './sync-local-lane-policy'
import { SyncIdentityRepository } from './sync-identity-repository'
import { LibraryRepository } from '../database/library-repository'
import type { InstallRepositories } from './sync-snapshot-install-model'

/** 主进程、Worker 与离线工具统一装配同库的身份、删除联动和正文引用。 */
export function createSnapshotInstaller(input: InstallRepositories & { library?: LibraryRepository }): DesktopSnapshotInstallService {
  const { database, state, articleFilters, websiteParsePreferences } = input
  const aliases = new DesktopSyncAliasResolver(database, state, localFeedId => {
    articleFilters?.deleteByFeed(localFeedId)
    websiteParsePreferences?.delete(localFeedId)
  })
  return new DesktopSnapshotInstallService({ ...input, aliases, policy: new SyncLocalLanePolicy(database), identities: new SyncIdentityRepository(database),
    blobs: new DesktopSyncBlobStateService(database), library: input.library ?? new LibraryRepository(database) })
}

/** Worker 组装与主进程相同的正式仓库及投影，无替代授权、模拟业务或额外协议。 */
export function snapshotInstallRuntime(input: { database: DatabaseSync; userData: string; blobRoot: string }): DesktopSnapshotInstallService {
  const db = input.database
  const document = (file: string) => new SqliteConfigDocument({ database: db, legacyFile: join(input.userData, file) })
  const filters = new ArticleFilterRepository(join(input.userData, 'article-filter-rules.json'), db)
  const website = new WebsiteRuleRepository(document('website-rules.json'))
  const json = new JsonRuleRepository(document('json-source-rules.json'))
  const rsshub = new RssHubSettingsRepository(db)
  const preferences = new WebsiteParsePreferenceRepository(document('website-parse-preferences.json'))
  const runtime = new SyncRuntimeRepository(db)
  const state = new SyncStateRepository(db)
  const blobs = new DesktopSyncLocalBlobStore(input.blobRoot)
  const ai = new DesktopAiHistoryApplier({
    database: db, runtime, state, identities: new SyncIdentityRepository(db), blobs: new DesktopSyncBlobStateService(db)
  }, new SyncSnapshotBodies(db, blobs))
  const business = new DesktopSyncBusinessApplier(db, state, {
    ai, files: blobs, filters, website, json, rsshub, preferences
  })
  const apply = new SyncApplyCoordinator(runtime, state, business)
  return createSnapshotInstaller({ database: db, runtime, state, articleFilters: filters, aiHistory: ai,
    businessApplier: business, websiteRules: website, jsonRules: json, rssHubSettings: rsshub,
    websiteParsePreferences: preferences, apply })
}
