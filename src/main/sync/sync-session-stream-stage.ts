import type {
  SyncEndpointSession, SyncSnapshotShardDescriptorWire, SyncSnapshotShardWire, SyncSnapshotStreamManifestWire
} from '../../shared/sync-protocol'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { snapshotStreamManifestIdentityJson } from './sync-snapshot-wire'
import type { SessionBlobs } from './sync-session-blobs'

interface StageSources {
  runtime: { snapshots: Pick<SyncRuntimeRepository['snapshots'], 'findSnapshotStreamStage' | 'upsertSnapshotStreamStage' |
    'findSnapshotStreamShard' | 'upsertSnapshotStreamShard'> }
  session: Pick<SyncEndpointSession, 'fetchSnapshotStreamShard'>
  blobs: Pick<SessionBlobs, 'snapshot'>
  peer: string
}

/** 固定流式清单和来源。断线恢复只复用匹配该描述符的已持久化分片。 */
export class StreamStage {
  constructor(private readonly deps: StageSources, private readonly manifest: SyncSnapshotStreamManifestWire) {}

  /** 全部选定分片和必需附件都就绪后才准许同步安装器按需加载。 */
  async prepare(lanes: ReadonlySet<string>, purpose: 'install' | 'signature' = 'install'): Promise<(lane: string) => SyncSnapshotShardWire> {
    const { syncSpaceId, snapshotBundleId, sourceSnapshotBundleId, shardDescriptors } = this.manifest
    const { runtime, blobs, peer } = this.deps
    const existing = runtime.snapshots.findSnapshotStreamStage(syncSpaceId, snapshotBundleId)
    if (existing && (existing.transportPeerDeviceId !== peer ||
      snapshotStreamManifestIdentityJson(JSON.parse(existing.manifestJson)) !== snapshotStreamManifestIdentityJson(this.manifest))) {
      throw new Error('REBASE_UNSAFE: local Snapshot stream staging conflicts with a different source')
    }
    const now = Date.now()
    const stage = { syncSpaceId, snapshotBundleId, sourceSnapshotBundleId, transportPeerDeviceId: peer,
      manifestJson: JSON.stringify(this.manifest), createdAt: existing?.createdAt ?? now }
    runtime.snapshots.upsertSnapshotStreamStage({ ...stage, state: 'RECEIVING', updatedAt: now })
    for (const descriptor of shardDescriptors) {
      if (!lanes.has(descriptor.replicationLaneId)) continue
      const shard = this.read(descriptor) ?? await this.fetch(descriptor)
      // 升级前的安装已物化附件，重验签名只需要原分片。
      if (purpose === 'install') await blobs.snapshot('receive', syncSpaceId, shard)
    }
    runtime.snapshots.upsertSnapshotStreamStage({ ...stage, state: 'READY', updatedAt: Date.now() })
    return this.loader()
  }

  /** 已持久化的原清单只能按签名描述符读取，不能用另一传输端替代作者。 */
  loader(): (lane: string) => SyncSnapshotShardWire {
    const descriptors = new Map(this.manifest.shardDescriptors.map(descriptor => [descriptor.replicationLaneId, descriptor]))
    return lane => {
      const descriptor = descriptors.get(lane)
      if (!descriptor) throw new Error('SNAPSHOT_CORRUPTED: descriptor is missing for lane ' + lane)
      const shard = this.read(descriptor)
      if (!shard) throw new Error('SNAPSHOT_CORRUPTED: staged shard is missing for lane ' + lane)
      return shard
    }
  }

  /** 只有真实缺页才重新向远端取数，损坏的持久分片应明确失败。 */
  private read(descriptor: SyncSnapshotShardDescriptorWire): SyncSnapshotShardWire | undefined {
    const { syncSpaceId, snapshotBundleId } = this.manifest
    const row = this.deps.runtime.snapshots.findSnapshotStreamShard(syncSpaceId, snapshotBundleId, descriptor.replicationLaneId)
    if (!row) return undefined
    if (row.contentHash !== descriptor.contentHash) throw new Error('SNAPSHOT_CORRUPTED: staged shard changed')
    return checkedShard(JSON.parse(row.shardJson), descriptor)
  }

  /** 使用源 bundle 查找分片，按签名清单的目标 ID 保存断点。 */
  private async fetch(descriptor: SyncSnapshotShardDescriptorWire): Promise<SyncSnapshotShardWire> {
    const { session, runtime } = this.deps
    const { syncSpaceId, snapshotBundleId, sourceSnapshotBundleId } = this.manifest
    if (!session.fetchSnapshotStreamShard) throw new Error('REBASE_UNSAFE: endpoint cannot provide streamed Snapshot shards')
    const shard = checkedShard(await session.fetchSnapshotStreamShard(sourceSnapshotBundleId, descriptor.replicationLaneId), descriptor)
    runtime.snapshots.upsertSnapshotStreamShard({ syncSpaceId, snapshotBundleId, replicationLaneId: descriptor.replicationLaneId,
      contentHash: descriptor.contentHash, shardJson: JSON.stringify(shard), updatedAt: Date.now() })
    return shard
  }
}

/** 分片不能冒用另一域、另一前缀或另一内容承诺。 */
function checkedShard(shard: SyncSnapshotShardWire, descriptor: SyncSnapshotShardDescriptorWire): SyncSnapshotShardWire {
  if (shard.replicationLaneId !== descriptor.replicationLaneId || shard.contentHash !== descriptor.contentHash ||
      shard.frontierJson !== descriptor.frontierJson) {
    throw new Error('SNAPSHOT_CORRUPTED: streamed shard does not match its signed descriptor')
  }
  return shard
}
