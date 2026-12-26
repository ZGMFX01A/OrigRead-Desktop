import type { SyncCoverage, SyncOperationEnvelope, SyncSnapshotBundleWire } from '../../shared/sync-protocol'
import type { SyncApplyCoordinator } from './sync-apply-coordinator'
import { latestStabilityCoverage } from './sync-auth-ledger'
import { decodeBaseline } from './sync-business-baseline'
import { REVERSIBLE_FIELDS } from './sync-business-components'
import type { LegacyRegisters } from './sync-legacy-alias-fields'
import { canonicalJson, canonicalJsonValue } from './sync-operation-canonicalizer'
import { captureOriginalOperation } from './sync-paged-operation-evidence'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { evidenceFields } from './sync-signed-fields'
import type { SyncFieldVersionRecord as Version, SyncStateRepository } from './sync-state-repository'
import { parseOperationVersionToken } from './sync-version-token'

interface Dependencies { runtime: SyncRuntimeRepository; state: SyncStateRepository; apply?: SyncApplyCoordinator }
interface Lane { lane: string; registers: LegacyRegisters; map: boolean }
interface Scope { bundle: SyncSnapshotBundleWire; stable: SyncCoverage; deps: Dependencies }
export type LegacySources = ReadonlyMap<string, SyncOperationEnvelope>

/** 只信本机已验的授权史。没有授权过其他写入者的单 OWNER 旧包不以新检查点为准入条件。 */
export function verifyLegacyWorking(deps: Dependencies, bundle: SyncSnapshotBundleWire, lanes: Iterable<Lane>): LegacySources {
  const sources = new Map<string, SyncOperationEnvelope>()
  if (bundle.snapshotClass !== 'WORKING') return sources
  const history = deps.runtime.listAuthObjects(bundle.syncSpaceId)
  const owner = history.find(object => object.objectType === 'SPACE_ROOT')?.ownerDeviceId
  const onlyOwner = history.every(object => object.objectType === 'SPACE_ROOT' || object.objectType === 'AUTH_STABILITY_CHECKPOINT')
  if (owner && owner === bundle.authorDeviceId && onlyOwner) return sources
  const scope = { bundle, deps, stable: latestStabilityCoverage(history) }
  for (const input of lanes) {
    for (const rows of input.registers.values()) {
      for (const original of provisionalSources(scope, input, rows)) sources.set(original.token, original.envelope)
    }
  }
  return sources
}

/** 只有阅读库允许临时应用的字段需要可逆证据。即使它不是当前胜者，也能改变整个组件的裁决。 */
function* provisionalSources(scope: Scope, input: Lane, rows: ReadonlyMap<string, Version>) {
  const row = rows.values().next().value!
  if (!REVERSIBLE_FIELDS.get(row.entityType)?.includes(row.fieldId)) return
  const permanent = [...rows.values()].some(item => stableVersion(item.versionToken, scope.stable))
  for (const [token, field] of rows) {
    if (token.startsWith('GENESIS_V1|')) continue
    requireCoverage(scope.bundle.coverage, input.lane, token)
    if (stableVersion(token, scope.stable)) continue
    const envelope = verifyOriginal(scope.deps, field, input.map)
    if (!permanent && !localPredecessor(scope, field)) {
      throw new Error('REBASE_UNSAFE: provisional Snapshot field lacks predecessor evidence')
    }
    yield { token, envelope }
  }
}

/** 只有 Genesis 或本机 OWNER 已签认前缀可作不可撤销前任。 */
function stableVersion(token: string, stable: SyncCoverage): boolean {
  if (token.startsWith('GENESIS_V1|')) return true
  const dot = parseOperationVersionToken(token)
  return !!dot && dot.sequence <= (stable[dot.replicationLaneId]?.[dot.actorIncarnationId] ?? 0)
}

/** 已正常应用过的原操作也可使用本机保留的同身份、同代、同字段基线。 */
function localPredecessor(scope: Scope, row: Version): boolean {
  const { state, runtime } = scope.deps
  if (state.fields.candidates(row, row.fieldId).some(item => stableVersion(item.versionToken, scope.stable))) return true
  const previous = runtime.databaseHandle().prepare(`SELECT value_json FROM sync_field_rollback_baseline
    WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND entity_generation=? AND field_id=?`)
    .get(row.syncSpaceId, row.entityType, row.entitySyncId, row.entityGeneration, row.fieldId)
  if (!previous) return false
  const baseline = decodeBaseline(String(previous.value_json))
  const value = JSON.parse(baseline.valueJson)
  return typeof value === (row.fieldId === 'name' ? 'string' : 'boolean') &&
    (baseline.versionToken == null || stableVersion(baseline.versionToken, scope.stable))
}

/** 单包不携带原操作，必须复用正常增量已收的签名日志；验签和当前授权检查与分页安装相同。 */
function verifyOriginal(deps: Dependencies, field: Version, map: boolean): SyncOperationEnvelope {
  const { runtime, state, apply } = deps
  const original = captureOriginalOperation({ runtime, space: field.syncSpaceId, token: field.versionToken })
  if (!original || !apply) throw new Error('REBASE_UNSAFE: provisional Snapshot field lacks original signed operation')
  const peer = state.findPeer(field.syncSpaceId, original.authorDeviceId)
  if (!peer || state.findInboxState(original.operationId) === 'REJECTED') throw new Error('AUTH_FAILED: invalid original Snapshot author')
  apply.verifySnapshotOperation(original, peer.publicKeySpkiBase64)
  requireEffect(field, original)
  if (!map) requireClock(field, original)
  return original
}

/** 旧包中签名过的实体、代次、字段与取值必须同时匹配原操作，不信任同一转发包的其他声明。 */
export function requireEffect(field: Version, original: SyncOperationEnvelope): void {
  if (original.entityType !== field.entityType || original.entitySyncId !== field.entitySyncId ||
      original.entityGeneration !== field.entityGeneration) throw new Error('SNAPSHOT_CORRUPTED: provisional field identity mismatch')
  const values = evidenceFields(original)
  if (!Object.hasOwn(values, field.fieldId) || canonicalJsonValue(values[field.fieldId]) !== canonicalJson(field.valueJson)) {
    throw new Error('SNAPSHOT_CORRUPTED: provisional field value differs from original signed operation')
  }
}

/** 跨域或超出签名覆盖范围的操作不能作为临时字段证据。 */
function requireCoverage(coverage: SyncCoverage, lane: string, token: string): void {
  const dot = parseOperationVersionToken(token)
  if (!dot || dot.replicationLaneId !== lane || dot.sequence > (coverage[lane]?.[dot.actorIncarnationId] ?? 0)) {
    throw new Error('SNAPSHOT_CORRUPTED: field operation is outside signed coverage')
  }
}

/** 数组格式的时钟和观察向量影响选胜，必须逐项核对。 */
function requireClock(field: Version, original: SyncOperationEnvelope): void {
  if (field.logicalClock !== original.logicalClock || !field.causalContextJson ||
      canonicalJson(field.causalContextJson) !== canonicalJson(original.causalContextJson)) {
    throw new Error('SNAPSHOT_CORRUPTED: provisional field causal metadata mismatch')
  }
}
