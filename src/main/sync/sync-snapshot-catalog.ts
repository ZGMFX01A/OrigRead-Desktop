import type { DatabaseSync } from 'node:sqlite'
import type {
  SyncGenesisSessionRecord, SyncReplicationLane, SyncSnapshotBundleRecord, SyncSnapshotShardRecord
} from '../../shared/sync-runtime'
import { legacyGenesisObservations } from './sync-legacy-genesis'
import { EXPORTABLE_PAGED_HEAD, PAGED_HEAD_ORDER, PAGED_HEAD_ORIGIN } from './sync-paged-export-catalog'

/** 生成会话、已发布快照与断点分片共用目录。每次访问都在调用者当前的冻结视图内取连接。 */
export class SyncSnapshotCatalog {
  constructor(
    private readonly connection: () => DatabaseSync,
    private readonly transaction: <T>(work: () => T) => T
  ) {}

  private get database(): DatabaseSync { return this.connection() }

  /** 保存生成进度及其跨库切点，恢复时沿用同一基线。 */
  upsertGenesisSession(value: SyncGenesisSessionRecord): void {
    this.database.prepare(`
      INSERT INTO sync_genesis_session(
        genesis_session_id,sync_space_id,genesis_baseline_id,cross_db_cut_id,stage,
        captured_at,lane_frontiers_json,error_message,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(genesis_session_id) DO UPDATE SET
        sync_space_id=excluded.sync_space_id,
        genesis_baseline_id=excluded.genesis_baseline_id,
        cross_db_cut_id=excluded.cross_db_cut_id,
        stage=excluded.stage,
        captured_at=excluded.captured_at,
        lane_frontiers_json=excluded.lane_frontiers_json,
        error_message=excluded.error_message,
        updated_at=excluded.updated_at
    `).run(
      value.genesisSessionId,
      value.syncSpaceId,
      value.genesisBaselineId,
      value.crossDbCutId,
      value.stage,
      value.capturedAt,
      value.laneFrontiersJson,
      value.errorMessage,
      value.createdAt,
      value.updatedAt
    )
  }

  /** 按会话恢复冻结切点与生成阶段。 */
  findGenesisSession(genesisSessionId: string): SyncGenesisSessionRecord | null {
    const row = this.database.prepare(
      'SELECT * FROM sync_genesis_session WHERE genesis_session_id=? LIMIT 1'
    ).get(genesisSessionId) as Record<string, unknown> | undefined
    return row ? toGenesisSession(row) : null
  }

  /** 在指定空间内按持久顺序选取最近会话。 */
  findLatestGenesisSession(syncSpaceId: string): SyncGenesisSessionRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_genesis_session
      WHERE sync_space_id=?
      ORDER BY updated_at DESC,genesis_session_id DESC LIMIT 1
    `).get(syncSpaceId) as Record<string, unknown> | undefined
    return row ? toGenesisSession(row) : null
  }

  /** 本地捕获与已安装分页基线都必须进入后续操作的因果上下文。 */
  observedGenesisBaselinesByLane(syncSpaceId: string): Record<string, string[]> {
    const observed = new Map<string, Set<string>>()
    const latest = this.findLatestGenesisSession(syncSpaceId)
    if (latest && ['SNAPSHOT_BUILT', 'TAIL_REPLAY', 'ACTIVE'].includes(latest.stage)) {
      for (const lane of ['CORE_META', 'LIBRARY', 'ARTICLE_STATE', 'CONFIG', 'AI_HISTORY', 'AUTH']) {
        observed.set(lane, new Set([latest.genesisBaselineId]))
      }
    }
    for (const row of this.genesisObservations(syncSpaceId)) {
      const lane = String(row.replication_lane_id)
      const values = observed.get(lane) ?? new Set<string>()
      values.add(String(row.baseline))
      observed.set(lane, values)
    }
    return Object.fromEntries(
      [...observed.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([lane, values]) => [lane, [...values].sort()])
    )
  }

  /** 分片和分页共用空间范围；独立的存储证据决定每个域实际观察到的基线。 */
  private *genesisObservations(space: string) {
    yield* legacyGenesisObservations(this.database, space)
    yield* this.pagedGenesisObservations(space)
  }

  /** 旧库父关系只从本机已观察过的文章域取证，不能读取下载中或其它空间的快照。 */
  observedArticleBundles(space: string): { paged: string[]; legacy: string[] } {
    const paged = new Set<string>()
    const legacy = new Set<string>()
    for (const row of this.pagedGenesisObservations(space)) {
      if (row.replication_lane_id === 'ARTICLE_STATE') paged.add(String(row.snapshot_bundle_id))
    }
    for (const row of legacyGenesisObservations(this.database, space)) {
      if (row.replication_lane_id === 'ARTICLE_STATE') legacy.add(String(row.snapshot_bundle_id))
    }
    return { paged: [...paged], legacy: [...legacy] }
  }

  /** 目录可比分页对象活得更久。必须是原空间、原根的已发布页面，且已由本机切点或同根安装回执观察。 */
  private pagedGenesisObservations(space: string) {
    return this.database.prepare(`SELECT r.snapshot_bundle_id,r.replication_lane_id,
      json_extract(r.record_json,'$.value.genesisBaselineId') AS baseline
      FROM sync_snapshot_bundle b JOIN sync_paged_snapshot p ON p.snapshot_bundle_id=b.snapshot_bundle_id
        AND p.sync_space_id=b.sync_space_id AND p.state='VERIFIED'
      JOIN sync_paged_snapshot_record r ON r.snapshot_bundle_id=p.snapshot_bundle_id
      WHERE b.sync_space_id=? AND r.kind='GENESIS'
        AND json_extract(p.manifest_json,'$.snapshotBundleId')=b.snapshot_bundle_id
        AND json_extract(p.manifest_json,'$.syncSpaceId')=b.sync_space_id
        AND json_extract(p.manifest_json,'$.rootHash')=b.root_hash AND (
        EXISTS(SELECT 1 FROM sync_genesis_session g WHERE g.genesis_session_id=b.genesis_session_id
          AND g.sync_space_id=b.sync_space_id AND g.genesis_baseline_id=b.genesis_baseline_id
          AND b.snapshot_bundle_id NOT LIKE 'snapshot:merge:%')
        OR EXISTS(SELECT 1 FROM sync_recovery_capsule c WHERE c.sync_space_id=b.sync_space_id
          AND c.target_snapshot_bundle_id=b.snapshot_bundle_id AND c.reason IN ('SNAPSHOT_BASELINE_READY','SNAPSHOT_INSTALL_READY')
          AND json_extract(c.recovery_state_json,'$.rootHash')=b.root_hash
          AND r.replication_lane_id IN (SELECT value FROM json_each(c.recovery_state_json,'$.installedLanes'))))
      ORDER BY r.replication_lane_id,r.record_key`).iterate(space)
  }

  /** 登记快照清单与根摘要，分片由同一调用方事务写入。 */
  upsertSnapshotBundle(value: SyncSnapshotBundleRecord): void {
    this.database.prepare(`
      INSERT INTO sync_snapshot_bundle(
        snapshot_bundle_id,sync_space_id,genesis_session_id,genesis_baseline_id,
        snapshot_class,auth_stability_checkpoint_id,root_hash,policy_hash,captured_at,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(snapshot_bundle_id) DO UPDATE SET
        sync_space_id=excluded.sync_space_id,
        genesis_session_id=excluded.genesis_session_id,
        genesis_baseline_id=excluded.genesis_baseline_id,
        snapshot_class=excluded.snapshot_class,
        auth_stability_checkpoint_id=excluded.auth_stability_checkpoint_id,
        root_hash=excluded.root_hash,
        policy_hash=excluded.policy_hash,
        captured_at=excluded.captured_at,
        created_at=excluded.created_at
    `).run(
      value.snapshotBundleId,
      value.syncSpaceId,
      value.genesisSessionId,
      value.genesisBaselineId,
      value.snapshotClass,
      value.authStabilityCheckpointId ?? null,
      value.rootHash,
      value.policyHash,
      value.capturedAt,
      value.createdAt
    )
  }

  /** 按包身份读取快照元数据，不加载分片内容。 */
  findSnapshotBundle(snapshotBundleId: string): SyncSnapshotBundleRecord | null {
    const row = this.database.prepare(
      'SELECT * FROM sync_snapshot_bundle WHERE snapshot_bundle_id=? LIMIT 1'
    ).get(snapshotBundleId) as Record<string, unknown> | undefined
    return row ? toSnapshotBundle(row) : null
  }

  /** 旧快照只有关联到生成会话才可以对外发布。 */
  findLatestExportableSnapshotBundle(
    syncSpaceId: string,
    snapshotClass?: SyncSnapshotBundleRecord['snapshotClass']
  ): SyncSnapshotBundleRecord | null {
    const classClause = snapshotClass ? 'AND b.snapshot_class=?' : ''
    const sql =
      'SELECT b.* FROM sync_snapshot_bundle b ' +
      'INNER JOIN sync_genesis_session g ON g.genesis_session_id=b.genesis_session_id ' +
      'WHERE b.sync_space_id=? ' + classClause +
      ' ORDER BY b.created_at DESC,b.snapshot_bundle_id DESC LIMIT 1'
    const row = (snapshotClass
      ? this.database.prepare(sql).get(syncSpaceId, snapshotClass)
      : this.database.prepare(sql).get(syncSpaceId)) as Record<string, unknown> | undefined
    return row ? toSnapshotBundle(row) : null
  }

  /** LAN 只从本机已发布的同根分页目录选头。先匹配协商域再排序，避免旧分片或同刻的核心变体遮挡完整包。 */
  latestPagedExport(input: { space: string; snapshotClass: string | null; required: readonly string[];
    enabled: readonly string[] }): string | null {
    const row = this.database.prepare(`SELECT p.manifest_json FROM sync_snapshot_bundle b
      JOIN sync_paged_snapshot p ON p.snapshot_bundle_id=b.snapshot_bundle_id AND p.sync_space_id=b.sync_space_id
        AND p.state='VERIFIED' AND json_extract(p.manifest_json,'$.rootHash')=b.root_hash
      ${PAGED_HEAD_ORIGIN}
      WHERE b.sync_space_id=? AND (? IS NULL OR b.snapshot_class=?)
        AND json_extract(p.manifest_json,'$.snapshotBundleId')=b.snapshot_bundle_id
        AND json_extract(p.manifest_json,'$.syncSpaceId')=b.sync_space_id
        AND ${EXPORTABLE_PAGED_HEAD}
        AND NOT EXISTS(SELECT value FROM json_each(?)
          EXCEPT SELECT json_extract(value,'$.replicationLaneId') FROM json_each(p.manifest_json,'$.lanes'))
        AND (b.snapshot_class<>'BOOTSTRAP_RECOVERY' OR NOT EXISTS(
          SELECT json_extract(value,'$.replicationLaneId') FROM json_each(p.manifest_json,'$.lanes')
          EXCEPT SELECT value FROM json_each(?)))
      ORDER BY ${PAGED_HEAD_ORDER},
        (json_array_length(p.manifest_json,'$.lanes')=?) DESC,
        json_array_length(p.manifest_json,'$.lanes') DESC,b.rowid DESC LIMIT 1`)
      .get(input.space, input.snapshotClass, input.snapshotClass, JSON.stringify(input.required), JSON.stringify(input.enabled),
        input.enabled.length)
    return row ? String(row.manifest_json) : null
  }

  /** 按 ID 请求也不得绕过最新头的安装证明；派生范围引用的是收窄前已安装的原始合并根。 */
  installedMerge(space: string, bundleId: string): boolean {
    const row = this.database.prepare(`SELECT 1 FROM sync_snapshot_bundle b JOIN sync_paged_snapshot p
      ON p.snapshot_bundle_id=b.snapshot_bundle_id AND p.sync_space_id=b.sync_space_id AND p.state='VERIFIED'
        AND json_extract(p.manifest_json,'$.rootHash')=b.root_hash
      ${PAGED_HEAD_ORIGIN}
      WHERE b.sync_space_id=? AND b.snapshot_bundle_id=? AND ${EXPORTABLE_PAGED_HEAD}
        AND json_extract(p.manifest_json,'$.snapshotBundleId')=b.snapshot_bundle_id
        AND json_extract(p.manifest_json,'$.syncSpaceId')=b.sync_space_id`).get(space, bundleId)
    return Boolean(row)
  }

  /** 按包与同步域保存旧版分片及其因果和附件索引。 */
  upsertSnapshotShard(value: SyncSnapshotShardRecord): void {
    this.database.prepare(`
      INSERT INTO sync_snapshot_shard(
        snapshot_bundle_id,sync_space_id,replication_lane_id,frontier_json,entity_state_json,
        field_version_state_json,causal_metadata_json,genesis_coverage_json,
        deletion_generation_summary_json,blob_manifest_index_json,blob_reference_index_json,content_hash,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(snapshot_bundle_id,replication_lane_id) DO UPDATE SET
        sync_space_id=excluded.sync_space_id,
        frontier_json=excluded.frontier_json,
        entity_state_json=excluded.entity_state_json,
        field_version_state_json=excluded.field_version_state_json,
        causal_metadata_json=excluded.causal_metadata_json,
        genesis_coverage_json=excluded.genesis_coverage_json,
        deletion_generation_summary_json=excluded.deletion_generation_summary_json,
        blob_manifest_index_json=excluded.blob_manifest_index_json,
        blob_reference_index_json=excluded.blob_reference_index_json,
        content_hash=excluded.content_hash,
        created_at=excluded.created_at
    `).run(
      value.snapshotBundleId,
      value.syncSpaceId,
      value.replicationLaneId,
      value.frontierJson,
      value.entityStateJson,
      value.fieldVersionStateJson,
      value.causalMetadataJson,
      value.genesisCoverageJson,
      value.deletionGenerationSummaryJson,
      value.blobManifestIndexJson,
      value.blobReferenceIndexJson,
      value.contentHash,
      value.createdAt
    )
  }

  /** 收窄的旧分片直接在 SQLite 内复制，晋升事务不把文章正文搬回主进程。 */
  copySnapshotShards(source: string, target: string, lanes: string[]): void {
    const result = this.database.prepare(`INSERT OR REPLACE INTO sync_snapshot_shard(
        snapshot_bundle_id,sync_space_id,replication_lane_id,frontier_json,entity_state_json,
        field_version_state_json,causal_metadata_json,genesis_coverage_json,deletion_generation_summary_json,
        blob_manifest_index_json,blob_reference_index_json,content_hash,created_at)
      SELECT ?,sync_space_id,replication_lane_id,frontier_json,entity_state_json,
        field_version_state_json,causal_metadata_json,genesis_coverage_json,deletion_generation_summary_json,
        blob_manifest_index_json,blob_reference_index_json,content_hash,created_at
      FROM sync_snapshot_shard WHERE snapshot_bundle_id=? AND replication_lane_id IN (SELECT value FROM json_each(?))`)
      .run(target, source, JSON.stringify(lanes))
    if (Number(result.changes) !== lanes.length) throw new Error('SNAPSHOT_CORRUPTED: promotion source shard disappeared')
  }

  /** 流式协商只载入分片描述，不提前读取完整业务行。 */
  listSnapshotShardDescriptors(snapshotBundleId: string): Array<{
    replicationLaneId: SyncReplicationLane
    frontierJson: string
    contentHash: string
  }> {
    const rows = this.database.prepare(`
      SELECT replication_lane_id,frontier_json,content_hash
      FROM sync_snapshot_shard
      WHERE snapshot_bundle_id=?
      ORDER BY replication_lane_id ASC
    `).all(snapshotBundleId) as unknown as Array<Record<string, unknown>>
    return rows.map((row) => ({
      replicationLaneId: String(row.replication_lane_id) as SyncReplicationLane,
      frontierJson: String(row.frontier_json),
      contentHash: String(row.content_hash)
    }))
  }

  /** 按需加载单域分片，避免同时展开完整旧包。 */
  findSnapshotShard(snapshotBundleId: string, lane: SyncReplicationLane | string): SyncSnapshotShardRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_snapshot_shard
      WHERE snapshot_bundle_id=? AND replication_lane_id=?
      LIMIT 1
    `).get(snapshotBundleId, lane) as Record<string, unknown> | undefined
    return row ? toSnapshotShard(row) : null
  }

  /** 持久化接收端清单与阶段，断线后继续同一包。 */
  upsertSnapshotStreamStage(value: {
    syncSpaceId: string
    snapshotBundleId: string
    sourceSnapshotBundleId: string
    transportPeerDeviceId: string
    manifestJson: string
    state: string
    createdAt: number
    updatedAt: number
  }): void {
    this.database.prepare(`
      INSERT INTO sync_snapshot_stream_stage(
        sync_space_id,snapshot_bundle_id,source_snapshot_bundle_id,transport_peer_device_id,
        manifest_json,state,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,snapshot_bundle_id) DO UPDATE SET
        source_snapshot_bundle_id=excluded.source_snapshot_bundle_id,
        transport_peer_device_id=excluded.transport_peer_device_id,
        manifest_json=excluded.manifest_json,
        state=excluded.state,
        updated_at=excluded.updated_at
    `).run(
      value.syncSpaceId,
      value.snapshotBundleId,
      value.sourceSnapshotBundleId,
      value.transportPeerDeviceId,
      value.manifestJson,
      value.state,
      value.createdAt,
      value.updatedAt
    )
  }

  /** 按空间和包恢复未完成的传输。 */
  findSnapshotStreamStage(syncSpaceId: string, snapshotBundleId: string): {
    syncSpaceId: string
    snapshotBundleId: string
    sourceSnapshotBundleId: string
    transportPeerDeviceId: string
    manifestJson: string
    state: string
    createdAt: number
    updatedAt: number
  } | null {
    const row = this.database.prepare(`
      SELECT * FROM sync_snapshot_stream_stage
      WHERE sync_space_id=? AND snapshot_bundle_id=?
      LIMIT 1
    `).get(syncSpaceId, snapshotBundleId) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      syncSpaceId: String(row.sync_space_id),
      snapshotBundleId: String(row.snapshot_bundle_id),
      sourceSnapshotBundleId: String(row.source_snapshot_bundle_id),
      transportPeerDeviceId: String(row.transport_peer_device_id),
      manifestJson: String(row.manifest_json),
      state: String(row.state),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    }
  }

  /** 记录已收到的单域分片，重连时可复用。 */
  upsertSnapshotStreamShard(value: {
    syncSpaceId: string
    snapshotBundleId: string
    replicationLaneId: string
    contentHash: string
    shardJson: string
    updatedAt: number
  }): void {
    this.database.prepare(`
      INSERT INTO sync_snapshot_stream_shard(
        sync_space_id,snapshot_bundle_id,replication_lane_id,content_hash,shard_json,updated_at
      ) VALUES(?,?,?,?,?,?)
      ON CONFLICT(sync_space_id,snapshot_bundle_id,replication_lane_id) DO UPDATE SET
        content_hash=excluded.content_hash,
        shard_json=excluded.shard_json,
        updated_at=excluded.updated_at
    `).run(
      value.syncSpaceId,
      value.snapshotBundleId,
      value.replicationLaneId,
      value.contentHash,
      value.shardJson,
      value.updatedAt
    )
  }

  /** 按空间、包和域读取暂存的分片。 */
  findSnapshotStreamShard(syncSpaceId: string, snapshotBundleId: string, lane: string): {
    contentHash: string
    shardJson: string
    updatedAt: number
  } | null {
    const row = this.database.prepare(`
      SELECT content_hash,shard_json,updated_at
      FROM sync_snapshot_stream_shard
      WHERE sync_space_id=? AND snapshot_bundle_id=? AND replication_lane_id=?
      LIMIT 1
    `).get(syncSpaceId, snapshotBundleId, lane) as Record<string, unknown> | undefined
    return row
      ? {
          contentHash: String(row.content_hash),
          shardJson: String(row.shard_json),
          updatedAt: Number(row.updated_at)
        }
      : null
  }

  /** 分片和清单同进退；安装在外层持有事务时只建立保存点。 */
  deleteSnapshotStreamStage(syncSpaceId: string, snapshotBundleId: string): void {
    this.transaction(() => {
      this.database.prepare(
        'DELETE FROM sync_snapshot_stream_shard WHERE sync_space_id=? AND snapshot_bundle_id=?'
      ).run(syncSpaceId, snapshotBundleId)
      this.database.prepare(
        'DELETE FROM sync_snapshot_stream_stage WHERE sync_space_id=? AND snapshot_bundle_id=?'
      ).run(syncSpaceId, snapshotBundleId)
    })
  }
}

/** 读取冻结会话的切点和阶段。 */
function toGenesisSession(row: Record<string, unknown>): SyncGenesisSessionRecord {
  return {
    genesisSessionId: String(row.genesis_session_id),
    syncSpaceId: String(row.sync_space_id),
    genesisBaselineId: String(row.genesis_baseline_id),
    crossDbCutId: String(row.cross_db_cut_id),
    stage: String(row.stage) as SyncGenesisSessionRecord['stage'],
    capturedAt: row.captured_at == null ? null : Number(row.captured_at),
    laneFrontiersJson: String(row.lane_frontiers_json),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

/** 还原包级摘要及覆盖元数据。 */
function toSnapshotBundle(row: Record<string, unknown>): SyncSnapshotBundleRecord {
  return {
    snapshotBundleId: String(row.snapshot_bundle_id),
    syncSpaceId: String(row.sync_space_id),
    genesisSessionId: String(row.genesis_session_id),
    genesisBaselineId: String(row.genesis_baseline_id),
    snapshotClass: String(row.snapshot_class) as SyncSnapshotBundleRecord['snapshotClass'],
    authStabilityCheckpointId: row.auth_stability_checkpoint_id == null ? null : String(row.auth_stability_checkpoint_id),
    rootHash: String(row.root_hash),
    policyHash: String(row.policy_hash),
    capturedAt: Number(row.captured_at),
    createdAt: Number(row.created_at)
  }
}

/** 还原旧格式分片及其正文与附件索引。 */
function toSnapshotShard(row: Record<string, unknown>): SyncSnapshotShardRecord {
  return {
    snapshotBundleId: String(row.snapshot_bundle_id),
    syncSpaceId: String(row.sync_space_id),
    replicationLaneId: String(row.replication_lane_id) as SyncReplicationLane,
    frontierJson: String(row.frontier_json),
    entityStateJson: String(row.entity_state_json),
    fieldVersionStateJson: String(row.field_version_state_json),
    causalMetadataJson: String(row.causal_metadata_json),
    genesisCoverageJson: String(row.genesis_coverage_json),
    deletionGenerationSummaryJson: String(row.deletion_generation_summary_json),
    blobManifestIndexJson: String(row.blob_manifest_index_json),
    blobReferenceIndexJson: String(row.blob_reference_index_json),
    contentHash: String(row.content_hash),
    createdAt: Number(row.created_at)
  }
}
