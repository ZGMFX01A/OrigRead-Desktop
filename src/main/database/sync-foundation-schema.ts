/** v13 只建立同步空间和身份映射；历史业务行留给可恢复的 Genesis 回填。 */
export const SYNC_IDENTITY_SCHEMA = `
        CREATE TABLE sync_spaces (
          sync_space_id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE sync_identity_mapping (
          sync_space_id TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          local_id TEXT NOT NULL,
          sync_id TEXT NOT NULL,
          canonical_key TEXT,
          generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (sync_space_id, entity_type, local_id)
        ) STRICT;

        CREATE UNIQUE INDEX sync_identity_mapping_space_type_sync_idx
          ON sync_identity_mapping(sync_space_id, entity_type, sync_id);
        CREATE INDEX sync_identity_mapping_space_type_canonical_idx
          ON sync_identity_mapping(sync_space_id, entity_type, canonical_key);
      `

/** v14 固定本机绑定、设备与写者身份；出站草稿和连续前缀从这里开始持久化。 */
export const SYNC_WRITER_SCHEMA = `
        CREATE TABLE sync_local_space_binding (
          local_account_id INTEGER PRIMARY KEY,
          sync_space_id TEXT NOT NULL UNIQUE,
          lifecycle_state TEXT NOT NULL,
          genesis_session_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE sync_device_identity (
          singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          device_id TEXT NOT NULL,
          witness_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE sync_actor_incarnation (
          actor_incarnation_id TEXT PRIMARY KEY,
          sync_space_id TEXT NOT NULL,
          device_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('ACTIVE','RETIRED')),
          created_at INTEGER NOT NULL,
          retired_at INTEGER
        ) STRICT;
        CREATE INDEX sync_actor_incarnation_space_status_idx
          ON sync_actor_incarnation(sync_space_id, status);
        CREATE INDEX sync_actor_incarnation_device_idx
          ON sync_actor_incarnation(device_id);

        CREATE TABLE sync_lane_writer_state (
          sync_space_id TEXT NOT NULL,
          actor_incarnation_id TEXT NOT NULL,
          replication_lane_id TEXT NOT NULL,
          last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0),
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (sync_space_id, actor_incarnation_id, replication_lane_id)
        ) STRICT;
        CREATE INDEX sync_lane_writer_state_space_lane_idx
          ON sync_lane_writer_state(sync_space_id, replication_lane_id);

        CREATE TABLE sync_applied_frontier (
          sync_space_id TEXT NOT NULL,
          replication_lane_id TEXT NOT NULL,
          actor_incarnation_id TEXT NOT NULL,
          applied_prefix INTEGER NOT NULL CHECK (applied_prefix >= 0),
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (sync_space_id, replication_lane_id, actor_incarnation_id)
        ) STRICT;
        CREATE INDEX sync_applied_frontier_space_lane_idx
          ON sync_applied_frontier(sync_space_id, replication_lane_id);

        CREATE TABLE sync_outbox (
          outbox_id TEXT PRIMARY KEY,
          sync_space_id TEXT NOT NULL,
          actor_incarnation_id TEXT NOT NULL,
          replication_lane_id TEXT NOT NULL,
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          entity_type TEXT NOT NULL,
          entity_sync_id TEXT NOT NULL,
          entity_generation INTEGER NOT NULL CHECK (entity_generation >= 0),
          mutation_type TEXT NOT NULL,
          payload_schema_version INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          causal_context_json TEXT NOT NULL,
          observed_entity_version_json TEXT,
          status TEXT NOT NULL CHECK (status IN ('PENDING_BUILD','BUILT','FAILED')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE UNIQUE INDEX sync_outbox_actor_lane_sequence_idx
          ON sync_outbox(actor_incarnation_id, replication_lane_id, sequence);
        CREATE INDEX sync_outbox_space_status_created_idx
          ON sync_outbox(sync_space_id, status, created_at);
        CREATE INDEX sync_outbox_space_entity_idx
          ON sync_outbox(sync_space_id, entity_type, entity_sync_id);
      `

/** v15 将签名日志与尚未完成构建的出站草稿分开保存。 */
export const SYNC_OPERATION_SCHEMA = `
        CREATE TABLE sync_operation_log (
          operation_id TEXT PRIMARY KEY,
          sync_space_id TEXT NOT NULL,
          author_device_id TEXT NOT NULL,
          actor_incarnation_id TEXT NOT NULL,
          replication_lane_id TEXT NOT NULL,
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          logical_clock INTEGER NOT NULL CHECK (logical_clock > 0),
          causal_context_json TEXT NOT NULL,
          dependency_dots_json TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          entity_sync_id TEXT NOT NULL,
          entity_generation INTEGER NOT NULL CHECK (entity_generation >= 0),
          operation_type TEXT NOT NULL,
          payload_schema_version INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          auth_grant_id TEXT,
          auth_epoch INTEGER,
          created_wall_clock INTEGER NOT NULL,
          payload_hash TEXT NOT NULL,
          signing_digest TEXT NOT NULL,
          author_signature TEXT,
          build_status TEXT NOT NULL CHECK (build_status IN ('AWAITING_SIGNATURE','SIGNED','REJECTED')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE UNIQUE INDEX sync_operation_log_actor_lane_sequence_idx
          ON sync_operation_log(actor_incarnation_id, replication_lane_id, sequence);
        CREATE INDEX sync_operation_log_space_status_created_idx
          ON sync_operation_log(sync_space_id, build_status, created_wall_clock);
        CREATE INDEX sync_operation_log_space_entity_idx
          ON sync_operation_log(sync_space_id, entity_type, entity_sync_id);
      `

/** v16 在出站表记录创世切点，并保留固定快照、分片及操作覆盖证据。 */
export const SYNC_GENESIS_SCHEMA = `
        ALTER TABLE sync_outbox ADD COLUMN genesis_included_at INTEGER;

        CREATE TABLE sync_genesis_session (
          genesis_session_id TEXT PRIMARY KEY,
          sync_space_id TEXT NOT NULL,
          genesis_baseline_id TEXT NOT NULL,
          cross_db_cut_id TEXT NOT NULL,
          stage TEXT NOT NULL CHECK (stage IN ('CAPTURING','CUT_CAPTURED','SNAPSHOT_BUILT','TAIL_REPLAY','ACTIVE','FAILED')),
          captured_at INTEGER,
          lane_frontiers_json TEXT NOT NULL,
          error_message TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (sync_space_id, genesis_baseline_id)
        ) STRICT;
        CREATE INDEX sync_genesis_session_space_stage_idx
          ON sync_genesis_session(sync_space_id, stage, updated_at);

        CREATE TABLE sync_snapshot_bundle (
          snapshot_bundle_id TEXT PRIMARY KEY,
          sync_space_id TEXT NOT NULL,
          genesis_session_id TEXT NOT NULL,
          genesis_baseline_id TEXT NOT NULL,
          snapshot_class TEXT NOT NULL CHECK (snapshot_class IN ('WORKING','GC_BASELINE','BOOTSTRAP_RECOVERY')),
          root_hash TEXT NOT NULL,
          policy_hash TEXT NOT NULL,
          captured_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (sync_space_id, genesis_baseline_id, snapshot_class)
        ) STRICT;
        CREATE INDEX sync_snapshot_bundle_space_created_idx
          ON sync_snapshot_bundle(sync_space_id, created_at);

        CREATE TABLE sync_snapshot_shard (
          snapshot_bundle_id TEXT NOT NULL,
          sync_space_id TEXT NOT NULL,
          replication_lane_id TEXT NOT NULL,
          frontier_json TEXT NOT NULL,
          entity_state_json TEXT NOT NULL,
          field_version_state_json TEXT NOT NULL,
          causal_metadata_json TEXT NOT NULL,
          genesis_coverage_json TEXT NOT NULL,
          deletion_generation_summary_json TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (snapshot_bundle_id, replication_lane_id)
        ) STRICT;
        CREATE INDEX sync_snapshot_shard_space_lane_idx
          ON sync_snapshot_shard(sync_space_id, replication_lane_id, created_at);

        CREATE TABLE sync_genesis_operation_coverage (
          operation_id TEXT PRIMARY KEY,
          genesis_session_id TEXT NOT NULL,
          included_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX sync_genesis_operation_coverage_session_idx
          ON sync_genesis_operation_coverage(genesis_session_id);
      `

/** v17 拆分收件、应用日记和端点游标，不以业务应用代替传输回执。 */
export const SYNC_RECEPTION_SCHEMA = `
        CREATE TABLE sync_inbox_operation (
          operation_id TEXT PRIMARY KEY,
          sync_space_id TEXT NOT NULL,
          actor_incarnation_id TEXT NOT NULL,
          replication_lane_id TEXT NOT NULL,
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          state TEXT NOT NULL CHECK (state IN ('PENDING','APPLIED','REJECTED')),
          operation_json TEXT NOT NULL,
          rejection_reason TEXT,
          rejection_digest TEXT,
          received_at INTEGER NOT NULL,
          applied_at INTEGER,
          last_error TEXT
        ) STRICT;
        CREATE UNIQUE INDEX sync_inbox_operation_actor_lane_sequence_idx
          ON sync_inbox_operation(actor_incarnation_id, replication_lane_id, sequence);
        CREATE INDEX sync_inbox_operation_space_state_idx
          ON sync_inbox_operation(sync_space_id, state, received_at);

        CREATE TABLE sync_coverage (
          sync_space_id TEXT NOT NULL,
          replication_lane_id TEXT NOT NULL,
          actor_incarnation_id TEXT NOT NULL,
          received_prefix INTEGER NOT NULL DEFAULT 0 CHECK (received_prefix >= 0),
          applied_prefix INTEGER NOT NULL DEFAULT 0 CHECK (applied_prefix >= 0),
          retained_prefix INTEGER NOT NULL DEFAULT 0 CHECK (retained_prefix >= 0),
          snapshot_prefix INTEGER NOT NULL DEFAULT 0 CHECK (snapshot_prefix >= 0),
          stable_gc_prefix INTEGER NOT NULL DEFAULT 0 CHECK (stable_gc_prefix >= 0),
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (sync_space_id, replication_lane_id, actor_incarnation_id)
        ) STRICT;

        CREATE TABLE sync_apply_journal (
          operation_id TEXT PRIMARY KEY,
          sync_space_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('STARTED','COMMITTED','FAILED')),
          started_at INTEGER NOT NULL,
          completed_at INTEGER,
          error_message TEXT
        ) STRICT;

        CREATE TABLE sync_peer_identity (
          sync_space_id TEXT NOT NULL,
          device_id TEXT NOT NULL,
          public_key_spki_base64 TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('ACTIVE','REVOKED')),
          auth_epoch INTEGER NOT NULL DEFAULT 0 CHECK (auth_epoch >= 0),
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (sync_space_id, device_id)
        ) STRICT;

        CREATE TABLE sync_endpoint_config (
          endpoint_id TEXT PRIMARY KEY,
          sync_space_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('LAN','SERVER','MANUAL')),
          url TEXT NOT NULL,
          display_name TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_error TEXT
        ) STRICT;
        CREATE INDEX sync_endpoint_config_space_enabled_idx
          ON sync_endpoint_config(sync_space_id, enabled, updated_at);

        CREATE TABLE sync_peer_cursor (
          endpoint_id TEXT PRIMARY KEY REFERENCES sync_endpoint_config(endpoint_id) ON DELETE CASCADE,
          sync_space_id TEXT NOT NULL,
          cursor_json TEXT,
          updated_at INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE sync_blob_manifest (
          hash TEXT PRIMARY KEY,
          total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
          media_type TEXT,
          durability TEXT NOT NULL CHECK (durability IN ('CACHE','REHYDRATABLE','SYNC_DURABLE')),
          reference_count INTEGER NOT NULL DEFAULT 0 CHECK (reference_count >= 0),
          persisted_at INTEGER,
          last_accessed_at INTEGER
        ) STRICT;
      `
