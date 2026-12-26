import type { DatabaseSync } from 'node:sqlite'
import type { SyncCoverage } from '../../shared/sync-protocol'
import type { LanSpaceRequest } from './lan-peer-auth'
import { parseBody, LanFailure, type LanReply } from './lan-http'

interface CoverageReport {
  received: SyncCoverage
  applied: SyncCoverage
  retained: SyncCoverage
  coverage: SyncCoverage
}
interface StoredReport {
  received_json: string
  applied_json: string
  retained_json: string
  coverage_json: string
}

/** 进度可为显式的 0；只合并同一 actor/lane 的连续前缀，不把已收当成已应用。 */
function mergeCoverage(...sources: SyncCoverage[]): SyncCoverage {
  const result: SyncCoverage = Object.create(null)
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('INVALID_COVERAGE')
    for (const [lane, actors] of Object.entries(source)) {
      if (!lane.trim()) throw new Error('INVALID_COVERAGE')
      const merged = mergeActors(result[lane], actors)
      if (Object.keys(merged).length) result[lane] = merged
    }
  }
  return result
}

/** actor 由对端提交，使用无原型字典保存原始标识。 */
function mergeActors(previous: Record<string, number> | undefined, actors: Record<string, number>) {
  if (!actors || typeof actors !== 'object' || Array.isArray(actors)) throw new Error('INVALID_COVERAGE')
  const merged: Record<string, number> = Object.assign(Object.create(null), previous)
  for (const [actor, prefix] of Object.entries(actors)) {
    if (!actor.trim() || !Number.isSafeInteger(prefix) || prefix < 0) throw new Error('INVALID_COVERAGE')
    merged[actor] = Math.max(merged[actor] ?? 0, prefix)
  }
  return merged
}

/** 兼容旧的单项 coverage 字段，仅映射到 URL 指明的那一种进度。 */
function parseReport(input: Partial<CoverageReport>, kind?: string): CoverageReport {
  const value = (key: 'received' | 'applied' | 'retained') =>
    mergeCoverage(input[key] ?? (kind === key ? input.coverage : undefined) ?? {})
  const received = value('received')
  return {
    received, applied: value('applied'), retained: value('retained'),
    coverage: mergeCoverage(input.coverage ?? received)
  }
}

/** 读、合并、写均使用已认证的设备 ID，不能由正文指定其他设备的进度。 */
function persist(db: DatabaseSync, { syncSpaceId, remoteDeviceId }: LanSpaceRequest, report: CoverageReport): void {
  const previous = db.prepare(`SELECT received_json,applied_json,retained_json,coverage_json
    FROM sync_peer_coverage_report WHERE sync_space_id=? AND peer_device_id=? LIMIT 1`)
    .get(syncSpaceId, remoteDeviceId) as unknown as StoredReport | undefined
  // 损坏的持久进度不能被本次报告静默覆盖。
  const encode = (raw: string | undefined, next: SyncCoverage) =>
    JSON.stringify(mergeCoverage(raw == null ? {} : JSON.parse(raw), next))
  db.prepare(`INSERT INTO sync_peer_coverage_report
      (sync_space_id, peer_device_id, received_json, applied_json, retained_json, coverage_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sync_space_id, peer_device_id) DO UPDATE SET
      received_json = excluded.received_json,
      applied_json = excluded.applied_json,
      retained_json = excluded.retained_json,
      coverage_json = excluded.coverage_json,
      updated_at = excluded.updated_at`).run(
    syncSpaceId, remoteDeviceId,
    encode(previous?.received_json, report.received), encode(previous?.applied_json, report.applied),
    encode(previous?.retained_json, report.retained), encode(previous?.coverage_json, report.coverage), Date.now()
  )
}

/** 区分对端提交无效与本地持久化失败，后者不能回复已接收。 */
export function recordLanCoverage(db: DatabaseSync, request: LanSpaceRequest): LanReply {
  const input = parseBody<Partial<CoverageReport>>(request.body)
  let report: CoverageReport
  try {
    report = parseReport(input, request.segments[4])
  } catch (error) {
    // 无效前缀在访问本机进度前拒绝。
    throw new LanFailure(400, 'INVALID_COVERAGE', error instanceof Error ? error.message : String(error))
  }
  try {
    persist(db, request, report)
  } catch (error) {
    // 保留数据库或历史记录的原始故障原因。
    throw new LanFailure(500, 'COVERAGE_PERSIST_FAILED', error instanceof Error ? error.message : String(error))
  }
  return { status: 204, body: null }
}
