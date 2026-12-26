import { dropRejectedTail, rejectedRange, requireTailCoverage, tailProgress } from './sync-paged-tail-progress'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { SyncCoverage, SyncCoverageVector } from '../../shared/sync-protocol'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncStateRepository } from './sync-state-repository'
import { canonicalJson } from './sync-operation-canonicalizer'
import { dependenciesSatisfied } from './sync-apply-dependencies'
import { commitSnapshotBatch } from './sync-snapshot-batch-progress'
import { snapshotCheckpoint } from './sync-snapshot-execution'
import type { SyncSnapshotResourceBudget } from './sync-snapshot-resource-budget'

interface Dependencies {
  database: DatabaseSync
  runtime: SyncRuntimeRepository
  state: SyncStateRepository
  budget: SyncSnapshotResourceBudget
  apply(operation: SyncOperationRecord): void
}

/** 每次仅装入一条原始签名操作；独立队列保留 GC 后仍需恢复的正文及重放进度。 */
export function preparePagedTail(deps: Dependencies, manifest: SyncPagedSnapshotManifest, previous: SyncCoverageVector): void {
  const lanes = new Set(manifest.lanes.map(lane => lane.replicationLaneId))
  let pending: PreparedTail[] = [], bytes = 0
  const commit = () => commitSnapshotBatch(deps.database, { job: manifest.snapshotBundleId,
    phase: `tail:${manifest.rootHash}`, cursor: pending.at(-1)!.operation.operationId, budget: deps.budget },
    () => { for (const entry of pending) retainOperation(deps, entry) })
  for (const id of operationIds(deps.database, manifest, lanes)) {
    snapshotCheckpoint()
    const operation = deps.runtime.findOperation(id)!
    const entry = prepareOperation(deps, { bundleId: manifest.snapshotBundleId, operation })
    const size = Buffer.byteLength(entry.encoded)
    if (pending.length && (pending.length === TAIL_BATCH_ROWS || bytes + size > TAIL_BATCH_BYTES)) {
      commit(); pending = []; bytes = 0
    }
    pending.push(entry); bytes += size
  }
  if (pending.length) commit()
  // 进程退出后，旧队列可能仍持有随后撤销的已签名操作。重新准备不能用旧标记覆盖终态拒绝。
  deps.runtime.writeTransaction(() => dropRejectedTail(deps, manifest))
  validateTail(deps, manifest, previous)
}

interface PreparedTail { bundleId: string; operation: SyncOperationRecord; encoded: string; required: number }

/** 先关闭轻量 Dot 索引游标，再进入尾部写批次，不保留共享连接的旧读视图。 */
function *operationIds(database: DatabaseSync, manifest: SyncPagedSnapshotManifest, lanes: ReadonlySet<string>): Generator<string> {
  let after: [string, string, number] | undefined
  for (;;) {
    const seek = after ? ' AND (replication_lane_id,actor_incarnation_id,sequence)>(?,?,?)' : ''
    const rows = database.prepare(`SELECT operation_id,replication_lane_id,actor_incarnation_id,sequence FROM sync_operation_log o
      WHERE sync_space_id=? AND build_status='SIGNED' AND NOT EXISTS(
        SELECT 1 FROM sync_inbox_operation i WHERE i.operation_id=o.operation_id AND i.state='REJECTED') ${seek}
      ORDER BY replication_lane_id,actor_incarnation_id,sequence LIMIT ${TAIL_BATCH_ROWS}`).all(manifest.syncSpaceId, ...(after ?? []))
    if (!rows.length) return
    for (const row of rows) {
      snapshotCheckpoint()
      after = [String(row.replication_lane_id), String(row.actor_incarnation_id), Number(row.sequence)]
      // 先按轻量索引排除已覆盖或未选择的日志，避免逐项读取签名正文。
      const [lane, actor, sequence] = after
      if (lanes.has(lane) && sequence > (manifest.coverage[lane]?.[actor] ?? 0)) yield String(row.operation_id)
    }
  }
}

/** 重试不能改变签名内容，也不能清除已完成标记；本地入站状态允许等待中的操作稍后进入重放。 */
function prepareOperation(deps: Dependencies, input: { bundleId: string; operation: SyncOperationRecord }): PreparedTail {
  const { operation } = input
  const encoded = canonicalJson(JSON.stringify(operation))
  const old = deps.database.prepare(`SELECT operation_json FROM sync_paged_snapshot_tail
    WHERE snapshot_bundle_id=? AND operation_id=?`).get(input.bundleId, operation.operationId)
  if (old && signingContent(String(old.operation_json)) !== signingContent(encoded)) {
    throw new Error('REBASE_UNSAFE: retained tail changed its signed content')
  }
  const inbox = deps.database.prepare('SELECT state FROM sync_inbox_operation WHERE operation_id=?').get(operation.operationId)
  const required = !inbox || inbox.state === 'APPLIED' ? 1 : 0
  return { ...input, encoded, required }
}

/** 只提交已准备列，已完成 replay 标记不会因重入被清除。 */
function retainOperation(deps: Dependencies, input: PreparedTail): void {
  const { operation, encoded, required } = input
  deps.database.prepare(`INSERT INTO sync_paged_snapshot_tail(snapshot_bundle_id,operation_id,replication_lane_id,
    actor_incarnation_id,sequence,operation_json,replay_required) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(snapshot_bundle_id,operation_id) DO UPDATE SET
      replay_required=excluded.replay_required`)
    .run(input.bundleId, operation.operationId, operation.replicationLaneId, operation.actorIncarnationId,
      operation.sequence, encoded, required)
}

/** 创建时间及本地构建状态不参与不可变签名比较，完整业务载荷仍保留。 */
function signingContent(encoded: string): string {
  const { createdAt, updatedAt, buildStatus, ...signed } = JSON.parse(encoded) as SyncOperationRecord
  void createdAt; void updatedAt; void buildStatus
  return canonicalJson(JSON.stringify(signed))
}

/** 仅连续真实 Dot 可以支持 retained/applied 前缀；索引按流排序，无操作数组。 */
function validateTail(deps: Dependencies, manifest: SyncPagedSnapshotManifest, previous: SyncCoverageVector): void {
  const ends: SyncCoverage = {}
  for (const row of deps.database.prepare(`SELECT replication_lane_id,actor_incarnation_id,sequence,replay_required
    FROM sync_paged_snapshot_tail WHERE snapshot_bundle_id=?
    ORDER BY replication_lane_id,actor_incarnation_id,sequence`).iterate(manifest.snapshotBundleId)) {
    snapshotCheckpoint()
    const lane = String(row.replication_lane_id), actor = String(row.actor_incarnation_id), sequence = Number(row.sequence)
    const expected = (ends[lane]?.[actor] ?? manifest.coverage[lane]?.[actor] ?? 0) + 1
    // 未应用的乱序 Inbox 继续持久保留，但不能抬高连续前缀；已应用 tail 的缺口仍须拒绝。
    if (sequence !== expected && !rejectedRange(deps.database, { space: manifest.syncSpaceId, lane, actor },
      { after: expected - 1, through: sequence - 1 })) {
      if (Number(row.replay_required) === 1) throw new Error(`REBASE_UNSAFE: retained tail gap ${lane}/${actor}; expected ${expected}, got ${sequence}`)
      continue
    }
    ends[lane] ??= {}; ends[lane]![actor] = sequence
  }
  requireTailCoverage(deps.database, manifest, { previous, ends })
}

interface PendingStream { lane: string; actor: string }

/** 以域、作者和数值序号驱动尾部，签名摘要不代表因果顺序。只重访被依赖阻塞的流。 */
export function replayPagedTail(deps: Dependencies, manifest: SyncPagedSnapshotManifest, previous: SyncCoverageVector): void {
  snapshotCheckpoint()
  deps.runtime.writeTransaction(() => dropRejectedTail(deps, manifest))
  const progress = tailProgress(deps.database, manifest, previous)
  const queue = new TailQueue(deps, manifest)
  let streams = queue.pending()
  while (streams.length) {
    const blocked: PendingStream[] = []
    let advanced = false
    for (const stream of streams) {
      snapshotCheckpoint()
      const { lane, actor } = stream
      const before = progress.processed[lane]?.[actor] ?? 0
      if (!queue.drain(stream, progress)) blocked.push(stream)
      if ((progress.processed[lane]?.[actor] ?? 0) > before) advanced = true
    }
    if (blocked.length && !advanced) throw new Error('REBASE_UNSAFE: retained tail has unresolved causal dependencies')
    streams = blocked
  }
}

/** 同一连接的进度和操作查询复用，任意时刻只解码每条流当前需要的那一个完整载荷。 */
class TailQueue {
  private readonly next: ReturnType<DatabaseSync['prepare']>
  private readonly mark: ReturnType<DatabaseSync['prepare']>

  constructor(private readonly deps: Dependencies, private readonly manifest: SyncPagedSnapshotManifest) {
    this.next = deps.database.prepare(`SELECT operation_json FROM sync_paged_snapshot_tail
      WHERE snapshot_bundle_id=? AND replication_lane_id=? AND actor_incarnation_id=? AND sequence>?
        AND replay_required=1 AND replayed=0 ORDER BY sequence LIMIT 1`)
    this.mark = deps.database.prepare(`UPDATE sync_paged_snapshot_tail SET replayed=1
      WHERE snapshot_bundle_id=? AND operation_id=?`)
  }

  /** 先关闭 SQLite 游标再写入；仅保留作者身份，不按历史长度分配载荷数组。 */
  pending(): PendingStream[] {
    return this.deps.database.prepare(`SELECT DISTINCT replication_lane_id,actor_incarnation_id
      FROM sync_paged_snapshot_tail WHERE snapshot_bundle_id=? AND replay_required=1 AND replayed=0
      ORDER BY replication_lane_id,actor_incarnation_id`).all(this.manifest.snapshotBundleId)
      .map(row => ({ lane: String(row.replication_lane_id), actor: String(row.actor_incarnation_id) }))
  }

  /** 遇到阻塞立即让出，不能越过流头去反复读取之后的全部正文。 */
  drain({ lane, actor }: PendingStream, progress: ReturnType<typeof tailProgress>): boolean {
    const { processed, applied } = progress
    const scope = { space: this.manifest.syncSpaceId, lane, actor }
    let cursor = processed[lane]?.[actor] ?? 0
    for (;;) {
      snapshotCheckpoint()
      const row = this.next.get(this.manifest.snapshotBundleId, lane, actor, cursor)
      if (!row) return true
      const operation = JSON.parse(String(row.operation_json)) as SyncOperationRecord
      if (operation.sequence !== cursor + 1 && !rejectedRange(this.deps.database, scope,
        { after: cursor, through: operation.sequence - 1 })) return false
      const result = this.replay(operation, applied)
      if (result === 'blocked') return false
      cursor = operation.sequence
      processed[lane] ??= {}
      processed[lane]![actor] = cursor
      // 终态拒绝只推进同一流的处理位置，不得为其他作者伪造可依赖的业务提交。
      if (result === 'applied' && cursor === (applied[lane]?.[actor] ?? 0) + 1) {
        applied[lane] ??= {}
        applied[lane]![actor] = cursor
      }
    }
  }

  /** 从准备到写入之间仍可能撤销。以写事务内的 Inbox 为准，不能用过期依赖阻塞一条已经拒绝的操作。 */
  private replay(operation: SyncOperationRecord, applied: SyncCoverage): 'rejected' | 'blocked' | 'applied' {
    return this.deps.runtime.writeTransaction(() => {
      snapshotCheckpoint()
      const state = this.deps.state.findInboxState(operation.operationId)
      if (state === 'REJECTED') {
        dropRejectedTail(this.deps, this.manifest)
        return 'rejected'
      }
      if (state && state !== 'APPLIED') throw new Error('REBASE_UNSAFE: retained tail operation is ' + state + ': ' + operation.operationId)
      if (!dependenciesSatisfied(operation.dependencyDotsJson, applied)) return 'blocked'
      this.deps.apply(operation)
      snapshotCheckpoint()
      this.mark.run(this.manifest.snapshotBundleId, operation.operationId)
      return 'applied'
    })
  }
}

/** 尾部身份和已准备 DTO 的标准批次。 */
const TAIL_BATCH_ROWS = 256
/** 尾部 JSON 准备及写入的字节预算，大单条独占批次。 */
const TAIL_BATCH_BYTES = 2 * 1024 * 1024
