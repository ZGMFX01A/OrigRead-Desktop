import type { SecretStore } from '../security/secret-store'

interface SyncRollbackWitnessV1 {
  schemaVersion: 1
  profileBinding: string
  deviceId: string | null
  deviceWitnessId: string | null
  actorLaneHighWater: Record<string, number>
}

/** 回滚见证独立于业务库，恢复旧库不得复用已签发的 Dot。 */
const KEY = 'sync.rollback-witness.v1'

export class DesktopSyncRollbackWitnessStore {
  constructor(
    private readonly secretStore: SecretStore,
    private readonly profileBinding: string
  ) {}

  snapshot(): SyncRollbackWitnessV1 {
    return this.load()
  }

  replaceDevice(deviceId: string, witnessId: string): void {
    const current = this.load()
    this.write({ ...current, deviceId, deviceWitnessId: witnessId })
  }

  highWater(actorIncarnationId: string, replicationLaneId: string): number | null {
    return this.load().actorLaneHighWater[this.key(actorIncarnationId, replicationLaneId)] ?? null
  }

  laneHighWater(actorIncarnationId: string): Record<string, number> {
    const prefix = `${actorIncarnationId}|`
    return Object.fromEntries(
      Object.entries(this.load().actorLaneHighWater)
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => [key.slice(prefix.length), value])
    )
  }

  /** 一次持久化同一写事务的连续区间；起点不一致时不推进见证，由分配器报告回滚。 */
  reserveRange(actor: string, lane: string, range: { previous: number; last: number }): boolean {
    const { previous, last } = range
    if (!Number.isSafeInteger(last) || last <= previous || previous < 0) {
      throw new Error('Invalid rollback witness sequence range')
    }
    const current = this.load()
    const key = this.key(actor, lane)
    if ((current.actorLaneHighWater[key] ?? 0) !== previous) return false
    this.write({ ...current, actorLaneHighWater: { ...current.actorLaneHighWater, [key]: last } })
    return true
  }

  /** 已保存的见证损坏或解密失败不能视为首次安装，否则会静默更换已配对设备身份。 */
  private load(): SyncRollbackWitnessV1 {
    const raw = this.secretStore.get(KEY)
    if (!raw && this.secretStore.contains(KEY)) throw new Error('Sync rollback witness cannot be decrypted')
    if (!raw) return this.empty()
    const parsed = JSON.parse(raw) as Partial<SyncRollbackWitnessV1>
    if (parsed.schemaVersion !== 1) throw new Error('Unsupported Sync rollback witness schema')
    if (!validWitness(parsed)) throw new Error('Invalid Sync rollback witness content')
    return parsed.profileBinding === this.profileBinding ? parsed : this.empty()
  }

  // 完整记录一次落入凭据库，不能与 SQLite 一起回退。
  private write(value: SyncRollbackWitnessV1): void {
    this.secretStore.put(KEY, JSON.stringify(value))
  }

  private empty(): SyncRollbackWitnessV1 {
    return {
      schemaVersion: 1,
      profileBinding: this.profileBinding,
      deviceId: null,
      deviceWitnessId: null,
      actorLaneHighWater: {}
    }
  }

  private key(actorIncarnationId: string, replicationLaneId: string): string {
    return `${actorIncarnationId}|${replicationLaneId}`
  }
}

/** 身份与设备见证必须同时存在或同时为空。 */
function validWitness(value: Partial<SyncRollbackWitnessV1>): value is SyncRollbackWitnessV1 {
  const { deviceId, deviceWitnessId, actorLaneHighWater } = value
  if (typeof value.profileBinding !== 'string') return false
  if ((deviceId === null) !== (deviceWitnessId === null)) return false
  if (![deviceId, deviceWitnessId].every(id => id === null || (typeof id === 'string' && id.trim()))) return false
  return actorLaneHighWater != null && typeof actorLaneHighWater === 'object' && !Array.isArray(actorLaneHighWater)
    && Object.values(actorLaneHighWater).every(high => Number.isSafeInteger(high) && high > 0)
}
