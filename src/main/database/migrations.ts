import type { DatabaseSync } from 'node:sqlite'
import { CURRENT_SCHEMA_VERSION, type Migration } from './migration-definition'
export { CURRENT_SCHEMA_VERSION, DEFAULT_LOCAL_ACCOUNT_ID, CURRENT_ACCOUNT_SETTING_KEY, defaultGroupId, DEFAULT_GROUP_ID } from './migration-definition'
import { initialMigrations } from './migrations-initial'
import { accountsMigrations } from './migrations-accounts'
import { sourcesMigrations } from './migrations-sources'
import { conversationsMigrations } from './migrations-conversations'
import { annotationsMigrations } from './migrations-annotations'
import { subscriptionMigration } from './migration-subscriptions'
import { readingHistoryMigration } from './migration-reading-history'
import { groupHierarchyMigration } from './migration-group-hierarchy'

import { syncMigrations } from './migrations-sync'

// v13 起两个分支独立发版，主线用户在下一笔迁移中原子补齐同号的同步表。
const FIRST_SYNC_VERSION = 13
const LAST_SHARED_VERSION = 17
function migrateOverlappingVersions(database: DatabaseSync, version: number): void {
  if (version < FIRST_SYNC_VERSION || version > LAST_SHARED_VERSION) return
  if (hasTable(database, 'sync_spaces')) return
  for (const step of syncMigrations) {
    if (step.version > version) break
    step.up(database)
  }
}

// 主线 v14、v15 各自原子创建新表；旧同步用户需要补齐这两组表。
function convergeLibrary(database: DatabaseSync): void {
  if (!hasTable(database, 'json_feed_rules')) subscriptionMigration.up(database)
  if (!hasTable(database, 'reading_history')) readingHistoryMigration.up(database)
  groupHierarchyMigration.up(database)
  database.exec('DROP INDEX IF EXISTS articles_account_id_idx')
}

function hasTable(database: DatabaseSync, name: string): boolean {
  return !!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
}

const migrations: Migration[] = [
  ...initialMigrations,
  ...accountsMigrations,
  ...sourcesMigrations,
  ...conversationsMigrations,
  ...annotationsMigrations.filter(step => step.version < FIRST_SYNC_VERSION),
  ...syncMigrations,
  { version: CURRENT_SCHEMA_VERSION, up: convergeLibrary }
]

export function applyMigrations(database: DatabaseSync): number {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    ) STRICT;
  `)

  const currentVersionRow = database
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
    .get() as { version: number | bigint }
  let currentVersion = Number(currentVersionRow.version)

  for (const migration of migrations) {
    if (migration.version <= currentVersion) continue

    database.exec('BEGIN IMMEDIATE')
    try {
      migrateOverlappingVersions(database, currentVersion)
      migration.up(database)
      database
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(migration.version, Date.now())
      database.exec('COMMIT')
      currentVersion = migration.version
    } catch (error) {
      // 两条历史的补迁与当前版本必须一起回滚。
      database.exec('ROLLBACK')
      throw error
    }
  }

  if (currentVersion !== CURRENT_SCHEMA_VERSION) {
    throw new Error(`Unsupported OrigRead database schema: ${currentVersion}`)
  }

  return currentVersion
}

