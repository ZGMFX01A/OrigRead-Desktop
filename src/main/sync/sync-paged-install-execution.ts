import type { DatabaseSync } from 'node:sqlite'
import type { SyncCoverageVector } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import { preparePagedTail, replayPagedTail } from './sync-paged-snapshot-tail'
import { readPagedInstallJournal, writePagedInstallJournal } from './sync-paged-install-journal'
import { restoreInstallCoverage } from './sync-snapshot-install-coverage'
import { installedSnapshot, pendingPagedInstall, persistSnapshotCatalog, stageInstalledSnapshot } from './sync-snapshot-install-journal'
import { snapshotCheckpoint } from './sync-snapshot-execution'
import type { SyncSnapshotResourceBudget } from './sync-snapshot-resource-budget'
import { snapshotTracePhase } from './sync-snapshot-trace'
import { SNAPSHOT_PUBLICATION_ATTEMPTS, snapshotRevisionConflict, snapshotNeedsStableInput } from './sync-snapshot-revalidation'

interface Dependencies {
  database: DatabaseSync
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  budget: SyncSnapshotResourceBudget
  apply(operation: SyncOperationRecord): void
  materialize(): number
  requireRecovery(): never
  prepare(): void
  requirePrepared(): void
  requireBodies?: () => void
  completeSources(): void
  beginFence(): void
}
interface Input { localAccountId: number; manifest: SyncPagedSnapshotManifest; now: number }

/** 分页安装使用独立持久 journal；baseline 重试与 tail 重试分开，不重复覆盖已重放的业务值。 */
export function executePagedInstall(deps: Dependencies, input: Input): {
  snapshotBundleId: string; syncSpaceId: string; materializedEntities: number; rebasedLanes: string[]
} {
  const { manifest, now } = input
  const binding = deps.runtime.findBinding(input.localAccountId)
  if (!binding || binding.syncSpaceId !== manifest.syncSpaceId) throw new Error('SPACE_MISMATCH: paged Snapshot has no matching binding')
  const result = { snapshotBundleId: manifest.snapshotBundleId, syncSpaceId: manifest.syncSpaceId,
    materializedEntities: 0, rebasedLanes: manifest.lanes.map(lane => lane.replicationLaneId) }
  const unfinished = pendingPagedInstall(deps.database, manifest.syncSpaceId)
  if (unfinished && unfinished !== manifest.snapshotBundleId) {
    throw new Error('REBASE_UNSAFE: finish persisted Snapshot installation before changing baseline')
  }
  if (!unfinished && installedSnapshot(deps.database, binding, { ...manifest, installedLanes: result.rebasedLanes })) {
    deps.beginFence()
    deps.requireBodies?.()
    return result
  }
  const journal = readPagedInstallJournal(deps.database, manifest)
  const previous = mergeCoverage(journal?.previous, deps.state.getCoverage(manifest.syncSpaceId))
  requireRecoverable(deps, manifest, previous)
  deps.beginFence()
  preparePagedTail(deps, manifest, previous)
  deps.runtime.transaction(() => {
    writePagedInstallJournal(deps.database, { manifest, previous, baselineReady: journal?.baselineReady ?? false, now })
    deps.runtime.upsertBinding({ ...binding, lifecycleState: 'REBASE_PREPARE', updatedAt: now })
  })
  if (!journal?.baselineReady) {
    deps.runtime.transaction(() => persistSnapshotCatalog(deps.runtime, manifest, now))
    result.materializedEntities = deps.materialize()
    deps.runtime.transaction(() => {
      deps.state.rebaseSnapshotCoverage(manifest.syncSpaceId, manifest.coverage, now)
      writePagedInstallJournal(deps.database, { manifest, previous, baselineReady: true, now })
    })
  }
  replayPagedTail(deps, manifest, previous)
  deps.requireBodies?.()
  publishCompleted(deps, { ...input, previous })
  return result
}

/** 证明失效必须先回滚发布事务，重新在事务外核对完整输入；其他错误直接暴露。 */
function publishCompleted(deps: Dependencies, input: Input & { previous: SyncCoverageVector }): void {
  for (let attempt = 0; attempt < SNAPSHOT_PUBLICATION_ATTEMPTS; attempt++) {
    snapshotCheckpoint()
    try {
      deps.prepare()
      deps.completeSources()
      snapshotTracePhase('install.final-publish', () => deps.runtime.transaction(() => {
        deps.requirePrepared()
        const binding = deps.runtime.findBinding(input.localAccountId)
        if (!binding || binding.syncSpaceId !== input.manifest.syncSpaceId) throw new Error('SPACE_MISMATCH: install binding changed')
        const { manifest, now } = input
        const installedLanes = manifest.lanes.map(lane => lane.replicationLaneId)
        const previous = mergeCoverage(input.previous, deps.state.getCoverage(manifest.syncSpaceId))
        restoreInstallCoverage(deps.state, { selected: new Set(installedLanes), now, syncSpaceId: manifest.syncSpaceId }, previous)
        stageInstalledSnapshot(deps.runtime, binding, { ...manifest, installedLanes, now })
      }))
      return
    } catch (error) {
      // 只有可证实的修订竞争重新准备，取消和原始错误保持明确。
      if (!snapshotRevisionConflict(error)) throw error
    }
  }
  snapshotNeedsStableInput()
}

/** 未构建 Outbox 与已压缩历史均有真实恢复要求，不能把失败当成可安装的空 tail。 */
function requireRecoverable(deps: Dependencies, manifest: SyncPagedSnapshotManifest, previous: SyncCoverageVector): void {
  if (deps.database.prepare(`SELECT 1 FROM sync_outbox WHERE sync_space_id=? AND status='PENDING_BUILD'
    AND genesis_included_at IS NULL UNION ALL SELECT 1 FROM sync_operation_log
    WHERE sync_space_id=? AND build_status='AWAITING_SIGNATURE' LIMIT 1`).get(manifest.syncSpaceId, manifest.syncSpaceId)) throw new Error('REBASE_UNSAFE: build and sign local Outbox before Snapshot installation')
  for (const lane of manifest.lanes.map(value => value.replicationLaneId)) {
    if (Object.entries(previous.stableGc[lane] ?? {}).some(([actor, prefix]) => prefix > (manifest.coverage[lane]?.[actor] ?? 0))) {
      deps.requireRecovery()
    }
  }
}

/** 合并轻量前缀不修改调用方值，也不凭页数量扩展 retained。 */
function mergeCoverage(left: SyncCoverageVector | undefined, right: SyncCoverageVector): SyncCoverageVector {
  const merged = {} as SyncCoverageVector
  for (const kind of ['received','applied','retained','snapshot','stableGc'] as const) {
    merged[kind] = Object.fromEntries([...new Set([...Object.keys(left?.[kind] ?? {}), ...Object.keys(right[kind])])].map(lane =>
      [lane, Object.fromEntries([...new Set([...Object.keys(left?.[kind][lane] ?? {}), ...Object.keys(right[kind][lane] ?? {})])].map(actor =>
        [actor, Math.max(left?.[kind][lane]?.[actor] ?? 0, right[kind][lane]?.[actor] ?? 0)]))]))
  }
  return merged
}
