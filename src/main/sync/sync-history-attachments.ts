import type { SyncOperationEnvelope, SyncPayloadBlobRef } from '../../shared/sync-protocol'
import { syncPayloadBlobRefs } from './sync-blob-payload'
import { legacyJoinFields } from './sync-legacy-join'

export interface Column { readonly table: string; readonly column: string }
interface Attachment { readonly type: string; readonly field: string; readonly late?: Column }

/** 传输、备份和投影共用实体、用途与字段契约。只有标注 late 的正文可在元数据之后写入。 */
export const ATTACHMENTS: ReadonlyMap<string, Attachment> = new Map([
  ['tool_result', { type: 'tool_call', field: 'resultContent' }],
  ['conversation_article_original', { type: 'conversation_article', field: 'originalContent' }],
  ['context_snapshot', { type: 'context_ref', field: 'contentSnapshot',
    late: { table: 'llm_context_refs', column: 'content_snapshot' } }],
  ['context_prompt_snapshot', { type: 'context_ref', field: 'promptContentSnapshot',
    late: { table: 'llm_context_refs', column: 'prompt_content_snapshot' } }],
  ['evidence_text', { type: 'evidence_block', field: 'textSnapshot',
    late: { table: 'llm_evidence_blocks', column: 'text_snapshot' } }],
  ['citation_quote', { type: 'citation_ref', field: 'quoteSnapshot',
    late: { table: 'llm_citation_refs', column: 'quote_snapshot' } }]
])

/** 一次核对全部引用后才能登记清单；不能让远端 field 把提示正文写入原文列。 */
export function validateHistoryAttachments(type: string, refs: readonly SyncPayloadBlobRef[]): void {
  for (const ref of refs) {
    const expected = ATTACHMENTS.get(ref.referenceKind)
    if (!expected || expected.type !== type || expected.field !== ref.field) {
      throw new Error(`AI_HISTORY_BLOB_FIELD_MISMATCH: ${type}/${ref.referenceKind}/${ref.field}`)
    }
  }
}

/** 旧入组的字段来自冻结视图，外层来自发布时的引用图。相同用途只传一次，不以任一层掩盖冲突。 */
export function operationBlobRefs(op: Pick<SyncOperationEnvelope, 'entityType' | 'replicationLaneId' | 'schemaVersion' |
  'payloadSchemaVersion' | 'operationType' | 'payloadJson'>): SyncPayloadBlobRef[] {
  const payload = JSON.parse(op.payloadJson)
  const outer = syncPayloadBlobRefs(payload)
  if (op.replicationLaneId !== 'AI_HISTORY') return outer
  const fields = legacyJoinFields(op, payload)
  if (!fields) return outer
  const refs = [...syncPayloadBlobRefs(fields), ...outer]
  validateHistoryAttachments(op.entityType, refs)
  const byKind = new Map<string, SyncPayloadBlobRef>()
  for (const ref of refs) {
    const prior = byKind.get(ref.referenceKind)
    if (prior && !sameCommitment(prior, ref)) throw new Error('AI_HISTORY_BLOB_CONFLICT: ' + ref.referenceKind)
    byKind.set(ref.referenceKind, ref)
  }
  return [...byKind.values()]
}

/** 设备本地引用计数不属于原文承诺，摘要、长度和存储属性均须一致。 */
function sameCommitment(a: SyncPayloadBlobRef, b: SyncPayloadBlobRef): boolean {
  const x = a.manifest, y = b.manifest
  return x.hash === y.hash && x.totalBytes === y.totalBytes && x.mediaType === y.mediaType &&
    x.compression === y.compression && x.encryptionInfoJson === y.encryptionInfoJson &&
    x.availabilityPolicy === y.availabilityPolicy && x.durability === y.durability
}
