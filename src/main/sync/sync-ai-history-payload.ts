import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SyncFieldVersionRecord, SyncStateRepository } from './sync-state-repository'
import type { DesktopSyncBlobStateService } from './sync-blob-state'
import type { HistoryDatabase, HistoryWrite } from './sync-ai-history-identity'
import { isHistoryBody, type SyncSnapshotBodies } from './sync-snapshot-bodies'
import { operationBlobRefs, validateHistoryAttachments } from './sync-history-attachments'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import { syncPayloadBlobRefs } from './sync-blob-payload'
import { operationId } from './sync-operation-canonicalizer'
import { mergePayloadVersions } from './sync-payload-merge'
import { resolveLlmSyncPayloadReferences } from './llm-sync-mutation-capture'

export type HistoryPayload = Readonly<Record<string, unknown>>

export interface HistoryStores extends HistoryDatabase {
  readonly runtime: Pick<SyncRuntimeRepository, 'outbox' | 'listVisibleEntityOperations'>
  readonly state: Pick<SyncStateRepository, 'fields' | 'recordTombstone'>
  readonly blobs: Pick<DesktopSyncBlobStateService, 'registerManifest' | 'replaceOwnerReference' |
    'markMissing' | 'markReadyVerified' | 'removeOwnerReferences'>
}

/** 远端操作只读取已应用历史；尚未纳入 Genesis 的本地修改按冻结的因果上下文参与合并。 */
function mergeInputsForEntity({ runtime, identities }: HistoryStores, operation: SyncOperationRecord): SyncOperationRecord[] {
  const retained = runtime.listVisibleEntityOperations(operation)
  const local = runtime.outbox.listGenesisCandidatesForEntity(operation).map((row) => ({
    ...operation,
    operationId: operationId(operation.syncSpaceId, row.actorIncarnationId, row.replicationLaneId, row.sequence),
    actorIncarnationId: row.actorIncarnationId,
    replicationLaneId: row.replicationLaneId,
    sequence: row.sequence,
    logicalClock: row.sequence,
    operationType: row.mutationType,
    causalContextJson: row.causalContextJson,
    payloadJson: resolveLlmSyncPayloadReferences(identities, operation.syncSpaceId, row.payloadJson)
  }))
  return [...local, ...retained, operation]
}

/** 只裁决同代同实体的已应用历史。小字段只投影其胜者，完整记录须恢复其他字段的历史胜者。 */
export function mergeHistoryPayload(stores: HistoryStores, bodies: SyncSnapshotBodies, operation: SyncOperationRecord): HistoryPayload {
  const { syncSpaceId, entityType, entitySyncId, entityGeneration } = operation
  // 旧待办可在传输前由预检直接投影，不能因本机已持有原件就绕过双层引用校验。
  if (operation.operationType === 'UPSERT') operationBlobRefs(operation)
  const { fields } = stores.state
  const stored = fields.iterateForEntity({ syncSpaceId, entityType, entitySyncId, generation: entityGeneration })
  const { winners, pending } = mergePayloadVersions(mergeInputsForEntity(stores, operation), stored)
  // 败选附件也可能在撤销后成为胜者，不能把本次错误配对的引用写入候选历史。
  for (const candidate of pending) {
    if (candidate.fieldId === 'blobRefs' && candidate.sourceOperationId === operation.operationId) {
      validateHistoryAttachments(entityType, syncPayloadBlobRefs({ blobRefs: JSON.parse(candidate.valueJson) }))
    }
  }
  const payload = winningPayload(operation, winners)
  const result = attachHistoryBodies(stores, bodies, { owner: operation, payload, source: 'OPERATION' })
  for (const candidate of pending) fields.retain(candidate)
  for (const winner of winners.values()) fields.upsert(winner)
  return result
}

/** 单字段更新保留原字段名；整条记录按每个字段的独立胜者重建。 */
function winningPayload(operation: SyncOperationRecord, winners: ReadonlyMap<string, SyncFieldVersionRecord>): HistoryPayload {
  if (operation.operationType === 'FIELD_SET') {
    const payload = JSON.parse(operation.payloadJson) as Record<string, unknown>
    const value = JSON.parse(winners.get(String(payload.field))!.valueJson)
    return { ...payload, value }
  }
  return Object.fromEntries([...winners].map(([field, winner]) => [field, JSON.parse(winner.valueJson)]))
}

/** 同一写事务内登记胜者附件和业务字段。必需正文缺件时回滚，可延期的正文由独立验收阶段补齐。 */
export function attachHistoryBodies({ blobs }: HistoryStores, bodies: SyncSnapshotBodies,
  input: { owner: HistoryWrite; payload: HistoryPayload; source: 'PAGED' | 'LEGACY' | 'OPERATION' }): HistoryPayload {
  const { owner, payload, source } = input
  const refs = syncPayloadBlobRefs(payload)
  if (!refs.length) return payload
  validateHistoryAttachments(owner.entityType, refs)
  const result = { ...payload }
  for (const ref of refs) {
    const { manifest, referenceKind } = ref
    const bytes = bodies.readForProjection(ref, source === 'PAGED')
    blobs.registerManifest(manifest, bytes ? 'READY' : 'BLOB_MISSING')
    blobs.replaceOwnerReference(owner.syncSpaceId, {
      replicationLaneId: owner.replicationLaneId, ownerEntityType: owner.entityType, ownerEntitySyncId: owner.entitySyncId,
      ownerEntityGeneration: owner.entityGeneration, referenceKind, hash: manifest.hash
    })
    if (!bytes || bytes.byteLength !== manifest.totalBytes) {
      blobs.markMissing(manifest.hash)
      if (source !== 'LEGACY' && isHistoryBody(owner.entityType, referenceKind)) continue
      throw new SyncApplyDeferredError('BLOB_MISSING:' + manifest.hash)
    }
    blobs.markReadyVerified(manifest.hash, bytes.byteLength)
    result[ref.field] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  }
  return result
}

/** 必需文本沿用历史格式，空字符串不能充当身份或引用。 */
export function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 可空文本保留显式空串，与从未提供的字段区分。 */
export function nullableText(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** 旧版载荷允许数字字符串；缺省排序、版本和时间由对应列的旧格式决定。 */
export function numberValue(value: unknown, legacyValue: number): number {
  const number = Number(value)
  return Number.isFinite(number) ? number : legacyValue
}

/** 可空统计值不将未知用量解释成零。 */
export function nullableNumber(value: unknown): number | null {
  if (value == null) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}
