import type { DatabaseSync } from 'node:sqlite'
import {
  coveragePrefix, emptySyncCoverageVector, mergeSyncCoverage, normalizeSyncCoverage,
  type SyncCoverage, type SyncCoverageVector, type SyncOperationEnvelope, type SyncRange, type SyncReplicationPolicy
} from '../../../shared/sync-protocol'
import { canonicalJson } from '../sync-operation-canonicalizer'
import { parseCoverage } from './server-auth-policy'
import { SyncServerError } from './server-error'
import { serverTransaction } from './server-transaction'

export interface CoverageReport {
  kind: 'received' | 'applied' | 'retained'
  coverage: SyncCoverage
}

/** 日志视图供状态查询、写入回执与拉取页复用，读取时使用调用方已选定的事务。 */
export class ServerLog {
  constructor(
    private readonly database: DatabaseSync,
    private readonly policy: Readonly<Record<string, SyncReplicationPolicy>>,
    private readonly limit: number
  ) {}

  /** 只读取本空间、已启用泳道的已接受日志。后续区间的缺口同样使整页失效。 */
  readPage(space: string, ranges: SyncRange[], baseline: SyncCoverage): SyncOperationEnvelope[] {
    const operations: SyncOperationEnvelope[] = []
    const query = this.database.prepare(`
      SELECT sequence,operation_json FROM sync_server_operations
      WHERE sync_space_id=? AND actor_incarnation_id=? AND replication_lane_id=?
        AND state='ACCEPTED' AND sequence BETWEEN ? AND ?
      ORDER BY sequence LIMIT ?
    `)
    for (const range of ranges) {
      const { replicationLaneId, actorIncarnationId, fromSequence, toSequence } = range
      if (this.policy[replicationLaneId] !== 'ENABLED') continue
      if (fromSequence <= 0 || toSequence < fromSequence) throw new SyncServerError(400, 'INVALID_RANGE', 'Invalid operation range')
      const remaining = this.limit - operations.length
      const rows = query.all(space, actorIncarnationId, replicationLaneId, fromSequence, toSequence, remaining)
      // 序号唯一且升序。只检查本页能容纳的基线段，末项错位即有首、中、尾缺失。
      const end = Math.min(toSequence, coveragePrefix(baseline, replicationLaneId, actorIncarnationId), fromSequence + remaining - 1)
      if (end >= fromSequence && rows[end - fromSequence]?.sequence !== end) {
        throw new SyncServerError(409, 'BASELINE_REQUIRED', 'Install the accepted snapshot before requesting its tail')
      }
      for (const row of rows) operations.push(JSON.parse(String(row.operation_json)) as SyncOperationEnvelope)
      if (operations.length === this.limit) break
    }
    return operations
  }

  /** 按设备及覆盖类型原子合并，客户端自报的向量绝不参与本机前缀计算。 */
  putCoverage(syncSpaceId: string, deviceId: string, report: CoverageReport): void {
    if (!syncSpaceId.trim() || !deviceId.trim()) throw new SyncServerError(400, 'INVALID_COVERAGE', 'Coverage requires authenticated Space and device identity')
    const { kind, coverage } = report
    const incoming = normalizeSyncCoverage(coverage)
    serverTransaction(this.database, 'write', () => {
      const existing = this.database.prepare(
        'SELECT coverage_json FROM sync_server_peer_coverage WHERE sync_space_id=? AND device_id=? AND coverage_kind=? LIMIT 1'
      ).get(syncSpaceId, deviceId, kind) as { coverage_json: string } | undefined
      const previous = existing ? normalizeSyncCoverage(JSON.parse(existing.coverage_json) as SyncCoverage) : {}
      const merged = mergeSyncCoverage(previous, incoming)
      this.database.prepare(`
        INSERT INTO sync_server_peer_coverage(sync_space_id,device_id,coverage_kind,coverage_json,updated_at)
        VALUES(?,?,?,?,?) ON CONFLICT(sync_space_id,device_id,coverage_kind) DO UPDATE SET coverage_json=excluded.coverage_json,updated_at=excluded.updated_at
      `).run(syncSpaceId, deviceId, kind, canonicalJson(JSON.stringify(merged)), Date.now())
    })
  }

  /** 签名基线不等于接收事实，只有恢复锚点可以连接后续真实可转发的日志。 */
  coverage(syncSpaceId: string): SyncCoverageVector {
    const result = emptySyncCoverageVector()
    // 只有接受后的不可变快照可作为补齐缺口的证据，不能用来伪装日志已接收。
    const snapshots = this.database.prepare(`SELECT s.snapshot_class,json_extract(s.snapshot_json,'$.coverage') AS coverage
      FROM sync_server_snapshots s JOIN sync_server_snapshot_state st USING(snapshot_bundle_id)
      WHERE s.sync_space_id=? AND st.state='ACCEPTED'`).iterate(syncSpaceId)
    for (const row of snapshots) {
      const prefix = parseCoverage(JSON.parse(String(row.coverage)))
      result.snapshot = mergeSyncCoverage(result.snapshot, prefix)
      // 只有 OWNER 接受的恢复基线能锚定缺失日志之后的连续 tail。Received 仍从零计算。
      if (row.snapshot_class === 'BOOTSTRAP_RECOVERY') result.retained = mergeSyncCoverage(result.retained, prefix)
    }
    const rows = this.database.prepare(`
      SELECT replication_lane_id,actor_incarnation_id,sequence,state FROM sync_server_operations
      WHERE sync_space_id=? ORDER BY replication_lane_id,actor_incarnation_id,sequence
    `).iterate(syncSpaceId) as unknown as Iterable<{ replication_lane_id: string; actor_incarnation_id: string; sequence: number; state: string }>
    for (const row of rows) {
      result.received[row.replication_lane_id] ??= {}
      const currentReceived = coveragePrefix(result.received, row.replication_lane_id, row.actor_incarnation_id)
      if (row.sequence === currentReceived + 1) {
        result.received[row.replication_lane_id]![row.actor_incarnation_id] = row.sequence
      }

      result.retained[row.replication_lane_id] ??= {}
      const currentRetained = coveragePrefix(result.retained, row.replication_lane_id, row.actor_incarnation_id)
      if (row.sequence === currentRetained + 1 && row.state === 'ACCEPTED') {
        result.retained[row.replication_lane_id]![row.actor_incarnation_id] = row.sequence
      }
    }
    return result
  }
}
