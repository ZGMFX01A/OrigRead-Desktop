import { randomUUID } from 'node:crypto'
import type { SyncGenesisSessionRecord, SyncSnapshotBundleRecord } from '../../shared/sync-runtime'
import type { DesktopGenesisCutoverResult, FixedGenesis, GenesisAuthor, GenesisInput } from './sync-genesis-model'
import type { DesktopSyncRuntimeCoordinator } from './sync-runtime-coordinator'
import type { DesktopOperationBuilder } from './sync-operation-builder'
import type { DesktopSyncOperationSigner } from './sync-operation-signer'
import { decodeGenesisFrontiers } from './sync-genesis-codec'
import { ensureGenesisRoot, genesisAuthor } from './sync-genesis-authority'
import { snapshotCheckpoint } from './sync-snapshot-execution'

export interface GenesisLifecycle extends GenesisAuthor {
  readonly coordinator: DesktopSyncRuntimeCoordinator
  readonly operationBuilder: DesktopOperationBuilder
  readonly signer: DesktopSyncOperationSigner
}

export type GenesisRun = Required<GenesisInput>

/** 捕获失败原因按现有本地日志长度存放，不更改上抛的原异常。 */
const ERROR_LIMIT = 2_000

/** 恢复优先使用原作业身份，禁止另一个账户或空间借同一 session 取得已冻结的记录。 */
export function prepareGenesis(source: GenesisLifecycle, input: GenesisInput, paused?: string): GenesisRun {
  const { localAccountId, now = Date.now() } = input
  const { syncSpaceId } = source.coordinator.prepareSpace(localAccountId, input.syncSpaceId, now)
  const binding = source.runtime.findBinding(localAccountId)!
  const genesisSessionId = input.genesisSessionId ?? binding.genesisSessionId ?? paused ?? randomUUID()
  const session = source.runtime.snapshots.findGenesisSession(genesisSessionId)
  if ((session && session.syncSpaceId !== syncSpaceId) || (binding.genesisSessionId && binding.genesisSessionId !== genesisSessionId)) {
    throw new Error('SNAPSHOT_JOB_CONFLICT: resume original Genesis session')
  }
  if (binding.lifecycleState === 'REBASE_PREPARE') throw new Error('SYNC_INSTALLING_RETRYABLE: Snapshot installation is unfinished')
  return { localAccountId, syncSpaceId, genesisSessionId, now }
}

/** 从已发布、已冻结或尚未固定的阶段进入同一生命周期，禁止重新采集已完成的历史源。 */
export function beginGenesis(source: GenesisLifecycle, run: GenesisRun): SyncGenesisSessionRecord {
  const { runtime, coordinator } = source
  const { localAccountId, syncSpaceId, genesisSessionId, now } = run
  ensureGenesisRoot(source, syncSpaceId, now)
  genesisAuthor(source, syncSpaceId)
  const prior = runtime.snapshots.findGenesisSession(genesisSessionId)
  if (prior?.stage === 'ACTIVE') return prior
  coordinator.beginGenesisCapture(localAccountId, genesisSessionId, now)
  return runtime.snapshots.findGenesisSession(genesisSessionId)!
}

/** Outbox 与私钥都由主进程持有。尾批为空仍需签完上次构建后中断的原始日志。 */
export function signGenesisOperations(source: GenesisLifecycle, space: string, now: number): number {
  let total = 0
  for (;;) {
    snapshotCheckpoint()
    const built = source.operationBuilder.buildPending(space, undefined, now)
    total += built
    if (!built) break
  }
  while (source.signer.signPending(space, undefined, now)) snapshotCheckpoint()
  return total
}

/** 只能在现有写事务内取新前沿。旧版若只留下前沿而没有冻结事实，必须在实取源时重定前沿。 */
export function captureGenesis(source: GenesisLifecycle, run: GenesisRun, session: SyncGenesisSessionRecord): FixedGenesis {
  const { localAccountId: account, syncSpaceId, now } = run
  const binding = source.runtime.findBinding(account)
  if (binding?.genesisSessionId !== session.genesisSessionId || binding.syncSpaceId !== syncSpaceId) {
    throw new Error('SNAPSHOT_JOB_CONFLICT: Genesis binding changed during preparation')
  }
  if (session.laneFrontiersJson !== '{}') {
    source.runtime.snapshots.upsertGenesisSession({ ...session, stage: 'CAPTURING', crossDbCutId: randomUUID(),
      capturedAt: null, laneFrontiersJson: '{}', updatedAt: now })
  }
  // 准备 Blob 时会让出事件循环；此处取得写锁后必须构建并签完其间新分配的 Dot。
  signGenesisOperations(source, syncSpaceId, now)
  const cut = source.coordinator.captureGenesisCut(account, now)
  return { account, cut, now, bundleId: 'snapshot:' + cut.genesisBaselineId }
}

/** 固定来源只能配合当时的真实前沿，不能用本轮已有的新写入覆盖旧 cut。 */
export function restoreGenesis(run: GenesisRun, session: SyncGenesisSessionRecord): FixedGenesis {
  if (session.capturedAt == null || session.laneFrontiersJson === '{}') throw new Error('SNAPSHOT_CORRUPTED: missing frozen Genesis cut')
  const { syncSpaceId, genesisSessionId, genesisBaselineId, crossDbCutId, capturedAt } = session
  const cut = { syncSpaceId, genesisSessionId, genesisBaselineId, crossDbCutId, capturedAt,
    laneFrontiers: decodeGenesisFrontiers(session.laneFrontiersJson) }
  return { account: run.localAccountId, cut, now: run.now, bundleId: 'snapshot:' + genesisBaselineId }
}

/** Worker 结束后重新核对持有该切点的账户，不能激活已解绑或改由安装器接管的空间。 */
function currentSession(source: GenesisLifecycle, fixed: FixedGenesis) {
  const { cut, account } = fixed
  const binding = source.runtime.findBinding(account)
  const session = source.runtime.snapshots.findGenesisSession(cut.genesisSessionId)
  if (binding?.lifecycleState !== 'GENESIS_CAPTURING' || binding.genesisSessionId !== cut.genesisSessionId ||
    binding.syncSpaceId !== cut.syncSpaceId || session?.crossDbCutId !== cut.crossDbCutId ||
    session.genesisBaselineId !== cut.genesisBaselineId || session.syncSpaceId !== cut.syncSpaceId) {
    throw new Error('SNAPSHOT_JOB_CONFLICT: Genesis binding changed')
  }
  return session
}

/** 目录、分片、覆盖证据及发布阶段由同一主库事务提交。 */
export function publishGenesis(source: GenesisLifecycle, fixed: FixedGenesis, bundle: SyncSnapshotBundleRecord): void {
  const { runtime } = source
  const { cut, now } = fixed
  const session = currentSession(source, fixed)
  genesisAuthor(source, cut.syncSpaceId)
  runtime.snapshots.upsertSnapshotBundle(bundle)
  runtime.outbox.includeGenesisCut(cut, now)
  runtime.snapshots.upsertGenesisSession({ ...session, stage: 'SNAPSHOT_BUILT', capturedAt: cut.capturedAt, updatedAt: now })
}

/** 只重放实际切点之后的普通日志，激活和尾部检查处于同一写视图。 */
export function finishGenesis(source: GenesisLifecycle, fixed: FixedGenesis, active: boolean): DesktopGenesisCutoverResult {
  const { runtime, coordinator } = source
  const { cut, account, bundleId, now } = fixed
  let tailOperationsBuilt = 0
  if (!active) {
    runtime.writeTransaction(() => {
      runtime.snapshots.upsertGenesisSession({ ...currentSession(source, fixed), stage: 'TAIL_REPLAY', updatedAt: now })
    })
    tailOperationsBuilt = signGenesisOperations(source, cut.syncSpaceId, now)
    runtime.writeTransaction(() => {
      currentSession(source, fixed)
      genesisAuthor(source, cut.syncSpaceId)
      if (runtime.outbox.hasPendingOutbox(cut.syncSpaceId)) throw new Error('Genesis tail replay left pending outbox rows')
      coordinator.completeGenesisActivation(account, cut.genesisSessionId, now)
    })
  }
  return { syncSpaceId: cut.syncSpaceId, genesisSessionId: cut.genesisSessionId, genesisBaselineId: cut.genesisBaselineId,
    crossDbCutId: cut.crossDbCutId, capturedAt: cut.capturedAt, snapshotBundleId: bundleId, tailOperationsBuilt }
}

/** 失败只记录在仍归属此次任务的会话，避免覆盖并发安装、解绑或已成功激活的事实。 */
export function recordGenesisFailure(source: GenesisLifecycle, run: GenesisRun, error: unknown): void {
  source.runtime.writeTransaction(() => {
    const binding = source.runtime.findBinding(run.localAccountId)
    if (binding?.genesisSessionId !== run.genesisSessionId) return
    const session = source.runtime.snapshots.findGenesisSession(run.genesisSessionId)
    if (!session || session.stage === 'ACTIVE') return
    const message = error instanceof Error ? error.message : String(error)
    source.runtime.snapshots.upsertGenesisSession({ ...session, stage: 'FAILED', errorMessage: message.slice(0, ERROR_LIMIT), updatedAt: run.now })
  })
}
