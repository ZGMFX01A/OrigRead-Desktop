import type { SyncCoverage, SyncCoverageVector } from '../../shared/sync-protocol'
import type { SyncStateRepository } from './sync-state-repository'

/** 尾部从签名前缀开始，未选择的域仍可提供已有因果依赖。 */
export function initialTailProgress(selected: ReadonlySet<string>, coverage: SyncCoverage, applied: SyncCoverage): SyncCoverage {
  const progress = Object.fromEntries(Object.entries(applied).filter(([lane]) => !selected.has(lane))
    .map(([lane, actors]) => [lane, { ...actors }]))
  for (const [lane, actors] of Object.entries(coverage)) progress[lane] = { ...actors }
  return progress
}

/** 重放完成后按空间、域和作者恢复进度。由状态仓库用当前 Inbox 拒绝点截断撤销前保存的应用和保留前缀。 */
export function restoreInstallCoverage(state: SyncStateRepository,
  input: { syncSpaceId: string; selected: ReadonlySet<string>; now: number }, previous: SyncCoverageVector): void {
  const vectors = [previous.received, previous.applied, previous.retained, previous.stableGc]
  for (const lane of input.selected) {
    const actors = new Set(vectors.flatMap(vector => Object.keys(vector[lane] ?? {})))
    for (const actor of actors) state.upsertCoverage({ space: input.syncSpaceId, lane, actor }, {
      receivedPrefix: previous.received[lane]?.[actor] ?? 0, appliedPrefix: previous.applied[lane]?.[actor] ?? 0,
      retainedPrefix: previous.retained[lane]?.[actor] ?? 0, stableGcPrefix: previous.stableGc[lane]?.[actor] ?? 0
    }, input.now)
  }
}
