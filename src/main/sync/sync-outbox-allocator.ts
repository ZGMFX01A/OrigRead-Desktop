import type {
  SyncOutboxDraft,
  SyncOutboxRecord,
  SyncReplicationLane,
  SyncWritableActorContext
} from '../../shared/sync-runtime'
import { recoverableWriterPrefixes } from './sync-default-group-recovery'
import { SyncActorRollbackDetectedError } from './sync-runtime-coordinator'
import type { SyncLaneWriterStateRecord } from './sync-writer-journal'
import type { SyncRuntimeRepository, SyncAppliedFrontierRecord } from './sync-runtime-repository'
import { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'


/** 配对基线之外的显式观察也要进入冻结上下文，不能等构建器补写。 */
interface AllocationOptions {
  now?: number
  additionalObservedFrontiers?: readonly SyncAppliedFrontierRecord[]
}

interface AllocationBatch<T> extends AllocationOptions {
  entries: readonly T[]
  draft: (entry: T) => SyncOutboxDraft
  record?: (entry: T, outbox: SyncOutboxRecord) => void
}

/** 一次见证写只覆盖同一事务、同一通道的连续 Dot，不合并业务操作。 */
export class DesktopSyncOutboxAllocator {
  constructor(
    private readonly runtime: SyncRuntimeRepository,
    private readonly witness: DesktopSyncRollbackWitnessStore
  ) {}

  /** 单条和批量共用同一套见证、序号及因果冻结规则。 */
  allocate(context: SyncWritableActorContext, lane: SyncReplicationLane, draft: SyncOutboxDraft & AllocationOptions): SyncOutboxRecord {
    const { now, additionalObservedFrontiers } = draft
    return this.allocateBatch(context, lane, { entries: [draft], draft: entry => entry, now, additionalObservedFrontiers })!
  }

  /** 先锁定数据库再预留外部见证；事务失败保留见证，下一写入由协调器切换 Actor。 */
  allocateBatch<T>(context: SyncWritableActorContext, lane: SyncReplicationLane, batch: AllocationBatch<T>): SyncOutboxRecord | undefined {
    if (!batch.entries.length) return
    if (!['GENESIS_CAPTURING', 'REBASE_PREPARE', 'STAGING', 'ACTIVE'].includes(context.lifecycleState)) {
      throw new Error(`Outbox allocation is not allowed in ${context.lifecycleState}`)
    }
    return this.runtime.writeTransaction(() => this.writeBatch(context, lane, batch))
  }

  /** 同一事务内外部前缀不变；逐条推进本通道，当前 Dot 只能观察到自己的直接前驱。 */
  private writeBatch<T>(context: SyncWritableActorContext, lane: SyncReplicationLane, batch: AllocationBatch<T>) {
    const { syncSpaceId, actorIncarnationId } = context
    // 旧 Actor 尚未签出的本地操作也已被这次写入观察；外部见证的未提交预留绝不能当成已提交前缀。
    const writers = recoverableWriterPrefixes(this.runtime.databaseHandle(),
      this.runtime.outbox.listWriterStates(syncSpaceId), context)
    const ownLane = (row: typeof writers[number]) =>
      row.actorIncarnationId === actorIncarnationId && row.replicationLaneId === lane
    const previous = writers.find(ownLane)?.lastSequence ?? 0
    const last = previous + batch.entries.length
    const applied = [...this.runtime.listAppliedFrontiers(syncSpaceId), ...(batch.additionalObservedFrontiers ?? [])]
    if (!this.witness.reserveRange(actorIncarnationId, lane, { previous, last })) {
      throw new SyncActorRollbackDetectedError(`Actor/lane high-water mismatch for ${actorIncarnationId}/${lane}: db=${previous}`)
    }
    const otherWriters = writers.filter(row => !ownLane(row))
    const writer = { syncSpaceId, actorIncarnationId, replicationLaneId: lane, lastSequence: previous, updatedAt: 0 }
    const frontier = [...otherWriters, writer]
    let outbox: SyncOutboxRecord | undefined
    for (const entry of batch.entries) {
      const causalContextJson = freezeCausalContext(frontier, applied, context.observedGenesisBaselinesByLane ?? {})
      writer.updatedAt = batch.now ?? Date.now()
      writer.lastSequence++
      outbox = outboxRecord(writer, batch.draft(entry), causalContextJson)
      this.runtime.outbox.insertOutbox(outbox)
      batch.record?.(entry, outbox)
    }
    this.runtime.outbox.upsertWriterState(writer)
    return outbox
  }
}

/** Dot 标识、逻辑时钟和落库时间均来自当前写入，新增的分配选项不进入协议。 */
function outboxRecord(
  writer: SyncLaneWriterStateRecord,
  draft: SyncOutboxDraft,
  causalContextJson: string
): SyncOutboxRecord {
  const { syncSpaceId, actorIncarnationId, replicationLaneId, lastSequence: sequence, updatedAt } = writer
  return {
    outboxId: `${actorIncarnationId}:${replicationLaneId}:${sequence}`,
    syncSpaceId, actorIncarnationId, replicationLaneId, sequence,
    entityType: draft.entityType, entitySyncId: draft.entitySyncId,
    entityGeneration: draft.entityGeneration ?? 0,
    mutationType: draft.mutationType, payloadSchemaVersion: draft.payloadSchemaVersion ?? 1,
    payloadJson: draft.payloadJson, causalContextJson,
    observedEntityVersionJson: draft.observedEntityVersionJson ?? null,
    status: 'PENDING_BUILD', createdAt: updatedAt, updatedAt, genesisIncludedAt: null
  }
}

/** 同名作者和通道合并取最大前缀，按协议稳定排序。 */
function freezeCausalContext(
  writerStates: SyncLaneWriterStateRecord[],
  applied: SyncAppliedFrontierRecord[],
  observedGenesisBaselinesByLane: Record<string, string[]>
): string {
  const prefixes = new Map<string, number>()
  const merge = (lane: string, actor: string, prefix: number): void => {
    if (prefix <= 0) return
    const key = `${lane}\u0000${actor}`
    prefixes.set(key, Math.max(prefixes.get(key) ?? 0, prefix))
  }
  writerStates.forEach((state) => merge(state.replicationLaneId, state.actorIncarnationId, state.lastSequence))
  applied.forEach((state) => merge(state.replicationLaneId, state.actorIncarnationId, state.appliedPrefix))

  const lanes = new Map<string, Array<{ actorIncarnationId: string; prefix: number }>>()
  for (const [key, prefix] of [...prefixes.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const separator = key.indexOf('\u0000')
    if (separator <= 0 || separator >= key.length - 1) throw new Error(`Invalid causal frontier key: ${key}`)
    const lane = key.slice(0, separator)
    const actor = key.slice(separator + 1)
    const values = lanes.get(lane) ?? []
    values.push({ actorIncarnationId: actor, prefix })
    lanes.set(lane, values)
  }
  const result: { schemaVersion: number; lanes: Array<{ replicationLaneId: string; actors: Array<{ actorIncarnationId: string; prefix: number }> }>; observedGenesisBaselinesByLane?: Record<string, string[]> } = {
    schemaVersion: 1,
    lanes: [...lanes.entries()].map(([replicationLaneId, actors]) => ({ replicationLaneId, actors }))
  }
  const observed = Object.fromEntries(Object.entries(observedGenesisBaselinesByLane)
    .filter(([, baselines]) => baselines.length > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([lane, baselines]) => [lane, [...new Set(baselines)].sort()]))
  if (Object.keys(observed).length > 0) result.observedGenesisBaselinesByLane = observed
  return JSON.stringify(result)
}
