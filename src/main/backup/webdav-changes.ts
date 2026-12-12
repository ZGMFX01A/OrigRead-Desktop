import { AsyncLocalStorage } from 'node:async_hooks'
import { MCP_TOOL_CATALOG_KEY } from '../mcp/mcp-tool-catalog-service'
import type { DatabaseSync } from 'node:sqlite'

// Only this connection's configuration writes can enqueue work. Defer until
// SQLite returns; a bulk import needs one notification, not one per row.
const sources = {
  accounts: ['sync_interval_minutes','sync_on_start','sync_only_on_wifi','sync_only_when_charging','keep_archived_millis','sync_block_list'],
  feeds: ['account_id','group_id','name','url','source_page_url','source_type','icon','is_notification','is_full_content','is_browser'],
  groups: ['account_id','name','sort_order','is_default','parent_id'],
  rsshub_source_urls: [],
  json_feed_rules: ['rule_json'],
  app_settings: ['value']
}

export class ConfigurationChanges {
  private readonly restoring = new AsyncLocalStorage<boolean>()
  private queued = false
  private readonly triggers: string[] = []

  constructor(private readonly db: DatabaseSync, private readonly notify: () => void) {
    db.function('origread_configuration_changed', () => {
      this.changed()
      return null
    })
    for (const [table, fields] of Object.entries(sources)) {
      for (const event of ['INSERT','UPDATE','DELETE']) {
        const name = 'backup_' + table + '_' + event
        const conditions: string[] = []
        if (table === 'app_settings') {
          // Runtime discovery cache is refreshed after every restore, but never exported.
          const key = event === 'DELETE' ? 'OLD.key' : 'NEW.key'
          conditions.push(`${key} != '${MCP_TOOL_CATALOG_KEY}' AND ${key} NOT LIKE '%.corrupt.%'`)
        }
        if (event === 'UPDATE' && fields.length) {
          conditions.push('(' + fields.map(field => 'OLD.' + field + ' IS NOT NEW.' + field).join(' OR ') + ')')
        }
        const when = conditions.length ? 'WHEN ' + conditions.join(' AND ') : ''
        db.exec(`CREATE TEMP TRIGGER ${name} AFTER ${event} ON main.${table}
          ${when} BEGIN SELECT origread_configuration_changed(); END`)
        this.triggers.push(name)
      }
    }
  }

  changed() {
    if (this.queued || this.restoring.getStore()) return
    this.queued = true
    queueMicrotask(() => {
      this.queued = false
      this.notify()
    })
  }

  duringRestore<T>(restore: () => Promise<T>) {
    return this.restoring.run(true, restore)
  }

  stop() {
    for (const name of this.triggers) this.db.exec('DROP TRIGGER temp.' + name)
  }
}
