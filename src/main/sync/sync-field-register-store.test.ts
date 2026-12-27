import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { applyMigrations } from '../database/migrations'
import { withFrozenSnapshotDatabase } from './sync-frozen-database-context'
import { SyncStateRepository } from './sync-state-repository'
import { SyncVersionToken } from './sync-version-token'

/** 在两份已迁移的真实 SQLite 库放入相同逻辑身份，便于检测查询语句是否绑错连接。 */
function field(value: string) {
  return { syncSpaceId: 'space', entityType: 'group', entitySyncId: 'id', entityGeneration: 0,
    fieldId: 'name', valueJson: JSON.stringify(value), sourceOperationId: null, updatedAt: 1,
    versionToken: SyncVersionToken.genesis(value, { lane: 'LIBRARY', entitySyncId: 'id', fieldId: 'name' }) }
}

it('同一寄存器实例在冻结转换中读取原切点，退出后重新访问活库', () => {
  const live = new DatabaseSync(':memory:')
  const source = new DatabaseSync(':memory:')
  try {
    applyMigrations(live)
    applyMigrations(source)
    const state = new SyncStateRepository(live)
    const current = field('current'), frozen = field('frozen')
    state.fields.upsert(current)
    new SyncStateRepository(source).fields.upsert(frozen)
    const lookup = () => state.fields.find(current)?.valueJson
    expect(lookup()).toBe(current.valueJson)
    withFrozenSnapshotDatabase({ live, source }, () => {
      expect(lookup()).toBe(frozen.valueJson)
      expect(state.fields.candidates(current, current.fieldId).map(row => row.versionToken)).toEqual([frozen.versionToken])
    })
    expect(lookup()).toBe(current.valueJson)
  } finally { source.close(); live.close() }
})

it('业务事务回滚时，当前版本和保留候选一起回滚', () => {
  const db = new DatabaseSync(':memory:')
  try {
    applyMigrations(db)
    const state = new SyncStateRepository(db)
    const row = field('rollback')
    db.exec('BEGIN')
    state.fields.upsert(row)
    expect(state.fields.find(row)?.versionToken).toBe(row.versionToken)
    db.exec('ROLLBACK')
    expect(state.fields.find(row)).toBeNull()
    expect(state.fields.candidates(row, row.fieldId)).toEqual([])
  } finally { db.close() }
})
