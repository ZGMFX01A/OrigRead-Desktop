import { randomUUID } from 'node:crypto'
import type { SyncGenesisSessionRecord, SyncReplicationLane, SyncWritableActorContext } from '../../shared/sync-runtime'
import type { SyncIdentityRepository } from './sync-identity-repository'
import type { SyncRuntimeRepository, SyncLocalSpaceBindingRecord } from './sync-runtime-repository'
import type { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'
import { decodeGenesisFrontiers, encodeGenesisFrontiers } from './sync-genesis-codec'
import { readGenesisFrontiers } from './sync-genesis-cut-frontiers'

export class SyncActorRollbackDetectedError extends Error {}

export interface DesktopGenesisCut {
  genesisSessionId: string
  syncSpaceId: string
  genesisBaselineId: string
  crossDbCutId: string
  capturedAt: number
  laneFrontiers: Record<SyncReplicationLane, Record<string, number>>
}

interface RuntimeSources {
  readonly runtime: SyncRuntimeRepository
  readonly identity: Pick<SyncIdentityRepository, 'insertSpaceIgnore'>
  readonly witness: Pick<DesktopSyncRollbackWitnessStore, 'snapshot' | 'replaceDevice' | 'laneHighWater'>
  readonly isAccountSyncEligible: (localAccountId: number) => boolean
}

/** 协调账户绑定、可写身份和生成阶段。写入资格由当前安装的账户目录决定。 */
export class DesktopSyncRuntimeCoordinator {
  constructor(private readonly sources: RuntimeSources) {}

  /** 既有空间在准备期间仍可捕获变更，不能提前将生命周期降为 PREPARING。 */
  prepareSpace(localAccountId: number, syncSpaceId?: string, now = Date.now()): SyncWritableActorContext {
    const { runtime, identity } = this.sources
    return runtime.transaction(() => {
      // 旧版本可能只删除账户行，遗留的唯一空间绑定会阻止本机重新加入。
      for (const orphan of runtime.listOrphanBindings()) this.detachBinding(orphan, now)
      this.requirePhaseAAccount(localAccountId)
      const existing = runtime.findBinding(localAccountId)
      if (existing && syncSpaceId && existing.syncSpaceId !== syncSpaceId) {
        throw new Error(`Local account ${localAccountId} is already bound to another Sync Space`)
      }
      const binding: SyncLocalSpaceBindingRecord = {
        localAccountId, syncSpaceId: existing?.syncSpaceId ?? syncSpaceId ?? randomUUID(),
        lifecycleState: existing?.lifecycleState ?? 'PREPARING', genesisSessionId: existing?.genesisSessionId ?? null,
        createdAt: existing?.createdAt ?? now, updatedAt: now
      }
      identity.insertSpaceIgnore({ syncSpaceId: binding.syncSpaceId, createdAt: now, updatedAt: now })
      runtime.upsertBinding(binding)
      return this.writableActor(binding, now)
    })
  }

  /** 同一事务登记生成会话和账户阶段。重入保留原会话的切点、时间与已完成进度。 */
  beginGenesisCapture(localAccountId: number, genesisSessionId: string, now = Date.now()): SyncWritableActorContext {
    const { runtime } = this.sources
    return runtime.transaction(() => {
      const current = this.requireBinding(localAccountId)
      if (!genesisSessionId) throw new Error(`No Genesis session for account ${localAccountId}`)
      this.requirePhaseAAccount(localAccountId)
      const binding = { ...current, lifecycleState: 'GENESIS_CAPTURING' as const, genesisSessionId, updatedAt: now }
      runtime.upsertBinding(binding)
      // 先读当前可见基线，不能让尚未发布的新会话遮住原基线。
      const context = this.writableActor(binding, now)
      const existing = runtime.snapshots.findGenesisSession(genesisSessionId)
      runtime.snapshots.upsertGenesisSession(existing ? {
        ...existing, stage: existing.stage === 'FAILED' ? 'CAPTURING' : existing.stage, errorMessage: null, updatedAt: now
      } : {
        genesisSessionId, syncSpaceId: binding.syncSpaceId, genesisBaselineId: randomUUID(), crossDbCutId: randomUUID(),
        stage: 'CAPTURING', capturedAt: null, laneFrontiersJson: '{}', errorMessage: null, createdAt: now, updatedAt: now
      })
      return context
    })
  }

  /** 切点与前沿同事务持久化；仅首次捕获读取当前日志，失败重入不能吸收切点之后的尾部。 */
  captureGenesisCut(localAccountId: number, now = Date.now()): DesktopGenesisCut {
    const { runtime } = this.sources
    return runtime.transaction(() => {
      const { syncSpaceId, genesisSessionId } = this.captureBinding(localAccountId, 'cut')
      const session = runtime.snapshots.findGenesisSession(genesisSessionId)
      if (!session) throw new Error(`Genesis session ${genesisSessionId} is not persisted`)
      if (session.stage !== 'CAPTURING' && session.stage !== 'FAILED') return toGenesisCut(session)

      const fixed = session.crossDbCutId && session.laneFrontiersJson !== '{}'
        ? session : this.freezeFrontiers(syncSpaceId, now)
      const captured: SyncGenesisSessionRecord = {
        ...session, stage: 'CUT_CAPTURED', capturedAt: fixed.capturedAt, laneFrontiersJson: fixed.laneFrontiersJson,
        errorMessage: null, updatedAt: now
      }
      runtime.snapshots.upsertGenesisSession(captured)
      return toGenesisCut(captured)
    })
  }

  /** 只在已固定切点的会话内生成分片，调用方持有发布事务。 */
  withGenesisBarrier<T>(localAccountId: number, work: (session: SyncGenesisSessionRecord) => T): T {
    const { genesisSessionId } = this.captureBinding(localAccountId, 'barrier')
    const session = this.sources.runtime.snapshots.findGenesisSession(genesisSessionId)
    if (!session || !['CUT_CAPTURED', 'SNAPSHOT_BUILT', 'TAIL_REPLAY', 'ACTIVE'].includes(session.stage)) {
      throw new Error(`Genesis session ${genesisSessionId} is not ready for the barrier`)
    }
    return work(session)
  }

  /** 已有基线直接恢复写入，不另建生成会话。 */
  markActive(localAccountId: number, now = Date.now()): SyncWritableActorContext {
    return this.sources.runtime.transaction(() => this.activate(this.requireBinding(localAccountId), now))
  }

  /** 生成完成时同时推进账户和当前空间的生成会话。 */
  completeGenesisActivation(localAccountId: number, genesisSessionId: string, now: number): SyncWritableActorContext {
    const { runtime } = this.sources
    return runtime.transaction(() => {
      const binding = this.requireBinding(localAccountId)
      const session = runtime.snapshots.findGenesisSession(genesisSessionId)
      if (!session || session.syncSpaceId !== binding.syncSpaceId) {
        throw new Error(`Genesis session ${genesisSessionId} is missing or belongs to another Sync Space`)
      }
      const context = this.activate(binding, now)
      runtime.snapshots.upsertGenesisSession({ ...session, stage: 'ACTIVE', updatedAt: now })
      return context
    })
  }

  /** 未绑定的变更只留在本机；重基期间不得与安装器交叉写入。 */
  currentWritableContext(localAccountId: number, now = Date.now()): SyncWritableActorContext | null {
    const { runtime, isAccountSyncEligible } = this.sources
    return runtime.transaction(() => {
      if (!isAccountSyncEligible(localAccountId)) return null
      const binding = runtime.findBinding(localAccountId)
      if (binding?.lifecycleState === 'REBASE_PREPARE') throw new Error('SYNC_INSTALLING_RETRYABLE: Snapshot installation is unfinished')
      if (!binding || !['GENESIS_CAPTURING', 'STAGING', 'ACTIVE'].includes(binding.lifecycleState)) return null
      return this.writableActor(binding, now)
    })
  }

  /** 本机删除账户只解绑并退休写者，不能向同空间的其他设备传播全局删除。 */
  detachLocalAccount<T>(localAccountId: number, work: () => T, now = Date.now()): T {
    const { runtime } = this.sources
    return runtime.transaction(() => {
      const binding = runtime.findBinding(localAccountId)
      if (binding) this.detachBinding(binding, now)
      return work()
    })
  }

  /** 预留序号与本机见证冲突时显式换代，不能复用旧序号。 */
  rotateActor(localAccountId: number, reason: string, now = Date.now()): SyncWritableActorContext {
    if (!reason.trim()) throw new Error('Actor rotation reason is required')
    return this.sources.runtime.transaction(() => {
      const binding = this.requireBinding(localAccountId)
      this.retireActive(binding.syncSpaceId, now)
      const actor = this.createActor(binding.syncSpaceId, this.deviceId(now), now)
      return this.writerContext(binding, actor)
    })
  }

  /** 切点与投影屏障只接受账户当前绑定的生成会话。 */
  private captureBinding(localAccountId: number, phase: 'cut' | 'barrier') {
    const binding = this.sources.runtime.findBinding(localAccountId)
    if (binding?.lifecycleState !== 'GENESIS_CAPTURING') {
      throw new Error(`Genesis ${phase} requires GENESIS_CAPTURING for account ${localAccountId}`)
    }
    if (!binding.genesisSessionId) throw new Error(`Genesis session is missing for account ${localAccountId}`)
    return { syncSpaceId: binding.syncSpaceId, genesisSessionId: binding.genesisSessionId }
  }

  /** 新切点必须有活跃写者；已退休写者只参与历史前缀的合并。 */
  private freezeFrontiers(space: string, now: number) {
    const { runtime } = this.sources
    if (!runtime.findActiveActor(space)) throw new Error(`No active actor for ${space}`)
    const frontiers = readGenesisFrontiers(runtime.databaseHandle(), space)
    return { capturedAt: now, laneFrontiersJson: encodeGenesisFrontiers(frontiers) }
  }

  /** 取得写入资格并清除生成会话指针，后续更新由增量日志承接。 */
  private activate(binding: SyncLocalSpaceBindingRecord, now: number) {
    this.requirePhaseAAccount(binding.localAccountId)
    const active = { ...binding, lifecycleState: 'ACTIVE' as const, genesisSessionId: null, updatedAt: now }
    this.sources.runtime.upsertBinding(active)
    return this.writableActor(active, now)
  }

  /** 先退休再解绑，使同一安装重新加入时分配新的作者代次。 */
  private detachBinding(binding: SyncLocalSpaceBindingRecord, now: number): void {
    this.retireActive(binding.syncSpaceId, now)
    this.sources.runtime.deleteBinding(binding.localAccountId)
  }

  /** 没有活跃写者时历史代次保持不变。 */
  private retireActive(space: string, now: number): void {
    const { runtime } = this.sources
    const active = runtime.findActiveActor(space)
    if (active) runtime.retireActor(active.actorIncarnationId, now)
  }

  /** 生命周期切换只能发生在已绑定的账户上。 */
  private requireBinding(localAccountId: number) {
    const binding = this.sources.runtime.findBinding(localAccountId)
    if (!binding) throw new Error(`No Sync Space binding for account ${localAccountId}`)
    return binding
  }

  /** 创建空间及激活时强制执行与主进程一致的本机账户策略。 */
  private requirePhaseAAccount(localAccountId: number): void {
    if (!this.sources.isAccountSyncEligible(localAccountId)) throw new Error('R10 Phase A only supports Local Account')
  }

  /** 设备或写者任一见证不一致时，先封存旧代次再建立新的写入身份。 */
  private writableActor(binding: SyncLocalSpaceBindingRecord, now: number): SyncWritableActorContext {
    const { runtime } = this.sources
    const { syncSpaceId } = binding
    const deviceId = this.deviceId(now)
    const active = runtime.findActiveActor(syncSpaceId)
    const mismatch = active && this.actorWitnessMismatch(active.actorIncarnationId, syncSpaceId)
    if (active && active.deviceId === deviceId && !mismatch) return this.writerContext(binding, active)
    if (active) runtime.retireActor(active.actorIncarnationId, now)
    return this.writerContext(binding, this.createActor(syncSpaceId, deviceId, now))
  }

  /** 只携带当前序号分配和因果观察所需的账户、空间与写者信息。 */
  private writerContext(binding: SyncLocalSpaceBindingRecord, actor: { deviceId: string; actorIncarnationId: string }) {
    const { localAccountId, syncSpaceId, lifecycleState } = binding
    const { deviceId, actorIncarnationId } = actor
    const observedGenesisBaselinesByLane = this.sources.runtime.snapshots.observedGenesisBaselinesByLane(syncSpaceId)
    return { localAccountId, syncSpaceId, lifecycleState, deviceId, actorIncarnationId, observedGenesisBaselinesByLane }
  }

  /** 外部设备见证不随数据库回滚。已登记身份优先恢复，仅首次使用才创建新身份。 */
  private deviceId(now: number): string {
    const { runtime, witness } = this.sources
    const stored = runtime.findDeviceIdentity()
    const { deviceId, deviceWitnessId } = witness.snapshot()
    if (stored && deviceId === stored.deviceId && deviceWitnessId === stored.witnessId) return stored.deviceId
    if (deviceId && deviceWitnessId) {
      runtime.replaceDeviceIdentity({ deviceId, witnessId: deviceWitnessId, createdAt: stored?.createdAt ?? now, updatedAt: now })
      return deviceId
    }
    const replacement = { deviceId: randomUUID(), witnessId: randomUUID(), createdAt: now, updatedAt: now }
    witness.replaceDevice(replacement.deviceId, replacement.witnessId)
    runtime.replaceDeviceIdentity(replacement)
    return replacement.deviceId
  }

  /** 双向核对所有已写域，数据库或外部见证单边缺失同样需要换代。 */
  private actorWitnessMismatch(actor: string, space: string): boolean {
    const { runtime, witness } = this.sources
    const writers = runtime.outbox.listWriterStates(space, actor)
    const highWater = witness.laneHighWater(actor)
    return writers.length !== Object.keys(highWater).length ||
      writers.some(row => row.lastSequence !== highWater[row.replicationLaneId])
  }

  /** 代次身份在账户所属空间内登记，退休后依然可以作为切点证据。 */
  private createActor(syncSpaceId: string, deviceId: string, now: number) {
    const actorIncarnationId = randomUUID()
    this.sources.runtime.insertActor({ actorIncarnationId, syncSpaceId, deviceId,
      status: 'ACTIVE', createdAt: now, retiredAt: null })
    return { deviceId, actorIncarnationId }
  }
}

/** 恢复新旧两种切点编码；旧会话没有独立采集时间时仍使用原更新时间。 */
function toGenesisCut(session: SyncGenesisSessionRecord): DesktopGenesisCut {
  const laneFrontiers = decodeGenesisFrontiers(session.laneFrontiersJson)
  const { genesisSessionId, syncSpaceId, genesisBaselineId, crossDbCutId, capturedAt, updatedAt } = session
  return { genesisSessionId, syncSpaceId, genesisBaselineId, crossDbCutId, capturedAt: capturedAt ?? updatedAt, laneFrontiers }
}
