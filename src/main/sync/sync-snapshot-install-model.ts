import type { LegacySources } from './sync-legacy-working-evidence'
import type { SyncLocalLanePolicy } from './sync-local-lane-policy'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncSnapshotBundleWire, SyncSnapshotShardWire } from '../../shared/sync-protocol'
import type { SyncEntityType } from '../../shared/sync-identity'
import type { LibraryRepository } from '../database/library-repository'
import type { ArticleFilterRepository } from '../filter/article-filter-repository'
import type { JsonRuleRepository } from '../sources/json/json-rule-repository'
import type { RssHubSettingsRepository } from '../sources/rsshub/rsshub-settings-repository'
import type { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import type { WebsiteRuleRepository } from '../sources/website/website-rule-repository'
import type { DesktopAiHistoryApplier } from './desktop-ai-history-applier'
import type { DesktopSyncBusinessApplier } from './desktop-sync-business-applier'
import type { DesktopSyncAliasResolver } from './sync-alias-protocol'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import type { DesktopSyncBlobStateService } from './sync-blob-state'
import type { SyncIdentityRepository } from './sync-identity-repository'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'

export class SnapshotCorruptedError extends Error {
  readonly code = 'SNAPSHOT_CORRUPTED' as const
}

export class SnapshotDependencyMissingError extends Error {
  readonly code = 'SNAPSHOT_DEPENDENCY_MISSING' as const
}

export class SyncRebaseUnsafeError extends Error {
  readonly code = 'REBASE_UNSAFE' as const
}

export class SyncLocalRecoverySnapshotRequiredError extends Error {
  readonly code = 'LOCAL_RECOVERY_REQUIRED' as const

  /** 反向合并只能沿用本次安装已经核实的原操作，不能取下一轮移动后的头。 */
  constructor(message: string, readonly verified?: LegacySources, options?: ErrorOptions) {
    super(message, options)
  }
}

export interface SnapshotInstallResult {
  snapshotBundleId: string
  syncSpaceId: string
  materializedEntities: number
  rebasedLanes: string[]
}

export interface InstallOptions {
  readonly now?: number
  readonly selectedLanes?: ReadonlySet<string>
}

export interface PagedSource {
  readonly manifest: SyncPagedSnapshotManifest
  readonly store: SyncPagedSnapshotStore
}

export interface InstallScope {
  readonly localAccountId: number
  readonly syncSpaceId: string
  readonly snapshotBundleId: string
  readonly now: number
}

export interface LegacyInstall extends InstallScope {
  readonly bundle: SyncSnapshotBundleWire
  readonly selected: ReadonlySet<string>
  readonly lanes: readonly string[]
  load(lane: string): SyncSnapshotShardWire
}

export interface SnapshotTombstone {
  entityType: SyncEntityType
  entitySyncId: string
  generation?: number
  versionToken?: string
  deletedAt?: number
}

export interface SnapshotDeleteScope extends InstallScope {
  hasEntity(type: string, id: string, generation: number): boolean
}

/** 同步状态、配置仓库与外部正文由调用环境组装，离线工具可仅安装已启用的域。 */
export interface InstallRepositories {
  readonly database: DatabaseSync
  readonly runtime: SyncRuntimeRepository
  readonly state: SyncStateRepository
  readonly articleFilters?: ArticleFilterRepository
  readonly aiHistory?: DesktopAiHistoryApplier
  readonly businessApplier?: Pick<DesktopSyncBusinessApplier, 'apply' | 'blobs'>
  readonly websiteRules?: WebsiteRuleRepository
  readonly jsonRules?: JsonRuleRepository
  readonly rssHubSettings?: RssHubSettingsRepository
  readonly websiteParsePreferences?: WebsiteParsePreferenceRepository
  readonly apply?: SyncApplyCoordinator
}

/** 只建立一次连接级依赖，旧包与分页按同一套本机身份和别名规则写入。 */
export interface InstallDependencies extends InstallRepositories {
  readonly policy: Pick<SyncLocalLanePolicy, 'read'>
  readonly identities: SyncIdentityRepository
  readonly aliases: DesktopSyncAliasResolver
  readonly blobs: DesktopSyncBlobStateService
  readonly library: Pick<LibraryRepository, 'replaceRssHubSourceUrlFromSync'>
}
