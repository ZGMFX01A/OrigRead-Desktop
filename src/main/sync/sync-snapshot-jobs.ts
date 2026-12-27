import { snapshotTraceRun, snapshotTracePhase } from './sync-snapshot-trace'
import type { DatabaseSync } from 'node:sqlite'
import { openSnapshotControlDatabase } from './sync-snapshot-control-database'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SnapshotInstallResult } from './desktop-snapshot-install-service'
import { SyncSnapshotSpaceOwner } from './sync-snapshot-space-owner'
import { installInWorker } from './sync-snapshot-install-executor'
import { cancelSnapshotPublications } from './sync-snapshot-publication-executor'

export interface SnapshotJobIdentity { rootHash: string; generation: number }
export interface SnapshotJobStatus extends SnapshotJobIdentity {
  snapshotBundleId: string; state: string; phase: string; error: string | null; submissionId?: string | null
}
interface Input { space: string; peer: string; account: number; manifest: SyncPagedSnapshotManifest; now: number; submissionId?: string }
interface Owner { cancellation: Int32Array; completion: Promise<SnapshotInstallResult>; submissionId?: string }
interface Options { workerUrl: URL; path: string; userData: string; blobRoot: string; completed(input: Input): void; published?(input: Input): void }
interface Execution {
  input: Input
  generation: number
  ownership: { space: string; identity: string; phase: string; generation: number }
  cancellation: SharedArrayBuffer
}
interface Receipt { state: string; result?: SnapshotInstallResult; error?: string }

/** 控制库与重型业务库分离，真实 Worker 退出之前始终保留空间拥有权。 */
export class SyncSnapshotJobs {
  private readonly database: DatabaseSync
  private readonly owners = new Map<string, Owner>()
  private readonly startup = new Set<Promise<void>>()
  readonly spaceOwner: SyncSnapshotSpaceOwner
  constructor(private readonly options: Options) {
    this.database = openSnapshotControlDatabase(options.path)
    this.spaceOwner = new SyncSnapshotSpaceOwner(this.database)
    this.database.exec(`PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS snapshot_job(
      space TEXT PRIMARY KEY,peer TEXT NOT NULL,bundle TEXT NOT NULL,root TEXT NOT NULL,scope TEXT NOT NULL,
      pipeline INTEGER NOT NULL,generation INTEGER NOT NULL,state TEXT NOT NULL,phase TEXT NOT NULL,error TEXT,result TEXT)`)
    this.database.exec("UPDATE snapshot_job SET state='PAUSED',phase='PROCESS_RESTARTED' WHERE state='RUNNING'")
    this.database.exec("UPDATE snapshot_job SET state='PAUSED' WHERE state='CANCELLING'")
    this.database.exec(`CREATE TABLE IF NOT EXISTS snapshot_install_fence(
      space TEXT PRIMARY KEY,account INTEGER NOT NULL,root TEXT NOT NULL,scope TEXT NOT NULL,generation INTEGER NOT NULL)`)
  }

  /** 界面和全局聊天恢复都必须等最后一道相关持久围栏解除。 */
  isInstalling(space?: string): boolean {
    if (space == null) return !!this.database.prepare('SELECT 1 FROM snapshot_install_fence LIMIT 1').get()
    return !!this.database.prepare('SELECT 1 FROM snapshot_install_fence WHERE space=?').get(space)
  }

  /** 只自动重进异常退出的安装；用户显式暂停和已报告的失败由下一次同步继续。 */
  restartedSpaces(): string[] {
    return this.database.prepare("SELECT space FROM snapshot_job WHERE state='PAUSED' AND phase='PROCESS_RESTARTED'")
      .all().map(row => String(row.space))
  }

  /** 旧直装只写业务断点。用第零代围栏先隔离半成品，首个正式 Worker 再原子接管。 */
  isolateJournal(input: { space: string; account: number; root: string; scope: string }): boolean {
    this.database.prepare(`INSERT INTO snapshot_install_fence VALUES(?,?,?,?,0)
      ON CONFLICT(space) DO NOTHING`).run(input.space, input.account, input.root, input.scope)
    return !this.pending(input.space)
  }

  /** 控制记录覆盖 STARTED 以前和 READY 以后两段业务 journal 无法标识的崩溃窗口。 */
  pending(space: string): { peer: string; bundle: string } | null {
    const row = this.database.prepare("SELECT peer,bundle FROM snapshot_job WHERE space=? AND state<>'COMPLETED'").get(space)
    return row ? { peer: String(row.peer), bundle: String(row.bundle) } : null
  }

  /** 固定输入重复提交返回原代次，取消请求不允许并行启动后继写入者。 */
  submit(input: Input): SnapshotJobStatus {
    if (input.space !== input.manifest.syncSpaceId) throw new Error('SPACE_MISMATCH: install manifest changed space')
    const current = this.matching(input)
    if (this.owners.has(input.space) || current?.state === 'COMPLETED') return this.status(input)
    const execution = this.accept(input)
    const completion = Promise.resolve().then(() => this.run(execution))
    // 后台错误已写入控制库，显式观察 rejection；调用方仍可 await 原 Promise 取得同一错误。
    void completion.catch(error => { console.error('Snapshot background executor failed', error) })
    this.owners.set(input.space, { cancellation: new Int32Array(execution.cancellation), completion, submissionId: input.submissionId })
    return this.status(input)
  }

  /** 同一个控制库事务受理 owner 和 job，不能留下缺少原始 peer 的孤立 owner。 */
  private accept(input: Input): Execution {
    const previous = this.database.prepare('SELECT generation FROM snapshot_job WHERE space=?').get(input.space)
    const generation = Number(previous?.generation ?? 0) + 1
    const ownership = { space: input.space, identity: this.identity(input), phase: 'INSTALL' }
    const cancellation = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    const ownerGeneration = this.spaceOwner.claim(ownership, () => {
      this.database.prepare("INSERT OR REPLACE INTO snapshot_job VALUES(?,?,?,?,?,?,?,'RUNNING','ACCEPTED',NULL,NULL)")
        .run(input.space, input.peer, input.manifest.snapshotBundleId, input.manifest.rootHash, scope(input), PIPELINE_VERSION, generation)
    })
    return { input, generation, cancellation, ownership: { ...ownership, generation: ownerGeneration } }
  }

  /** 主进程等待真实退出后再写跨库回执；READY 后中断仍可以由原输入幂等地补齐控制记录。 */
  private async run(execution: Execution): Promise<SnapshotInstallResult> {
    const { input, ownership, cancellation } = execution
    let result: SnapshotInstallResult
    try {
      const { path, userData, blobRoot } = this.options
      result = await snapshotTraceRun(ownership, () => snapshotTracePhase('install.total', () =>
        installInWorker(this.options.workerUrl, { path, userData, blobRoot, account: input.account, manifest: input.manifest,
          now: input.now, cancellation, ownerGeneration: ownership.generation })))
      this.options.completed(input)
      this.finish(execution, { state: 'COMPLETED', result })
    } catch (error) {
      // 只把真实取消和已有资源等待标为暂停。终态写入失败时同时保留执行和落库错误。
      const paused = Atomics.load(new Int32Array(cancellation), 0) !== 0 || /INSUFFICIENT_SPACE:|MORE_WORK:/.test(String(error))
      try {
        this.finish(execution, { state: paused ? 'PAUSED' : 'FAILED', error: String(error) })
      } catch (failure) {
        // 两个异常都影响再次恢复，调用者必须能定位各自原因。
        throw new AggregateError([error, failure], 'Snapshot execution and terminal receipt failed')
      }
      throw error
    } finally { this.owners.delete(input.space) }
    this.options.published?.(input)
    return result
  }

  /** 本机会话与远程提交共用同一空间所有权，完成结果来自真实 Worker。 */
  async install(input: Input): Promise<SnapshotInstallResult> {
    const status = this.submit(input)
    const owner = this.owners.get(input.space)
    if (owner) return owner.completion
    const result = this.database.prepare('SELECT result FROM snapshot_job WHERE space=? AND generation=?').get(input.space, status.generation)
    if (!result?.result) throw new Error(`SNAPSHOT_JOB_${status.state}: ${status.error ?? 'completion receipt missing'}`)
    return JSON.parse(String(result.result)) as SnapshotInstallResult
  }

  /** status/cancel 仅查控制库，并使用 transport peer 约束固定输入来源。 */
  status(input: Pick<Input, 'space' | 'peer'> & { manifest: Pick<SyncPagedSnapshotManifest, 'snapshotBundleId'> }): SnapshotJobStatus {
    const row = this.database.prepare('SELECT * FROM snapshot_job WHERE space=?').get(input.space)
    if (!row || row.peer !== input.peer || row.bundle !== input.manifest.snapshotBundleId) throw new Error('SNAPSHOT_CONFLICT: job has another transport source')
    return { snapshotBundleId: String(row.bundle), rootHash: String(row.root), generation: Number(row.generation),
      submissionId: this.owners.get(input.space)?.submissionId,
      state: String(row.state), phase: String(row.phase), error: row.error == null ? null : String(row.error) }
  }

  /** 在同一次同步调度中查证身份并通知 Worker。旧空请求只对尚未换代的旧端作业无歧义。 */
  cancel(input: Parameters<SyncSnapshotJobs['status']>[0], expected: SnapshotJobIdentity | null): SnapshotJobStatus {
    const status = this.status(input)
    const matches = expected === null ? status.generation === FIRST_GENERATION && !status.submissionId
      : status.rootHash === expected.rootHash && status.generation === expected.generation
    if (!matches) throw new Error('SNAPSHOT_JOB_CONFLICT: cancellation does not identify this executor')
    if (status.state !== 'RUNNING') return status
    this.cancelRunning(input.space, status.generation)
    return this.status(input)
  }

  /** 控制库先持久化取消请求，事务回滚及 Worker 退出前不写暂停终态。 */
  private cancelRunning(space: string, generation: number): void {
    const owner = this.owners.get(space)
    if (!owner) throw new Error('SNAPSHOT_JOB_OWNER_MISSING')
    const result = this.database.prepare("UPDATE snapshot_job SET state='CANCELLING',phase='CANCEL_REQUESTED' WHERE space=? AND generation=? AND state='RUNNING'")
      .run(space, generation)
    if (!result.changes) throw new Error('SNAPSHOT_JOB_CONFLICT: executor changed before cancellation')
    Atomics.store(owner.cancellation, 0, 1)
  }

  /** 安装、发布和合并分别通知真实执行者，不提前释放任一 owner。 */
  cancelForSpace(space: string): void {
    cancelSnapshotPublications(this.options.path, space)
    const row = this.database.prepare("SELECT generation FROM snapshot_job WHERE space=? AND state='RUNNING'").get(space)
    if (row) this.cancelRunning(space, Number(row.generation))
    this.spaceOwner.requestCancel(space)
  }

  /** 新受理在围栏写入前就绑定账户；旧版身份仍以原根、范围及已存在的围栏核对。 */
  private identity(input: Input): string {
    const base = `install:${input.manifest.rootHash}:${scope(input)}`
    const saved = this.spaceOwner.pending(input.space)
    if (saved?.identity === base) return base
    return base + ':' + input.account
  }

  /** 账户、根和范围必须与上次实际写入者一致，不能借用新账户接管围栏。 */
  private requireOwner(input: Input): void {
    const owner = this.spaceOwner.pending(input.space)
    if (!owner || owner.identity !== this.identity(input)) throw new Error('SNAPSHOT_JOB_CONFLICT: install owner changed')
    const fence = this.database.prepare('SELECT * FROM snapshot_install_fence WHERE space=?').get(input.space)
    if (fence && (fence.account !== input.account || fence.root !== input.manifest.rootHash ||
      fence.scope !== scope(input) || Number(fence.generation) > owner.generation)) {
      throw new Error('SNAPSHOT_JOB_CONFLICT: persisted install fence changed')
    }
  }

  /** 没有旧作业时，只能接管由原 journal 建立、且与本次输入完全一致的隔离围栏。 */
  private requireLegacyFence(input: Input): void {
    const fence = this.database.prepare('SELECT * FROM snapshot_install_fence WHERE space=?').get(input.space)
    if (!fence) return
    if (fence.generation !== 0 || fence.account !== input.account || fence.root !== input.manifest.rootHash ||
      fence.scope !== scope(input)) throw new Error('SNAPSHOT_JOB_CONFLICT: legacy journal fence differs')
  }

  /** root、scope、peer、流水线任一变化都必须先结束持久化原作业。 */
  private matching(input: Input): SnapshotJobStatus | null {
    const row = this.database.prepare('SELECT * FROM snapshot_job WHERE space=?').get(input.space)
    if (!row || row.state === 'COMPLETED') {
      this.requireLegacyFence(input)
      if (!row || this.isInstalling(input.space)) return null
    }
    const same = this.sameInput(row, input)
    if (row.state !== 'COMPLETED') {
      if (!same) throw new Error('SNAPSHOT_JOB_CONFLICT: resume requires original root and scope')
      this.requireOwner(input)
    }
    return same ? this.status(input) : null
  }

  /** 不以 bundle 名称代替不可变根与流水线版本。 */
  private sameInput(row: Record<string, unknown>, input: Input): boolean {
    return row.peer === input.peer && row.bundle === input.manifest.snapshotBundleId && row.root === input.manifest.rootHash &&
      row.scope === scope(input) && row.pipeline === PIPELINE_VERSION
  }

  /** 控制库内原子提交执行代次、任务结果和可见性。任一旧回调都不得解除新代围栏。 */
  private finish(execution: Execution, receipt: Receipt): void {
    const { input, generation, ownership } = execution
    this.database.exec('BEGIN IMMEDIATE')
    try {
      this.spaceOwner.finish({ ...ownership, state: receipt.state })
      const update = this.database.prepare("UPDATE snapshot_job SET state=?,phase='EXECUTOR_EXITED',error=?,result=? WHERE space=? AND generation=?")
        .run(receipt.state, receipt.error ?? null, receipt.result ? JSON.stringify(receipt.result) : null, input.space, generation)
      if (!update.changes) throw new Error('SNAPSHOT_JOB_OWNER_MISSING')
      if (receipt.state === 'COMPLETED') {
        const removed = this.database.prepare('DELETE FROM snapshot_install_fence WHERE space=? AND account=? AND root=? AND scope=? AND generation=?')
          .run(input.space, input.account, input.manifest.rootHash, scope(input), ownership.generation)
        if (!removed.changes) throw new Error('SNAPSHOT_JOB_CONFLICT: worker fence missing at completion')
      }
      this.database.exec('COMMIT')
    } catch (error) {
      // 未完整提交终态就保留围栏，不能只让界面看到完成。
      if (this.database.isTransaction) this.database.exec('ROLLBACK')
      throw error
    }
  }

  /** 冷启动可能先恢复分页索引再派发安装任务，两段之间也必须保持主库和控制库可用。 */
  async trackStartup(recovery: Promise<void>): Promise<void> {
    this.startup.add(recovery)
    try { await recovery } finally { this.startup.delete(recovery) }
  }

  /** 调用方先停止所有新入口；最后一个真实 Worker 退出后才能关闭控制库和 Reader 连接。 */
  async close(): Promise<void> {
    const recovering = await Promise.allSettled(this.startup)
    const running = await Promise.allSettled([...this.owners.values()].map(owner => owner.completion))
    this.database.close()
    const failures = [...recovering, ...running].filter(item => item.status === 'rejected').map(item => item.reason)
    if (failures.length) throw new AggregateError(failures, 'Snapshot shutdown failed')
  }
}

/** 空间代次持久单调递增，首代之前没有可能迟到的空取消请求。 */
const FIRST_GENERATION = 1
/** 来源池与原始固定输入的当前处理版本。 */
const PIPELINE_VERSION = 2
/** lane 的稳定排序参与持久作业身份，页面顺序不改变 scope。 */
function scope(input: Input): string { return input.manifest.lanes.map(lane => lane.replicationLaneId).sort().join(',') }
