import type { DatabaseSync } from 'node:sqlite'
import { coverageDominates, type SyncAuthProtocolObject, type SyncSnapshotBundleWire } from '../../../shared/sync-protocol'
import { canonicalJson } from '../sync-operation-canonicalizer'
import type { ServerAuthLedger } from './server-auth-ledger'
import { ServerStorageError, SyncServerError } from './server-error'
import { requireManifest, requireRecoveryAcceptance, snapshotAdmission, type SnapshotRules } from './server-snapshot-policy'
import { serverTransaction } from './server-transaction'

/** 以完整签名清单为存储单元；候选晋升不改清单和原始签名。 */
export class ServerSnapshotStore {
  constructor(
    private readonly database: DatabaseSync,
    private readonly auth: Pick<ServerAuthLedger, 'authLedger' | 'findMember'>,
    private readonly rules: SnapshotRules
  ) {}

  /** 在同一事务内核对当前成员、基线、不可变 ID，并同时发布清单和状态。 */
  put(snapshot: SyncSnapshotBundleWire): void {
    requireManifest(snapshot, this.rules)
    const canonical = canonicalJson(JSON.stringify(snapshot))
    serverTransaction(this.database, 'write', () => {
      const state = snapshotAdmission(snapshot, this.auth, this.rules)
      const existing = this.database.prepare('SELECT root_hash, snapshot_json FROM sync_server_snapshots WHERE snapshot_bundle_id=?')
        .get(snapshot.snapshotBundleId)
      if (existing) {
        if (existing.root_hash !== snapshot.rootHash || existing.snapshot_json !== canonical) {
          throw new SyncServerError(409, 'SNAPSHOT_COLLISION', 'Snapshot identity is immutable and differs from stored snapshot')
        }
        return
      }
      const manifest = this.database.prepare(`
        INSERT INTO sync_server_snapshots(snapshot_bundle_id,sync_space_id,snapshot_class,captured_at,root_hash,snapshot_json,created_at)
        VALUES(?,?,?,?,?,?,?)
      `).run(snapshot.snapshotBundleId, snapshot.syncSpaceId, snapshot.snapshotClass, snapshot.capturedAt, snapshot.rootHash, canonical, Date.now())
      const status = this.database.prepare(`
        INSERT INTO sync_server_snapshot_state(snapshot_bundle_id,state,updated_at) VALUES(?,?,?)
      `).run(snapshot.snapshotBundleId, state, Date.now())
      if (manifest.changes !== 1 || status.changes !== 1) throw new ServerStorageError('Incomplete snapshot write')
    })
  }

  /** 接受证明只对本空间内指定的恢复候选生效；重复晋升仍核验当前 OWNER。 */
  promote(syncSpaceId: string, snapshotBundleId: string, acceptance: SyncAuthProtocolObject): void {
    serverTransaction(this.database, 'write', () => {
      const row = this.database.prepare(`SELECT snapshot_class FROM sync_server_snapshots
        WHERE sync_space_id=? AND snapshot_bundle_id=?`).get(syncSpaceId, snapshotBundleId)
      if (row?.snapshot_class !== 'BOOTSTRAP_RECOVERY') {
        throw new SyncServerError(404, 'SNAPSHOT_INCOMPATIBLE', 'Recovery Snapshot candidate was not found')
      }
      requireRecoveryAcceptance({ syncSpaceId, snapshotBundleId }, acceptance, this.auth)
      const status = this.database.prepare(`UPDATE sync_server_snapshot_state SET state='ACCEPTED',updated_at=?
        WHERE snapshot_bundle_id=?`).run(Date.now(), snapshotBundleId)
      if (status.changes !== 1) throw new ServerStorageError('Missing recovery snapshot state')
    })
  }

  /** 边读取边淘汰受支配的旧头；只有遍历结束后仍有不可比较的头才需要客户端合并。 */
  latest(syncSpaceId: string, snapshotClass?: SyncSnapshotBundleWire['snapshotClass'], lanes?: string[]): SyncSnapshotBundleWire | null {
    const classFilter = snapshotClass ? ' AND snapshot_class=?' : ''
    const params = snapshotClass ? [syncSpaceId, snapshotClass] : [syncSpaceId]
    const rows = this.database.prepare(`
      SELECT snapshot_json FROM sync_server_snapshots
      WHERE sync_space_id=?${classFilter}
        AND (snapshot_class<>'BOOTSTRAP_RECOVERY' OR EXISTS(SELECT 1 FROM sync_server_snapshot_state WHERE snapshot_bundle_id=sync_server_snapshots.snapshot_bundle_id AND state='ACCEPTED'))
      ORDER BY captured_at DESC
    `).iterate(...params)
    const requested = new Set(lanes)
    let heads: SyncSnapshotBundleWire[] = []
    for (const row of rows) {
      const candidate = JSON.parse(String(row.snapshot_json)) as SyncSnapshotBundleWire
      if (!candidate.authorSignature || !exactScope(candidate, requested)) continue
      if (heads.some(head => supersedes(head, candidate))) continue
      heads = heads.filter(head => !supersedes(candidate, head))
      heads.push(candidate)
    }
    if (heads.length > 1) throw new SyncServerError(409, 'SNAPSHOT_HEADS_INCOMPARABLE', 'Multiple Snapshot heads require a client merge')
    return heads[0] ?? null
  }
}

/** 签名覆盖整个清单；请求部分泳道时，不能删改分片或泄漏未请求的内容。 */
function exactScope(snapshot: SyncSnapshotBundleWire, requested: Set<string>): boolean {
  if (!requested.size) return true
  const lanes = new Set(snapshot.shards.map(shard => shard.replicationLaneId))
  return lanes.size === requested.size && [...requested].every(lane => lanes.has(lane))
}

/** 覆盖严格领先即可淘汰旧头；覆盖相等还需核对原清单中的前缀、策略与根。 */
function supersedes(left: SyncSnapshotBundleWire, right: SyncSnapshotBundleWire): boolean {
  if (!coverageDominates(left.coverage, right.coverage)) return false
  if (!coverageDominates(right.coverage, left.coverage)) return true
  return left.rootHash === right.rootHash && left.policyHash === right.policyHash &&
    canonicalJson(JSON.stringify(left.coverage)) === canonicalJson(JSON.stringify(right.coverage))
}
