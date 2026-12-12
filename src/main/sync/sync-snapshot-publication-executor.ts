import { Worker } from 'node:worker_threads'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'
import { SyncBackgroundSnapshotTransfer } from './sync-paged-snapshot-transfer'
import { snapshotCancellationBuffer, snapshotCheckpoint, withSnapshotCancellation } from './sync-snapshot-execution'
import { snapshotTraceIdentity, snapshotTracePhase } from './sync-snapshot-trace'
import { canonicalJson } from './sync-operation-canonicalizer'
import { withRelease } from './sync-session-release'

export interface SnapshotPublicationReceipt { bundle: string; root: string; revision: number }
interface Target { database: DatabaseSync; store: SyncPagedSnapshotStore; workerUrl?: URL }
interface Input extends Target { manifest: SyncPagedSnapshotManifest; now: number }
interface Publication {
  path: string
  space: string
  identity: string
  upgrading: boolean
  cancellation: SharedArrayBuffer
  completion: Promise<SnapshotPublicationReceipt>
}

/** 主进程中同一文件的不同连接共享物理写入者。bundle ID 是写入槽位，完整签名清单决定能否加入。 */
const active = new Map<string, Publication>()

/** SQLite 提供实际主库路径；内存库不能交给另一个线程按文件重开。 */
function databasePath(database: DatabaseSync): string {
  const path = database.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file
  if (typeof path !== 'string' || !path) throw new Error('SNAPSHOT_WORKER_REQUIRED: received Snapshot database is not on disk')
  return resolve(path)
}

/** 覆盖 Worker 尚未写入升级标记以及已提交发布但尚未退出的两个窗口。 */
export function activeIndexUpgrades(database: DatabaseSync, space: string): SyncPagedSnapshotManifest[] {
  if (!active.size) return []
  const path = databasePath(database)
  return [...active.values()].filter(item => item.path === path && item.space === space && item.upgrading)
    .map(item => JSON.parse(item.identity) as SyncPagedSnapshotManifest)
}

/** 空间暂停只通知相应物理执行器，直到真实 exit 之前不能移除登记。 */
export function cancelSnapshotPublications(path: string, space: string): void {
  const file = resolve(path)
  for (const item of active.values()) {
    if (item.path === file && item.space === space) Atomics.store(new Int32Array(item.cancellation), 0, 1)
  }
}

/** 产品与诊断使用同一个组合：CPU 索引/字节校验放在 Worker，主线程只续接标量证明。 */
export function createWorkerSnapshotTransfer(input: Target): SyncBackgroundSnapshotTransfer {
  return new SyncBackgroundSnapshotTransfer({ store: input.store,
    publish: publication => publishReceivedSnapshotInWorker({ ...input, ...publication }) })
}

/** 各调用者独立检查取消和自己连接的修订；加入者的取消不替换原执行器令牌。 */
export async function publishReceivedSnapshotInWorker(input: Input): Promise<void> {
  snapshotCheckpoint()
  const path = databasePath(input.database)
  const key = JSON.stringify([path, input.manifest.snapshotBundleId])
  const identity = canonicalJson(JSON.stringify(input.manifest))
  const previous = active.get(key)
  if (previous && previous.identity !== identity) throw new Error('SNAPSHOT_CONFLICT: active publication names another signed root')
  const task = previous ?? startPublication(input, { path, key, identity })
  const receipt = await snapshotTracePhase('receive.publication-wait', () => task.completion)
  snapshotCheckpoint()
  if (receipt.bundle !== input.manifest.snapshotBundleId || receipt.root !== input.manifest.rootHash)
    throw new Error('SNAPSHOT_CORRUPTED: publication executor returned another immutable root')
  input.store.acceptPublication({ manifest: input.manifest, revision: receipt.revision })
}

/** 申请写入槽位到登记之间没有 await。只允许与持久占位完全相同的清单启动新写入者。 */
function startPublication(input: Input, id: { path: string; key: string; identity: string }): Publication {
  const { database, store, manifest, now } = input
  const bundle = manifest.snapshotBundleId
  const stored = store.find(bundle)
  if (stored?.manifestJson !== id.identity || stored.syncSpaceId !== manifest.syncSpaceId) {
    throw new Error('SNAPSHOT_CONFLICT: publication differs from staged snapshot')
  }
  const upgrading = store.rebuildingIndex(manifest, stored.state)
  const cancellation = snapshotCancellationBuffer() ?? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const lease = store.lifecycle.hold(bundle)
  const completion = withRelease(async () => {
    const receipt = await execute({ path: id.path, manifest, now, cancellation,
      busyTimeout: Number(database.prepare('PRAGMA busy_timeout').get()!.timeout), trace: snapshotTraceIdentity() }, input.workerUrl)
    withSnapshotCancellation(cancellation, snapshotCheckpoint)
    return receipt
  }, () => store.lifecycle.release(bundle, lease)).finally(() => { active.delete(id.key) })
  const task = { path: id.path, space: manifest.syncSpaceId, identity: id.identity, upgrading, cancellation, completion }
  active.set(id.key, task)
  return task
}

/** result 不能代替 exit：异常、关闭 SQLite 或取消尚未完成时不解除父空间 owner。 */
function execute(input: { path: string; manifest: SyncPagedSnapshotManifest; now: number; busyTimeout: number;
  cancellation: SharedArrayBuffer; trace: ReturnType<typeof snapshotTraceIdentity> },
  workerUrl = new URL('./sync-snapshot-publication-worker.js', import.meta.url)): Promise<SnapshotPublicationReceipt> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { workerData: input })
    let receipt: SnapshotPublicationReceipt | undefined
    let failure: unknown
    worker.once('message', value => { receipt = value })
    worker.once('error', error => { failure = error })
    worker.once('exit', code => {
      if (failure) reject(failure)
      else if (code !== 0 || !receipt) reject(new Error(`Snapshot publication executor exited without receipt: ${code}`))
      else resolve(receipt)
    })
  })
}
