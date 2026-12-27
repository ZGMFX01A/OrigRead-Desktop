import type { DatabaseSync } from 'node:sqlite'
import { serverTransaction } from './server-transaction'

/** v1 标记旧无版本库的首次迁移，增加重放记录并补齐 AUTH 顺序号。 */
export const SERVER_SCHEMA = 1

/** 使用同一 SQLite 文件持久化元数据与请求见证，提交成功后才允许对外应答。 */
export function migrateServer(database: DatabaseSync): void {
  database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
  serverTransaction(database, 'write', () => {
    const version = Number(database.prepare('PRAGMA user_version').get()!.user_version)
    if (version > SERVER_SCHEMA) throw new Error('Sync Server database requires a newer release')
    if (version === 0) initialize(database)
    // 旧 schema 1 也需要更新索引。按空间顺序读取前缀时不再回表加载正文。
    database.exec(`
      CREATE INDEX IF NOT EXISTS sync_server_operations_prefix_idx
        ON sync_server_operations(sync_space_id,replication_lane_id,actor_incarnation_id,sequence,state);
      DROP INDEX IF EXISTS sync_server_operations_space_lane_actor_idx;
    `)
  })
}

/** 元数据、设备与签名账本保持原始列顺序，以便无版本库原地升级。 */
function initializeIdentity(database: DatabaseSync): void {
  database.exec(`
      CREATE TABLE IF NOT EXISTS sync_server_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS sync_server_members (
        sync_space_id TEXT NOT NULL, device_id TEXT NOT NULL, public_key_spki_base64 TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('ACTIVE','REVOKED')), auth_epoch INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL, PRIMARY KEY(sync_space_id,device_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sync_server_auth_objects (
        auth_object_id TEXT PRIMARY KEY, sync_space_id TEXT NOT NULL, auth_epoch INTEGER NOT NULL,
        auth_sequence INTEGER NOT NULL DEFAULT 0,
        object_type TEXT NOT NULL, author_device_id TEXT NOT NULL, owner_device_id TEXT NOT NULL,
        target_device_id TEXT, previous_epoch_final_accepted_prefix_json TEXT NOT NULL,
        revoke_cutoff_json TEXT, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
        signing_digest TEXT NOT NULL, author_signature TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS sync_server_auth_objects_space_epoch_idx
        ON sync_server_auth_objects(sync_space_id,auth_epoch,created_at);
  `)
}

/** 日志、快照、收件证明与附件沿用同一份 v1 结构。 */
function initializeReplication(database: DatabaseSync): void {
  database.exec(`
      CREATE TABLE IF NOT EXISTS sync_server_operations (
        log_offset INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL UNIQUE, sync_space_id TEXT NOT NULL,
        actor_incarnation_id TEXT NOT NULL, replication_lane_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('ACCEPTED','REJECTED')), rejection_digest TEXT,
        operation_json TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(actor_incarnation_id,replication_lane_id,sequence)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sync_server_snapshots (
        snapshot_bundle_id TEXT PRIMARY KEY, sync_space_id TEXT NOT NULL, snapshot_class TEXT NOT NULL,
        captured_at INTEGER NOT NULL, root_hash TEXT NOT NULL, snapshot_json TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS sync_server_snapshots_space_class_idx
        ON sync_server_snapshots(sync_space_id,snapshot_class,captured_at DESC);
      CREATE TABLE IF NOT EXISTS sync_server_snapshot_state (
        snapshot_bundle_id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('CANDIDATE','ACCEPTED')),
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sync_server_peer_coverage (
        sync_space_id TEXT NOT NULL, device_id TEXT NOT NULL, coverage_kind TEXT NOT NULL,
        coverage_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(sync_space_id,device_id,coverage_kind)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sync_server_blob_manifest (
        hash TEXT PRIMARY KEY, expected_bytes INTEGER NOT NULL, received_bytes INTEGER NOT NULL,
        complete INTEGER NOT NULL CHECK(complete IN (0,1)), updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sync_request_nonce (
        space TEXT NOT NULL, device TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY(space,device,nonce)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS sync_request_expiry ON sync_request_nonce(expires_at);
      CREATE INDEX IF NOT EXISTS sync_server_scope_offset ON sync_server_operations(sync_space_id,log_offset);
  `)
}

/** 旧 AUTH 表要先增加顺序号，再创建包含它的索引，最后才写版本。 */
function initialize(database: DatabaseSync): void {
  initializeIdentity(database)
  initializeReplication(database)
  if (!database.prepare("SELECT 1 FROM pragma_table_info('sync_server_auth_objects') WHERE name='auth_sequence'").get()) {
    database.exec('ALTER TABLE sync_server_auth_objects ADD COLUMN auth_sequence INTEGER NOT NULL DEFAULT 0')
  }
  database.exec(`
      CREATE INDEX IF NOT EXISTS sync_server_auth_objects_space_seq_idx
        ON sync_server_auth_objects(sync_space_id,auth_sequence);
      PRAGMA user_version=${SERVER_SCHEMA};
  `)
}
