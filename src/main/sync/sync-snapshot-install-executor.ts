import { Worker } from 'node:worker_threads'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { SnapshotInstallResult } from './desktop-snapshot-install-service'
import { snapshotTraceIdentity } from './sync-snapshot-trace'

export interface InstallWorkerInput {
  path: string
  userData: string
  blobRoot: string
  account: number
  manifest: SyncPagedSnapshotManifest
  now: number
  cancellation: SharedArrayBuffer
  ownerGeneration: number
}

/** 收到业务结果不等于 SQLite 连接已释放；终态只能在实际 exit 后发布。 */
export function installInWorker(workerUrl: URL, input: InstallWorkerInput): Promise<SnapshotInstallResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl,
      { workerData: { ...input, trace: snapshotTraceIdentity() } })
    let result: SnapshotInstallResult | undefined
    let failure: unknown
    worker.once('message', value => { result = value })
    worker.once('error', error => { failure = error })
    worker.once('exit', code => {
      if (failure) reject(failure)
      else if (Atomics.load(new Int32Array(input.cancellation), 0)) reject(new Error('SNAPSHOT_JOB_CANCELLED'))
      else if (code !== 0 || !result) reject(new Error(`Snapshot worker exited without completion: ${code}`))
      else resolve(result)
    })
  })
}
