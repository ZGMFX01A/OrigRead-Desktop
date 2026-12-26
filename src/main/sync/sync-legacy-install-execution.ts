import { SyncLocalRecoverySnapshotRequiredError } from './sync-snapshot-install-model'
import type { LegacySources } from './sync-legacy-working-evidence'
import { installLegacyBaseline, verifyWorkingSources } from './sync-legacy-install-baseline'
import { prepareLegacyTail, replayLegacyTail, resumeLegacyTail } from './sync-legacy-install-tail'
import { installConfig } from './sync-snapshot-install-config'
import { installedSnapshot, pendingPagedInstall, rememberLegacyAuthor, stageInstalledSnapshot } from './sync-snapshot-install-journal'
import type { InstallDependencies, InstallOptions, LegacyInstall, SnapshotInstallResult } from './sync-snapshot-install-model'
import { installOrder, selectedCoverage, selectSnapshotLanes } from './sync-snapshot-selection'
import type { LegacyEntity } from './sync-legacy-alias-fields'

type Request = Pick<LegacyInstall, 'localAccountId' | 'bundle' | 'lanes' | 'load'> & InstallOptions

/** 用户选择仅改变业务投影和覆盖度，目录、完整性及签名始终依据完整清单。 */
function scopeOf(request: Request): LegacyInstall {
  const { localAccountId, bundle, lanes, load, now = Date.now() } = request
  const selected = selectSnapshotLanes(lanes, request.selectedLanes)
  return { localAccountId, syncSpaceId: bundle.syncSpaceId, snapshotBundleId: bundle.snapshotBundleId,
    selected, lanes: installOrder(lanes), load, now, bundle: { ...bundle, shards: [], coverage: selectedCoverage(bundle.coverage, selected) } }
}

/** 旧端点必须仍绑定同一空间，且不能抢占未完成的分页安装。 */
function legacyBinding(deps: InstallDependencies, input: LegacyInstall) {
  const { localAccountId, syncSpaceId } = input
  const binding = deps.runtime.findBinding(localAccountId)
  if (!binding) throw new Error(`Local account ${localAccountId} has no sync space binding`)
  if (binding.syncSpaceId !== syncSpaceId) {
    throw new Error(`Snapshot bundle syncSpaceId ${syncSpaceId} does not match binding ${binding.syncSpaceId}`)
  }
  if (pendingPagedInstall(deps.database, syncSpaceId)) {
    throw new Error('REBASE_UNSAFE: finish persisted Snapshot installation before changing baseline')
  }
  return binding
}

/** 安装回执与 STAGING 同事务；同一根重试不能把已激活账户改回准备状态。 */
export function executeLegacyInstall(deps: InstallDependencies, request: Request): SnapshotInstallResult {
  const input = scopeOf(request)
  const { syncSpaceId, snapshotBundleId, bundle, selected, now } = input
  const binding = legacyBinding(deps, input)
  const staged = deps.runtime.snapshots.findSnapshotBundle(snapshotBundleId)?.rootHash === bundle.rootHash
  const ready = { snapshotBundleId, syncSpaceId, authorDeviceId: bundle.authorDeviceId, rootHash: bundle.rootHash, installedLanes: [...selected], now }
  const prior = staged && installedSnapshot(deps.database, binding, ready)
  if (prior) {
    // 同根重试已通过完整签名验证，旧回执无需再次投影业务数据。
    if (!prior.authorDeviceId && binding.lifecycleState === 'STAGING') rememberLegacyAuthor(deps.database, bundle, input.lanes)
    return { snapshotBundleId, syncSpaceId, materializedEntities: 0, rebasedLanes: [...selected] }
  }
  const originals = verifyWorkingSources(deps, input)
  const interrupted = staged && binding.lifecycleState === 'REBASE_PREPARE' ? resumeLegacyTail(deps, input) : undefined
  return preserveEvidence(originals, () => {
    // 预检失败不应把仍可恢复的活动绑定改为暂停。
    const tail = prepareLegacyTail(deps, input, interrupted)
    try {
      const materializedEntities = deps.runtime.transaction(() => {
        // 同根扩域也必须随投影与回执原子提交，崩溃时不能留下无法区分的准备状态。
        deps.runtime.upsertBinding({ ...binding, lifecycleState: 'REBASE_PREPARE', updatedAt: now })
        const { count, config } = installLegacyBaseline(deps, input, originals)
        if (selected.has('CONFIG')) replaceConfig(deps, input, config)
        replayLegacyTail(deps, input, tail)
        stageInstalledSnapshot(deps.runtime, binding, ready)
        return count
      })
      return { snapshotBundleId, syncSpaceId, materializedEntities, rebasedLanes: input.lanes.filter(lane => selected.has(lane)) }
    } catch (error) {
      // 旧文件型配置仓库不共享 SQLite 回滚，不能让半安装状态重新对外可见。
      deps.runtime.upsertBinding({ ...binding, lifecycleState: 'PAUSED', updatedAt: now })
      throw error
    }
  })
}

/** 同一个已验签分片在被拒绝覆盖时转入合并，不把旧令牌表中的空时钟写入显式列表。 */
function preserveEvidence<T>(verified: LegacySources, install: () => T): T {
  try {
    return install()
  } catch (error) {
    // 只有明确要求恢复的异常才能携带预检结果，普通安装错误沿原路径传播。
    if (!(error instanceof SyncLocalRecoverySnapshotRequiredError)) throw error
    throw new SyncLocalRecoverySnapshotRequiredError(error.message, verified, { cause: error })
  }
}

/** 单包仓库按旧端的 UTF-16 同步 ID 排列，不受本地语言排序规则影响。 */
function replaceConfig(deps: InstallDependencies, input: LegacyInstall, rows: LegacyEntity[]): void {
  const sorted = [...rows].sort((a, b) => a.entitySyncId < b.entitySyncId ? -1 : a.entitySyncId > b.entitySyncId ? 1 : 0)
  installConfig(deps, input, () => sorted)
}
