import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { statfsSync } from 'node:fs'
import { PAGED_SNAPSHOT_FORMAT, SNAPSHOT_PAGE_BYTES, type SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import { dominatedSnapshots, snapshotDependencies, type Collection } from './sync-snapshot-retirement'
import type { SyncSnapshotValidationCache } from './sync-snapshot-validation-cache'
import { SyncSnapshotResourceBudget } from './sync-snapshot-resource-budget'
import { clearSnapshotContent, clearSnapshotTail, collectSnapshotSources, scheduleSourceSweep } from './sync-snapshot-content-cleanup'

/** 分页对象的租约与预约独立于传输；删除只针对已证明被后继覆盖的无引用对象。 */
export class SyncSnapshotLifecycle {
  readonly budget: SyncSnapshotResourceBudget
  private readonly active = new Map<string, Set<string>>()
  constructor(private readonly database: DatabaseSync, private readonly validation: Pick<SyncSnapshotValidationCache, 'forget'>) {
    this.budget = new SyncSnapshotResourceBudget(database)
    database.exec(`CREATE TABLE IF NOT EXISTS sync_snapshot_lease(bundle_id TEXT NOT NULL,owner TEXT NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(bundle_id,owner));
      CREATE TABLE IF NOT EXISTS sync_snapshot_reservation(bundle_id TEXT PRIMARY KEY,peer TEXT NOT NULL,bytes INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_snapshot_job_input(job_id TEXT NOT NULL,bundle_id TEXT NOT NULL,PRIMARY KEY(job_id,bundle_id))`)
  }

  /** 与已有暂存约束一致：每 Peer 512 MiB、全局 1 GiB，失败明确返回容量错误。 */
  reserve(manifest: SyncPagedSnapshotManifest, peer: string, now: number): void {
    this.budget.atomic(() => this.reserveLocked(manifest, peer, now))
  }

  /** 预约文件工作集与占用 Peer 名额一次提交，限额失败不能留下孤立预算。 */
  private reserveLocked(manifest: SyncPagedSnapshotManifest, peer: string, now: number): void {
    const bytes = manifest.lanes.reduce((total, lane) => total + lane.pageHashes.length * SNAPSHOT_PAGE_BYTES, 0)
    this.budget.reserve(manifest.snapshotBundleId, bytes)
    if (this.database.prepare('SELECT 1 FROM sync_snapshot_reservation WHERE bundle_id=?').get(manifest.snapshotBundleId)) return
    const used = this.database.prepare('SELECT COALESCE(SUM(bytes),0) AS total,COALESCE(SUM(CASE WHEN peer=? THEN bytes ELSE 0 END),0) AS own,COUNT(CASE WHEN peer=? THEN 1 END) AS count FROM sync_snapshot_reservation').get(peer, peer)!
    if (!Number.isSafeInteger(bytes) || bytes + Number(used.total) > TOTAL_BYTES || bytes + Number(used.own) > PEER_BYTES || Number(used.count) >= PEER_MANIFESTS) {
      throw new Error('SNAPSHOT_STAGING_LIMIT: paged Snapshot exceeds reserved temporary capacity')
    }
    const path = String(this.database.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file ?? '')
    if (path) {
      const disk = statfsSync(path)
      if (disk.bavail * disk.bsize < bytes * STORAGE_COPIES + SNAPSHOT_PAGE_BYTES) throw new Error('SNAPSHOT_STAGING_LIMIT: insufficient free disk space')
    }
    this.database.prepare('INSERT INTO sync_snapshot_reservation VALUES(?,?,?,?)').run(manifest.snapshotBundleId, peer, bytes, now)
  }

  /** 每个真实请求刷新 lease；网络断开后的对象有界保留供下一连接续传。 */
  pin(bundle: string, owner: string = randomUUID(), now = Date.now()): string {
    this.database.prepare(`INSERT INTO sync_snapshot_lease VALUES(?,?,?) ON CONFLICT(bundle_id,owner) DO UPDATE SET expires_at=excluded.expires_at`).run(bundle, owner, now + RETENTION_MS)
    this.database.prepare('UPDATE sync_snapshot_reservation SET updated_at=? WHERE bundle_id=?').run(now, bundle)
    return owner
  }
  /** 会话消费租约直到 finally 释放；超过续传期限的活动会话仍受保护。 */
  hold(bundle: string): string {
    const owner = this.pin(bundle)
    const owners = this.active.get(bundle) ?? new Set<string>()
    owners.add(owner); this.active.set(bundle, owners)
    return owner
  }
  /** 释放当前消费者，不影响其他并发 Peer 的租约。 */
  release(bundle: string, owner: string): void {
    this.database.prepare('DELETE FROM sync_snapshot_lease WHERE bundle_id=? AND owner=?').run(bundle, owner)
    const owners = this.active.get(bundle)
    owners?.delete(owner)
    if (owners?.size === 0) this.active.delete(bundle)
  }
  /** 发布只是中间阶段，尾部和真实正文验收完成前保留容量预约。 */
  published(bundle: string): void { this.database.prepare('UPDATE sync_snapshot_reservation SET updated_at=? WHERE bundle_id=?').run(Date.now(), bundle) }
  /** 作业完成后只解除自己的输入；每个对端的交付行独立保留，不能提前解除共用预算。 */
  completed(bundle: string): void {
    this.budget.atomic(() => {
      this.database.prepare('DELETE FROM sync_snapshot_job_input WHERE job_id=?').run(bundle)
      this.releaseCapacity(bundle)
    })
  }

  /** 下载正文消费完毕不等于并发安装也完成。未结束的投递、原始安装或合并继续持有预算。 */
  consumed(bundle: string): void {
    this.budget.atomic(() => {
      if (!this.database.prepare('SELECT 1 FROM sync_snapshot_reservation WHERE bundle_id=?').get(bundle)) return
      const pending = this.database.prepare(`SELECT 1 FROM sync_snapshot_stream_stage WHERE snapshot_bundle_id=? AND state<>'READY'
        UNION ALL SELECT 1 FROM sync_recovery_capsule WHERE target_snapshot_bundle_id=?
          AND reason IN ('SNAPSHOT_INSTALL_STARTED','SNAPSHOT_BASELINE_READY') LIMIT 1`).get(bundle, bundle)
      if (!pending) this.releaseCapacity(bundle)
    })
  }

  /** 依赖边与工作预算同库提交，重新领用相同根不重复记账。 */
  private releaseCapacity(bundle: string): void {
    if (this.database.prepare('SELECT 1 FROM sync_snapshot_job_input WHERE bundle_id=? LIMIT 1').get(bundle)) return
    this.budget.complete(bundle)
    this.database.prepare('DELETE FROM sync_snapshot_reservation WHERE bundle_id=?').run(bundle)
  }

  /** 仅供已核验的私有 capture 重试/丢弃，保留公开清单与保护状态的原有判断。 */
  clearCapture(bundle: string): void { clearSnapshotContent(this.database, bundle) }

  /** 原始依赖是集合，不能用新增一行来“修复”缺失或被替换的合并输入。 */
  inputs(job: string): string[] {
    return this.database.prepare('SELECT bundle_id FROM sync_snapshot_job_input WHERE job_id=?').all(job)
      .map(row => String(row.bundle_id))
  }

  /** 一条 SQL 同时固定两个根，单源 scope 复制也沿用原有的依赖表。 */
  protectInputs(job: string, inputs: ReadonlySet<string>): void {
    const saved = this.inputs(job)
    if (saved.length) {
      if (saved.length !== inputs.size || saved.some(id => !inputs.has(id))) throw new Error('SNAPSHOT_JOB_CONFLICT: fixed inputs changed')
      return
    }
    this.database.prepare('INSERT INTO sync_snapshot_job_input SELECT ?,value FROM json_each(?)').run(job, JSON.stringify([...inputs]))
  }

  /** 仅扫描本轮空间；控制库仍持有原作业时调用者不进入回收。 */
  collect(input: { space: string; now: number; protected: ReadonlySet<string> }): number {
    this.database.prepare('DELETE FROM sync_snapshot_lease WHERE expires_at<=?').run(input.now)
    this.settlePublishedCopies(input.space)
    const cutoff = input.now - RETENTION_MS
    const retained = snapshotDependencies(this.database, input.space, cutoff)
    for (const id of [...this.active.keys(), ...input.protected]) retained.add(id)
    const plan = { space: input.space, cutoff, protected: retained }
    const pending = this.expireTransfers(plan)
    for (const row of this.database.prepare('SELECT bundle FROM sync_snapshot_resource_budget').all()) retained.add(String(row.bundle))
    for (const candidate of dominatedSnapshots(this.database, plan)) {
      this.retire(candidate.bundle, candidate.revision)
      pending.add(candidate.bundle)
    }
    for (const bundle of pending) this.remove(bundle)
    collectSnapshotSources(this.database, this.budget)
    return pending.size
  }

  /** 兼容旧版已发布的单源复制。只有原复制游标、唯一输入和完整发布回执同时存在才解除复制依赖。 */
  private settlePublishedCopies(space: string): void {
    const rows = this.database.prepare(`SELECT j.job_id FROM sync_snapshot_job_input j
      JOIN sync_paged_snapshot p ON p.snapshot_bundle_id=j.job_id
      JOIN sync_snapshot_revision r ON r.bundle_id=j.job_id
      JOIN sync_snapshot_index_receipt i ON i.bundle=r.bundle_id AND i.revision=r.revision
      WHERE p.sync_space_id=? AND p.state='VERIFIED' AND i.root=json_extract(p.manifest_json,'$.rootHash')
        AND NOT EXISTS(SELECT 1 FROM sync_snapshot_job_input other WHERE other.job_id=j.job_id AND other.bundle_id<>j.bundle_id)
        AND EXISTS(SELECT 1 FROM sync_snapshot_batch_progress b WHERE b.job_id=j.job_id
          AND instr(b.phase,'scope.pages:'||j.bundle_id||':')=1)
        AND NOT EXISTS(SELECT 1 FROM sync_recovery_capsule c WHERE c.target_snapshot_bundle_id=j.job_id
          AND c.reason IN ('SNAPSHOT_INSTALL_STARTED','SNAPSHOT_BASELINE_READY'))
        AND NOT EXISTS(SELECT 1 FROM sync_snapshot_job_input d WHERE d.bundle_id=j.job_id)
        AND NOT EXISTS(SELECT 1 FROM sync_snapshot_reservation s WHERE s.bundle_id=j.job_id)`).all(space)
    for (const row of rows) this.completed(String(row.job_id))
  }

  /** 过期失联的暂存可以重传；已有签名页仍须经过支配判断。捕获、合并、安装断点不能按 TTL 删除。 */
  private expireTransfers(input: Collection): Set<string> {
    const pending = new Set<string>()
    const rows = this.database.prepare(`SELECT p.snapshot_bundle_id AS bundle,p.state,r.revision,
        s.bundle_id AS transfer,b.bundle AS reserved
      FROM sync_paged_snapshot p
      LEFT JOIN sync_snapshot_revision r ON r.bundle_id=p.snapshot_bundle_id
      LEFT JOIN sync_snapshot_reservation s ON s.bundle_id=p.snapshot_bundle_id
      LEFT JOIN sync_snapshot_resource_budget b ON b.bundle=p.snapshot_bundle_id
      WHERE p.sync_space_id=? AND (p.state='RETIRING' OR
        (p.state IN ('RECEIVING','INDEXING','VERIFIED') AND max(p.updated_at,coalesce(s.updated_at,0))<=?))`)
      .all(input.space, input.cutoff)
    for (const row of rows) {
      const bundle = String(row.bundle)
      if (input.protected.has(bundle)) continue
      if (row.state === 'RETIRING') {
        pending.add(bundle)
        continue
      }
      if (row.transfer) this.budget.atomic(() => this.releaseCapacity(bundle))
      else if (row.reserved) continue
      if (row.state === 'VERIFIED') continue
      this.retire(bundle, Number(row.revision))
      pending.add(bundle)
    }
    return pending
  }

  /** 先撤下可读状态和历史 READY，再分批删除大对象；中断时 RETIRING 仅允许继续清理。 */
  private retire(bundle: string, revision: number): void {
    this.budget.atomic(() => {
      const result = this.database.prepare(`UPDATE sync_paged_snapshot SET state='RETIRING' WHERE snapshot_bundle_id=?
        AND EXISTS(SELECT 1 FROM sync_snapshot_revision WHERE bundle_id=? AND revision=?)`).run(bundle, bundle, revision)
      if (!result.changes) throw new Error('REVALIDATION_REQUIRED: Snapshot changed before retirement')
      this.database.prepare(`DELETE FROM sync_recovery_capsule WHERE target_snapshot_bundle_id=? AND reason='SNAPSHOT_INSTALL_READY'
        AND capsule_id='paged-install:'||sync_space_id||':'||target_snapshot_bundle_id`).run(bundle)
      this.database.prepare(`DELETE FROM sync_snapshot_stream_stage WHERE snapshot_bundle_id=?
        AND json_extract(manifest_json,'$.formatVersion')=?`).run(bundle, PAGED_SNAPSHOT_FORMAT)
    })
  }

  /** 目录仍可作为派生清单的原始身份；只删除已退役分页对象自己的内容、断点和校验回执。 */
  private remove(bundle: string): void {
    this.validation.forget(bundle)
    clearSnapshotContent(this.database, bundle)
    clearSnapshotTail(this.database, bundle)
    this.budget.atomic(() => {
      this.database.prepare("DELETE FROM sync_paged_snapshot WHERE snapshot_bundle_id=? AND state='RETIRING'").run(bundle)
      this.database.prepare('DELETE FROM sync_snapshot_revision WHERE bundle_id=?').run(bundle)
      this.database.prepare('DELETE FROM sync_snapshot_index_receipt WHERE bundle=?').run(bundle)
      this.database.prepare('DELETE FROM sync_snapshot_batch_progress WHERE job_id=?').run(bundle)
      this.database.prepare('DELETE FROM sync_snapshot_resource_usage WHERE bundle=?').run(bundle)
      this.database.prepare('DELETE FROM sync_snapshot_resource_usage_version WHERE bundle=?').run(bundle)
      scheduleSourceSweep(this.database)
    })
  }
}
/** 复用现有 LAN 暂存保留时长与资源预算，已发布 heads 不受该容量预约限制。 */
const RETENTION_MS = 24 * 60 * 60 * 1000
/** 单来源未完成接收的最大资源预约。 */
const PEER_BYTES = 512 * 1024 * 1024
/** 所有未完成分页接收共享的最大预约。 */
const TOTAL_BYTES = 1024 * 1024 * 1024
/** 单 Peer 的空清单也占预约名额，防止只传 manifest 堆积元数据。 */
const PEER_MANIFESTS = 16
/** 暂存字节及记录索引均需要空间，另保留一个最大页面的写入余量。 */
const STORAGE_COPIES = 2
