import { requireExportableOperation } from './sync-config-export'
import { continueSnapshotTrace, snapshotTracePhase, type SnapshotTraceIdentity } from './sync-snapshot-trace'
import { workerData, parentPort } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { ArticleFilterRepository } from '../filter/article-filter-repository'
import { SqliteConfigDocument } from '../sources/config-document'
import { JsonRuleRepository } from '../sources/json/json-rule-repository'
import { RssHubSettingsRepository } from '../sources/rsshub/rsshub-settings-repository'
import { WebsiteRuleRepository } from '../sources/website/website-rule-repository'
import { WebsiteParsePreferenceRepository } from '../sources/website/website-parse-preference-repository'
import { projectGenesis } from './sync-genesis-projection'
import { SyncRawSnapshotFreeze } from './sync-raw-snapshot-freeze'
import { captureOriginalOperation } from './sync-paged-operation-evidence'
import type { DesktopGenesisCut } from './sync-runtime-coordinator'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { SyncSnapshotPageWriter } from './sync-snapshot-page-writer'
import { SyncPagedSnapshotCapture } from './sync-paged-snapshot-capture'
import { SyncBufferedSnapshotCapture } from './sync-buffered-snapshot-capture'
import { withFrozenSnapshotDatabase } from './sync-frozen-database-context'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { bindSnapshotCancellation } from './sync-snapshot-execution'
import { guardedSnapshotDatabase, SnapshotInstallFence, withSnapshotWriteOwner } from './sync-snapshot-access'

interface Input { trace?: SnapshotTraceIdentity; path: string; userData: string; blobRoot: string; cut: DesktopGenesisCut;
  bundleId: string; account: number; now: number; cancellation: SharedArrayBuffer }
/** 与正式数据库相同的锁等待配置，不降低持久性。 */
const BUSY_TIMEOUT_MS = 5_000
const input = workerData as Input
bindSnapshotCancellation(input.cancellation)
const database = guardedSnapshotDatabase(new DatabaseSync(input.path, { timeout: BUSY_TIMEOUT_MS }), new SnapshotInstallFence(input.path))
try {
  database.exec(`PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`)
  continueSnapshotTrace(input.trace, () => snapshotTracePhase('capture.convert', () =>
    withSnapshotWriteOwner(input.cut.syncSpaceId, () => convert(database, input))))
  parentPort!.postMessage({ converted: true })
} finally {
  // 主进程必须等真实连接关闭后才进入页生成或解除空间所有权。
  database.close()
}

/** Worker 只控制来源连接、私有记录和派生进度，既不持有私钥也不管理活账户。 */
function convert(live: DatabaseSync, input: Input): void {
  const store = new SyncPagedSnapshotStore(live)
  const budget = store.lifecycle.budget
  budget.sourceProgress(input.bundleId, { frozen: true })
  const source = new SyncRawSnapshotFreeze(live).open(input.cut.crossDbCutId, {
    beforeBatch: () => budget.requireRemaining(input.bundleId),
    committed: copiedBytes => budget.sourceProgress(input.bundleId, { source: 'desktop', copiedBytes })
  })
  try {
    budget.sourceProgress(input.bundleId, { ready: true })
    withFrozenSnapshotDatabase({ live, source }, () => project({ live, source, store }, input))
  } finally {
    // 原始固定事实由主进程在验证发布后回收。
    source.close()
  }
}

/** 业务查询和配置读取只注入固定副本，写入器仅把派生记录提交到真实页库。 */
function project(databases: { live: DatabaseSync; source: DatabaseSync; store: SyncPagedSnapshotStore }, input: Input): void {
  const { live, source: database, store } = databases
  const { cut, bundleId: snapshotBundleId, now, userData } = input
  const runtime = new SyncRuntimeRepository(database)
  const state = new SyncStateRepository(database)
  const document = (file: string) => new SqliteConfigDocument({ database, legacyFile: join(userData, file) })
  store.beginCapture({ snapshotBundleId, syncSpaceId: cut.syncSpaceId, now })
  const writer = new SyncSnapshotPageWriter({ snapshotBundleId, storage: new SyncBufferedSnapshotCapture(live, store), deferPages: true })
  const capture = new SyncPagedSnapshotCapture({ database, runtime, state, cut, writer, store, snapshotBundleId })
  projectGenesis({ runtime, articleFilters: new ArticleFilterRepository(join(userData, 'article-filter-rules.json'), database),
    localBlobStore: new DesktopSyncLocalBlobStore(input.blobRoot), websiteRules: new WebsiteRuleRepository(document('website-rules.json')),
    jsonRules: new JsonRuleRepository(document('json-source-rules.json')), rssHubSettings: new RssHubSettingsRepository(database),
    websiteParsePreferences: new WebsiteParsePreferenceRepository(document('website-parse-preferences.json')) }, input, capture)
  capture.flush()
  snapshotTracePhase('capture.sources', () => store.associateCapturedSources({ bundle: snapshotBundleId, space: cut.syncSpaceId,
    original: token => {
      const original = captureOriginalOperation({ runtime, space: cut.syncSpaceId, token })
      if (original) requireExportableOperation(original)
      return original
    } }))
  store.freezeCapture(snapshotBundleId, JSON.stringify(cut.laneFrontiers))
}
