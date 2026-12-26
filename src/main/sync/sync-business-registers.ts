import { sameRelationOrigin } from './sync-signed-fields'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import type { SyncFieldVersionRecord as Version, SyncStateRepository } from './sync-state-repository'
import { BusinessHistory, subjectOf, type Subject } from './sync-business-history'
import { firstSharedValues } from './sync-business-components'
import { decodeBaseline, type Baseline } from './sync-business-baseline'
import { fieldJson, type Changes } from './sync-business-payload'
import { SyncApplyDeferredError } from './sync-apply-coordinator'
import { SyncVersionToken } from './sync-version-token'

interface MergePlan {
  readonly baseline?: () => Changes
  readonly include?: readonly string[]
}

export interface FieldPatch {
  readonly values: Changes
  readonly logical: ReadonlyMap<string, Version>
  readonly versions: ReadonlyMap<string, Version>
  readonly generation: (type: 'feed' | 'group') => number | null
}

export interface Restoration {
  readonly current: Version
  readonly value: unknown
  readonly generation: (type: 'feed' | 'group') => number | null
}

/** 每个 Genesis 的 token 只搭配自身原值；其它身份共享旧业务值而非来源 token。 */
function baselineValue(input: { shared?: string; previous?: Version; value: unknown }): string {
  if (input.shared == null) return fieldJson(input.value)
  return input.previous?.valueJson ?? decodeBaseline(input.shared).valueJson
}

/** 撤销按来源顺序投影，但同一实体的保留历史只读取一次。 */
function groupBySubject(rows: readonly Version[]): Version[][] {
  const grouped = new Map<string, Version[]>()
  for (const row of rows) {
    const key = JSON.stringify(subjectOf(row))
    const group = grouped.get(key) ?? []
    group.push(row)
    grouped.set(key, group)
  }
  return [...grouped.values()]
}

/** 业务行和字段证据由相同 Inbox 或快照事务提交。本层只管理寄存器及其撤销基线。 */
export class BusinessRegisters {
  constructor(private readonly database: DatabaseSync, private readonly state: SyncStateRepository,
    private readonly history: BusinessHistory) {}

  /** 多字段合并前只截取一次真实旧行；关系代次要跟随胜出 ID 的来源而非独立代次胜者。 */
  merge(op: SyncOperationRecord, changes: Changes, plan: MergePlan = {}): FieldPatch {
    const fields = Object.keys(changes)
    const selected = [...new Set([...fields, ...(plan.include ?? [])])]
    const current = this.state.currentFields(op, selected)
    const members = this.history.members(op)
    if (plan.baseline) this.capture(op, current, { fields, members, read: plan.baseline })
    const merged = this.history.merge(op, changes, current)
    const logical = new Map([...current, ...merged])
    const versions = members.length === 1 ? logical : this.history.project(op, selected, {
      members, pending: { operation: op, changes }
    })
    return {
      logical, versions,
      values: Object.fromEntries([...versions].map(([field, row]) => [field, JSON.parse(row.valueJson)])),
      generation: type => {
        const id = versions.get(type + 'SyncId')
        if (!id) return null
        const field = type + 'Generation'
        // 本次操作仍在 PENDING，普通可见候选查询不会包含它。代次即使败选，也与本次 ID 同源。
        if (id.versionToken === SyncVersionToken.operation(op.actorIncarnationId, op.replicationLaneId, op.sequence) && Object.hasOwn(changes, field)) {
          return this.generation(changes[field], field, false)
        }
        return this.pairedGeneration(id, field, false)
      }
    }
  }

  /** 预先固定替代候选，不重排不同实体之间的恢复次序，也不把另一条被撤销操作当成来源。 */
  restore(rows: readonly Version[], excluded: ReadonlySet<string>, project: (restored: Restoration) => void): void {
    const winners = new Map<Version, Version>()
    for (const group of groupBySubject(rows)) {
      const replacements = this.history.replacements(subjectOf(group[0]!), group.map(row => row.fieldId), excluded)
      for (const row of group) {
        const winner = replacements.get(row.fieldId)
        if (winner) winners.set(row, winner)
      }
    }
    for (const current of rows) this.restoreField(current, winners.get(current), { excluded, project })
  }

  /** 先恢复业务再提交版本；基线关系只能使用旧基线的代次，不能从正在撤销的版本借用代次。 */
  private restoreField(current: Version, winner: Version | undefined,
    batch: { excluded: ReadonlySet<string>; project(restored: Restoration): void }): void {
    const members = this.history.members(current)
    const restored = winner ?? this.original(current, members)
    if (!restored) throw new Error('REBASE_UNSAFE: historical field baseline is unavailable')
    const projected = members.length === 1 ? winner : this.history.project(current, [current.fieldId], { members, excluded: batch.excluded }).get(current.fieldId)
    batch.project({
      current, value: JSON.parse((projected ?? restored).valueJson),
      generation: type => {
        const field = type + 'Generation'
        if (projected) return this.pairedGeneration(projected, field, true)
        const previous = this.baseline(current, field)
        return previous ? this.generation(JSON.parse(previous.valueJson), field, true) : null
      }
    })
    const { syncSpaceId, entityType, entitySyncId, fieldId } = current
    if (!restored.versionToken) {
      this.state.deleteFieldVersion(syncSpaceId, entityType, entitySyncId, fieldId)
      return
    }
    const previous = winner ?? { ...subjectOf(current), fieldId, sourceOperationId: null,
      versionToken: restored.versionToken, valueJson: restored.valueJson }
    this.state.upsertFieldVersion({ ...previous, updatedAt: Date.now() })
  }

  /** 已发布版本可能未给没有直接映射的别名保存基线；只能恢复同代同物理行的首个真实旧值。 */
  private original(current: Version, members: readonly string[]): Baseline | null {
    const own = this.baseline(current, current.fieldId)
    if (own?.versionToken || members.length === 1) return own
    const raw = firstSharedValues(this.database, current, members).get(current.fieldId)
    return raw ? { valueJson: decodeBaseline(raw).valueJson, versionToken: null } : own
  }

  /** 旧版无父代次时只允许零代映射；同代新旧两个实体的同名字段不可混用。 */
  private pairedGeneration(id: Version, field: string, restoring: boolean): number | null {
    const match = this.state.fieldCandidates(id, field).find(row => sameRelationOrigin(row.versionToken, id.versionToken))
    return match ? this.generation(JSON.parse(match.valueJson), field, restoring) : null
  }

  /** 普通应用等待可解释的父引用；回滚遇到坏证据必须终止整个事务。 */
  private generation(value: unknown, field: string, restoring: boolean): number {
    const number = typeof value === 'string' && value.trim() ? Number(value) : value
    if (typeof number === 'number' && Number.isSafeInteger(number) && number >= 0) return number
    if (restoring) throw new Error('REBASE_UNSAFE: invalid ' + field)
    throw new SyncApplyDeferredError('Invalid ' + field)
  }

  /** 首次同步保留本地值；临时授权覆盖稳定 Genesis 时同时保存原 token。 */
  private capture(op: SyncOperationRecord, current: ReadonlyMap<string, Version>,
    plan: { fields: string[]; members: readonly string[]; read(): Changes }): void {
    const pending = plan.fields.filter(field => current.get(field)?.sourceOperationId == null)
    if (!pending.length) return
    const provisional = this.database.prepare('SELECT authorization_state FROM sync_inbox_operation WHERE operation_id=?')
      .get(op.operationId)?.authorization_state === 'PROVISIONAL_AUTHORIZED'
    const fields = pending.filter(field => provisional || !current.has(field))
    if (!fields.length) return
    const values = plan.read()
    const shared = provisional ? firstSharedValues(this.database, op, plan.members) : new Map<string, string>()
    for (const field of fields) {
      if (values[field] === undefined || !Object.hasOwn(values, field)) continue
      const previous = current.get(field)
      const valueJson = baselineValue({ shared: shared.get(field), previous, value: values[field] })
      const raw = previous ? JSON.stringify({ __syncRollbackBaselineV2: true, valueJson, versionToken: previous.versionToken }) : valueJson
      this.storeBaseline(op, field, { raw, replace: provisional })
    }
  }

  /** 多次稳定覆盖保留首次值；临时效果必须从最近稳定业务状态恢复。 */
  private storeBaseline(entity: Subject, field: string, input: { raw: string; replace: boolean }): void {
    this.database.prepare(`INSERT INTO sync_field_rollback_baseline
      (sync_space_id,entity_type,entity_sync_id,entity_generation,field_id,value_json) VALUES(?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,entity_type,entity_sync_id,entity_generation,field_id)
      DO UPDATE SET value_json=excluded.value_json WHERE ?`)
      .run(entity.syncSpaceId, entity.entityType, entity.entitySyncId, entity.entityGeneration, field, input.raw, Number(input.replace))
  }

  /** 读取时按实体代次隔离，不能使用已被删除代次的旧值。 */
  private baseline(entity: Subject, field: string): Baseline | null {
    const row = this.database.prepare(`SELECT value_json FROM sync_field_rollback_baseline
      WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND entity_generation=? AND field_id=?`)
      .get(entity.syncSpaceId, entity.entityType, entity.entitySyncId, entity.entityGeneration, field)
    return row ? decodeBaseline(String(row.value_json)) : null
  }
}
