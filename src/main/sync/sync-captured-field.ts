import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { toSyncOperationEnvelope } from '../../shared/sync-protocol'
import { canonicalJsonValue } from './sync-operation-canonicalizer'
import { verifySyncOperationSignature } from './sync-operation-wire'
import { evidenceFields } from './sync-signed-fields'
import type { SyncFieldVersionRecord, SyncStateRepository } from './sync-state-repository'
import { SyncVersionToken } from './sync-version-token'

export interface CapturedField extends SyncFieldVersionRecord { readonly convertedValueJson?: string }

/** 只识别旧 Desktop 在入库前实际做过的两个转换，不能把任意不同的候选解释成同义值。 */
function convertedValue(op: SyncOperationRecord, field: string, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (op.entityType === 'feed' && field === 'sourceType') {
    const normalized = value.trim().toLowerCase()
    return normalized !== value && ['rss', 'website', 'json'].includes(normalized) ? JSON.stringify(normalized) : undefined
  }
  if (!legacyParentField(op.entityType, field)) return undefined
  return /^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value)) ? JSON.stringify(Number(value)) : undefined
}

/** 只有 Feed 和 Article 的父代次曾在入库前从字符串转成数字。 */
function legacyParentField(type: string, field: string): boolean {
  return type === 'feed' && field === 'groupGeneration' || type === 'article' && field === 'feedGeneration'
}

/** 用同一 Dot 的真实操作恢复原始字段。只在旧转换确实存在时验签，禁止从其它身份或代次纠正此行。 */
export function* capturedFields(state: SyncStateRepository, op: SyncOperationRecord, updatedAt: number): Generator<CapturedField> {
  const versionToken = SyncVersionToken.operation(op.actorIncarnationId, op.replicationLaneId, op.sequence)
  let verified = false
  for (const [fieldId, value] of Object.entries(evidenceFields(op))) {
    const row = { syncSpaceId: op.syncSpaceId, entityType: op.entityType, entitySyncId: op.entitySyncId,
      entityGeneration: op.entityGeneration, fieldId, versionToken, sourceOperationId: op.operationId,
      causalContextJson: op.causalContextJson, logicalClock: op.logicalClock, updatedAt, valueJson: canonicalJsonValue(value) }
    const convertedValueJson = convertedValue(op, fieldId, value)
    if (convertedValueJson === undefined || !state.fields.hasConversion(row, convertedValueJson)) {
      yield row
      continue
    }
    if (!verified) {
      const peer = state.findPeer(op.syncSpaceId, op.authorDeviceId)
      if (op.buildStatus !== 'SIGNED' || !peer || !verifySyncOperationSignature(toSyncOperationEnvelope(op), peer.publicKeySpkiBase64)) {
        throw new Error('AUTH_FAILED: cannot restore converted Snapshot field without verified source')
      }
      verified = true
    }
    yield { ...row, convertedValueJson }
  }
}
