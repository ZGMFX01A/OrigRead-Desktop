import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { SyncOperationEnvelope } from '../../shared/sync-protocol'
import type { SyncInboxRecord } from './sync-state-repository'
import type { ApplyContext } from './sync-pending-projection'
import { actorIsolated } from './sync-actor-integrity'
import { authorizeOperation } from './sync-operation-authorization'
import { snapshotEntityTypesForLane } from './sync-genesis-model'
import { PAGED_ENTITY_DEPENDENCY_ORDER, pagedEntityDependencies } from './sync-paged-entity-dependencies'

export type MissingParent = ReturnType<typeof pagedEntityDependencies>[number]
interface Entry { readonly id: string; readonly order: number; readonly checkpoint: string }
type ParentSequence = (parent: MissingParent) => number | undefined
type JoinSource = Pick<SyncOperationEnvelope, 'entityType' | 'replicationLaneId' | 'schemaVersion' |
  'payloadSchemaVersion' | 'operationType' | 'payloadJson'>

/** 旧 Android 入组统一使用 V1 UPSERT，传输层可在 fields 外另附 blobRefs。 */
const JOIN_SCHEMA = 1

/** 旧分配器只对 Reader 订阅和 Chat 的整行生成这两种反序日志。 */
function legacyJoinType(op: JoinSource): boolean {
  if (op.operationType !== 'UPSERT' || op.schemaVersion !== JOIN_SCHEMA || op.payloadSchemaVersion !== JOIN_SCHEMA) return false
  if (op.replicationLaneId !== 'LIBRARY' && op.replicationLaneId !== 'AI_HISTORY') return false
  const types: readonly string[] = snapshotEntityTypesForLane(op.replicationLaneId)
  return types.includes(op.entityType)
}

/** 只识别原始整行包装；外层引用仅供传输，不可用来补写内层字段。 */
export function legacyJoinFields(op: JoinSource, decoded?: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined {
  if (!legacyJoinType(op)) return
  const payload = decoded ?? JSON.parse(op.payloadJson)
  const fields = payload?.fields
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return
  if (Object.keys(payload).some(key => key !== 'fields' && key !== 'blobRefs')) return
  return fields
}

/** 只恢复两个端点均由原作者明确签入旧包装的关系，不借用现有候选补造端点。 */
export function isLegacyJoinRelation(op: SyncOperationRecord): boolean {
  const fields = legacyJoinFields(op)
  if (!fields) return false
  const endpoints = op.entityType === 'conversation_article' ? ['conversationSyncId', 'articleSyncId']
    : op.entityType === 'citation_annotation_ref' ? ['annotationSyncId', 'citationRefSyncId'] : []
  return endpoints.length > 0 && endpoints.every(key => typeof fields[key] === 'string' && fields[key].trim().length > 0)
}

/** 只按真实父身份查询同一条作者链，不把待办最大序号当成可处理的前缀。 */
function parentLookup({ runtime }: ApplyContext, head: SyncOperationRecord): ParentSequence {
  // MIN 默认会沿整条作者序列找首个匹配，按实体索引查找避免每个订阅重复遍历同一段。
  const find = runtime.databaseHandle().prepare(`SELECT MIN(sequence) AS seq FROM sync_operation_log
    INDEXED BY sync_operation_log_space_entity_idx
    WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND actor_incarnation_id=?
      AND replication_lane_id=? AND sequence>? AND operation_type='UPSERT'
      AND (? IS NULL OR entity_generation=?)`)
  // Chat 父引用未携带代次；订阅的旧式无代次引用只能指向零代。
  return parent => {
    const generation = parent.generation ?? null
    const row = find.get(head.syncSpaceId, parent.entityType, parent.entitySyncId, head.actorIncarnationId,
      head.replicationLaneId, head.sequence, generation, generation)
    return row?.seq == null ? undefined : Number(row.seq)
  }
}

/** 跨页只延伸到段内实际引用的后继父行；已在本机、其他作者或其他域的依赖仍由业务写端核实。 */
function dependencies(op: SyncOperationRecord, parent: ParentSequence, missing?: MissingParent): number | undefined {
  const fields = legacyJoinFields(op)
  if (!fields || !Object.keys(fields).length) return
  const refs = pagedEntityDependencies(op.entityType, fields)
  if (missing && !refs.some(ref => ref.entityType === missing.entityType && ref.entitySyncId === missing.entitySyncId &&
    ref.generation === missing.generation)) return
  let through = op.sequence
  for (const ref of refs) {
    const next = parent(ref)
    if (next != null) through = Math.max(through, next)
  }
  return through
}

/** 旧入组不是通用乱序调度。拒绝跨作者、授权变更、显式依赖、空洞、终态或非签名操作。 */
function eligible(context: ApplyContext, head: SyncOperationRecord, op: SyncOperationRecord): boolean {
  return op.syncSpaceId === head.syncSpaceId && op.authorDeviceId === head.authorDeviceId &&
    op.authGrantId === head.authGrantId && op.authEpoch === head.authEpoch && op.buildStatus === 'SIGNED' &&
    !!op.authorSignature && op.dependencyDotsJson === '[]' && context.state.findInboxState(op.operationId) === 'PENDING'
}

/** 先从原序逐条核验，遇到同一实体的多次修改就停止；计划只持有轻量 ID，不缓存整段正文。 */
function plan(context: ApplyContext, head: SyncOperationRecord, missing: MissingParent): Entry[] | undefined {
  const parent = parentLookup(context, head)
  if (parent(missing) == null) return
  const history = context.runtime.listAuthObjects(head.syncSpaceId)
  const seen = new Set<string>()
  const entries: Entry[] = []
  let through = head.sequence
  for (let sequence = head.sequence; sequence <= through; sequence++) {
    const op = context.runtime.findOperationByDot(head.actorIncarnationId, head.replicationLaneId, sequence)
    if (!op || !eligible(context, head, op)) return
    const key = op.entityType + ':' + op.entitySyncId
    if (seen.has(key)) return
    seen.add(key)
    const decision = authorizeOperation(history, op)
    if (decision.rejection || !decision.checkpointId) return
    const end = dependencies(op, parent, sequence === head.sequence ? missing : undefined)
    if (end == null) return
    through = Math.max(through, end)
    const order = PAGED_ENTITY_DEPENDENCY_ORDER.findIndex(type => type === op.entityType)
    entries.push({ id: op.operationId, order, checkpoint: decision.checkpointId })
  }
  return entries
}

/** 首次投影已回滚。重拿写锁后依原流头验证全部准入条件，仅在同一事务内部按真实外键顺序写入。 */
export function recoverLegacyJoin(context: ApplyContext, inbox: SyncInboxRecord,
  input: { now: number; parent: MissingParent }): string[] | undefined {
  const { runtime, state, handler } = context
  const { syncSpaceId: space, actorIncarnationId: actor, replicationLaneId: lane } = inbox
  if (lane !== 'LIBRARY' && lane !== 'AI_HISTORY') return
  return runtime.writeTransaction(() => {
    if (actorIsolated(runtime.databaseHandle(), { space, actor })) return
    if (runtime.findBindingBySpace(space)?.lifecycleState === 'GENESIS_CAPTURING') return
    if (inbox.sequence !== state.processedPrefix(space, lane, actor) + 1) return
    const head = runtime.findOperation(inbox.operationId)
    if (!head || head.authorDeviceId === runtime.findDeviceIdentity()?.deviceId) return
    const entries = plan(context, head, input.parent)
    if (!entries) return
    for (const entry of [...entries].sort((a, b) => a.order - b.order)) {
      state.markAuthorizationStable(entry.id, entry.checkpoint)
      handler.apply(runtime.findOperation(entry.id)!)
    }
    // 全段真实业务效果落地后才按原序确认；连续覆盖仍由现有 Inbox 扫描器计算。
    const operationIds = entries.map(entry => entry.id)
    state.markAppliedBatch({ operationIds, completedAt: input.now })
    return operationIds
  })
}
