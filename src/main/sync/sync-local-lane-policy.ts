import type { DatabaseSync } from 'node:sqlite'
import type { SyncPolicyByLane, SyncReplicationPolicy } from '../../shared/sync-protocol'
import { SYNC_REPLICATION_LANES, type SyncReplicationLane } from '../../shared/sync-runtime'

/** 本地域策略的可持久化取值，读写共用同一集合。 */
const LANE_POLICIES: readonly string[] = ['ENABLED', 'PAUSED', 'UNSUPPORTED', 'LOCAL_PURGE']

/** 核心元数据和授权是其他域可同步的前提。 */
function disablesRequiredLane(lane: string, policy: unknown): boolean {
  return (lane === 'AUTH' || lane === 'CORE_META') && policy !== 'ENABLED'
}

/** 本机策略按空间隔离，不随远端设置覆盖。 */
export class SyncLocalLanePolicy {
  constructor(private readonly database: DatabaseSync) {}

  /** 读取已知域与策略；损坏的顶层格式不能被视为尚未配置。 */
  read(syncSpaceId: string): SyncPolicyByLane {
    const row = this.database.prepare('SELECT value FROM app_settings WHERE key=?')
      .get(this.key(syncSpaceId)) as { value: string } | undefined
    if (!row) return {}
    // 损坏的持久政策必须显式失败，不能按空政策重新启用 AI 数据。
    const parsed: unknown = JSON.parse(row.value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('SYNC_LANE_POLICY_CORRUPTED')
    const result: SyncPolicyByLane = {}
    for (const [lane, policy] of Object.entries(parsed as Record<string, unknown>)) {
      if (!SYNC_REPLICATION_LANES.includes(lane as SyncReplicationLane)) continue
      if (!LANE_POLICIES.includes(String(policy))) continue
      if (disablesRequiredLane(lane, policy)) continue
      result[lane] = policy as SyncReplicationPolicy
    }
    return result
  }

  /** 写入前拒绝未知策略和核心域停用，保留同空间其他域的设置。 */
  set(syncSpaceId: string, lane: SyncReplicationLane, policy: SyncReplicationPolicy): void {
    if (!SYNC_REPLICATION_LANES.includes(lane) || !LANE_POLICIES.includes(policy)) {
      throw new Error('Unsupported lane policy')
    }
    if (disablesRequiredLane(lane, policy)) {
      throw new Error(lane + ' is a required Sync core lane and cannot be disabled by local policy')
    }
    this.database.prepare(`INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(this.key(syncSpaceId), JSON.stringify({ ...this.read(syncSpaceId), [lane]: policy }), Date.now())
  }

  private key(space: string): string {
    if (!space.trim()) throw new Error('Sync Space ID must not be blank')
    return `sync.lane-policy:${space}`
  }
}
