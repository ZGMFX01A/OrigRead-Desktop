import { SYNC_REPLICATION_LANES, type SyncReplicationLane } from '../../shared/sync-runtime'
import { SYNC_ARTICLE_FULL_CONTENT_FIELD } from './sync-blob-payload'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { liveMembers, memberStatement } from './sync-business-components'
import { capturedFields } from './sync-captured-field'
import { requireExportableConfig, requireExportableConfigField } from './sync-config-export'
import { requireGenesisCutFrontiers } from './sync-genesis-cut-frontiers'
import { captureConfigurations, chatRows } from './sync-genesis-domains'
import { captureGenesisFieldVersion, legacyCandidates, legacyCaptureVariants, type LegacyVariant } from './sync-genesis-field-capture'
import { type GenesisEntity, type GenesisSource, type FixedGenesis, type LanePayload, snapshotEntityTypesForLane } from './sync-genesis-model'
import { type GenesisRows, articleRows, libraryRows } from './sync-genesis-reader'
import type { SyncPagedSnapshotCapture } from './sync-paged-snapshot-capture'
import { SyncStateRepository } from './sync-state-repository'
import { snapshotCheckpoint } from './sync-snapshot-execution'

type Lanes = Record<SyncReplicationLane, LanePayload>
interface Projection extends GenesisRows {
  readonly state: SyncStateRepository
  readonly capture?: SyncPagedSnapshotCapture
  readonly members: ReturnType<typeof memberStatement>
  readonly lanes: Lanes
}

/** 单包和分页只在输出端分流；同一切点按相同业务拓扑、候选证据和代次投影。 */
export function projectGenesis(source: GenesisSource, fixed: FixedGenesis, capture?: SyncPagedSnapshotCapture) {
  const database = source.runtime.databaseHandle()
  const lanes = Object.fromEntries(SYNC_REPLICATION_LANES.map(lane => [lane, { entities: [], fieldVersions: [] }])) as unknown as Lanes
  const input: Projection = { ...source, ...fixed, capture, database, lanes, deferred: capture?.deferBlobIO === true,
    members: memberStatement(database), state: new SyncStateRepository(database), blobState: new DesktopSyncBlobStateService(database) }
  requireGenesisCutFrontiers(input)
  if (capture) capture.retainHistory()
  else retainLegacyHistory(input)
  for (const entity of libraryRows(input)) emit(input, 'LIBRARY', entity)
  for (const entity of articleRows(input)) emit(input, 'ARTICLE_STATE', entity)
  captureConfigurations(input, entity => emit(input, 'CONFIG', entity), capture)
  for (const entity of chatRows(input)) emit(input, 'AI_HISTORY', entity)
  emit(input, 'CORE_META', core(input))
  const observed: Record<string, string[]> = input.deferred ? {} : source.runtime.snapshots.observedGenesisBaselinesByLane(fixed.cut.syncSpaceId)
  if (capture) {
    capture.appendAuth()
    for (const lane of SYNC_REPLICATION_LANES) {
      capture.appendLaneMetadata({ lane, entityTypes: snapshotEntityTypesForLane(lane), observed: observed[lane] ?? [] })
    }
  } else finishLegacy(input)
  return { lanes, observed, blobState: input.blobState }
}

/** 仅本机绑定和设备可形成 CORE_META，远端合并不能替换该描述。 */
function core(input: Projection): GenesisEntity {
  const binding = input.runtime.findBinding(input.account)
  const device = input.runtime.findDeviceIdentity()
  if (binding?.syncSpaceId !== input.cut.syncSpaceId || !device) throw new Error('Missing Genesis binding or device identity')
  const fields = { localAccountId: input.account, syncSpaceId: input.cut.syncSpaceId, lifecycleState: binding.lifecycleState,
    deviceId: device.deviceId, witnessId: device.witnessId }
  return { entityType: 'sync_core', entitySyncId: input.cut.syncSpaceId + ':core', generation: 0, fields }
}

/** 同一物理行的别名各自保留本代字段与候选，不能给兄弟成员补造签名。 */
function emit(input: Projection, lane: SyncReplicationLane, entity: GenesisEntity): void {
  snapshotCheckpoint()
  const { capture, lanes, cut } = input
  const { entityType } = entity
  const variants = capture ? capture.entityVariants(entity) : legacyCaptureVariants(input, entity,
    liveMembers(input.members, { ...entity, entityGeneration: entity.generation, syncSpaceId: cut.syncSpaceId }))
  for (const variant of variants) {
    const { entitySyncId, generation, fields } = variant
    const value = { entityType, entitySyncId, generation, fields }
    if (capture) capture.append({ lane, kind: 'ENTITY', value })
    else {
      requireExportableConfig(entityType, fields)
      lanes[lane].entities.push(value)
    }
    appendFields(input, lane, { ...variant, entityType })
    if (lane !== 'CORE_META') capture?.appendCandidates({ lane, entityType, entitySyncId, generation })
  }
}

/** 同代寄存器按实体批量读取一次，正文沿用既有字段 ID，未持有正文时不制造空版本。 */
function appendFields(input: Projection, lane: SyncReplicationLane, entity: LegacyVariant & { entityType: string }): void {
  const { entityType, entitySyncId, generation: entityGeneration } = entity
  const fields = versionFields(entity)
  const subject = { syncSpaceId: input.cut.syncSpaceId, entityType, entitySyncId, entityGeneration }
  const current = entity.evidence ?? input.state.fields.current(subject, [...fields.keys()])
  for (const [fieldId, value] of fields) {
    const version = captureGenesisFieldVersion(input, { lane, entityType, entitySyncId, entityGeneration, fieldId, value }, current.get(fieldId))
    if (input.capture) input.capture.appendVersion({ lane, value: { ...version } })
    else input.lanes[lane].fieldVersions.push(version)
  }
}

/** 历史操作先还原变换前的签名值，再读寄存器；已拒绝及未生效的入站日志不属于快照。 */
function retainLegacyHistory(input: Projection): void {
  for (const operation of input.runtime.iterateOperationsForSnapshot(input.cut.syncSpaceId)) {
    for (const field of capturedFields(input.state, operation, input.cut.capturedAt)) input.state.fields.retainCaptured(field)
  }
}

/** 旧包的 AUTH 为完整账本；字段候选仅保留本包实体拥有的字段，败者同样受凭据限制。 */
function finishLegacy(input: Projection): void {
  const { cut, lanes, runtime, state } = input
  const objects = runtime.listAuthObjects(cut.syncSpaceId)
  if (!objects.some(object => object.objectType === 'SPACE_ROOT')) throw new Error('Genesis AUTH shard requires a verified SPACE_ROOT')
  lanes.AUTH.entities.push({ entityType: 'auth_ledger', entitySyncId: cut.syncSpaceId + ':auth',
    generation: objects.reduce((epoch, object) => Math.max(epoch, object.authEpoch), 0), fields: { objects } })
  lanes.AI_HISTORY.entities.sort((a, b) => a.entityType.localeCompare(b.entityType) || a.entitySyncId.localeCompare(b.entitySyncId))
  const candidates = legacyCandidates(state.fields.listCandidates(cut.syncSpaceId))
  for (const lane of Object.values(lanes)) {
    const unique = new Map<string, LanePayload['fieldVersions'][number]>()
    for (const row of lane.fieldVersions.flatMap(candidates)) {
      requireExportableConfigField({ type: row.entityType, field: row.fieldId, valueJson: row.valueJson })
      unique.set(JSON.stringify([row.entityType, row.entitySyncId, row.entityGeneration, row.fieldId, row.versionToken]), row)
    }
    lane.fieldVersions = [...unique.values()]
  }
}

/** 只将成员实际拥有的字段映射到协议寄存器。 */
function versionFields(entity: LegacyVariant & { entityType: string }) {
  const fields = new Map<string, unknown>()
  for (const [key, value] of Object.entries(entity.fields)) {
    if (entity.evidence && !entity.evidence.has(key)) continue
    const body = entity.entityType === 'article' && key === 'fullContentHash'
    if (body && value == null) continue
    fields.set(body ? SYNC_ARTICLE_FULL_CONTENT_FIELD : key, value)
  }
  return fields
}
