import type { LegacyRecoveryTarget } from './sync-legacy-genesis-merge'
import { describeLegacy } from './sync-legacy-genesis-export'
import type { SnapshotInstallReady } from './sync-snapshot-install-journal'
import {
  coverageDominates, type SyncCoverage, type SyncEndpointSession, type SyncSnapshotBundleWire,
  type SyncSnapshotStreamManifestWire
} from '../../shared/sync-protocol'
import type { SyncReplicationLane, SyncSnapshotBundleRecord } from '../../shared/sync-runtime'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import { SyncLocalRecoverySnapshotRequiredError, type DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { SessionBlobs } from './sync-session-blobs'
import { StreamStage } from './sync-session-stream-stage'
import type { RecoveryActions } from './sync-paged-session-snapshots'

type LegacyTarget = SyncSnapshotBundleWire | SyncSnapshotStreamManifestWire
type Lanes = ReadonlySet<SyncReplicationLane>

interface LegacySources {
  genesis?: DesktopGenesisSnapshotService
  installer?: DesktopSnapshotInstallService
  session: SyncEndpointSession
  runtime: SyncRuntimeRepository
  blobs: Pick<SessionBlobs, 'snapshot'>
  peer: string
  report(): Promise<void>
}

interface RecoveryInput extends RecoveryActions {
  localAccountId: number
  lanes: Lanes
  target?: LegacyRecoveryTarget
}

/** Cloud 和旧端点保留独立的流式、整包能力协商，不参与 LAN 分页恢复。 */
export class LegacySessionSnapshots {
  constructor(private readonly deps: LegacySources, private readonly round: {
    space: string; now: number; streaming: boolean; acceptsRecovery: boolean
  }) {}

  /** 先取稳定基线再取工作快照；双方均支持流式读取时不加载全包。 */
  private async latest(lanes: string[]): Promise<LegacyTarget | null> {
    return await this.requestSnapshot('GC_BASELINE', lanes) ?? this.requestSnapshot('WORKING', lanes)
  }

  /** 升级前的单包没有作者回执。只接受原目录对应的已签名包，不能把 latest 当成新的安装目标。 */
  async recoverAuthor(ready: SnapshotInstallReady): Promise<void> {
    const { runtime } = this.deps
    const installer = this.requireInstaller()
    const { syncSpaceId, snapshotBundleId } = ready
    const { catalog, lanes } = this.authorScope(ready)
    const { target, saved } = await this.originalTarget(catalog, lanes)
    if (!target || target.snapshotBundleId !== snapshotBundleId || target.syncSpaceId !== syncSpaceId ||
        target.rootHash !== ready.rootHash || target.snapshotClass !== catalog.snapshotClass ||
        target.policyHash !== catalog.policyHash || target.capturedAt !== catalog.capturedAt) {
      throw new Error('REBASE_UNSAFE: endpoint cannot provide the original signed Snapshot')
    }
    if ('shards' in target) return installer.confirmLegacyAuthor({ bundle: target })
    const stream = new StreamStage(this.deps, target)
    const load = saved ? stream.loader() : await stream.prepare(new Set(lanes), 'signature')
    installer.confirmLegacyAuthor({ manifest: target, load })
    runtime.snapshots.deleteSnapshotStreamStage(syncSpaceId, snapshotBundleId)
  }

  /** 旧目录保存所有分片，签名包含未投影的分片，单靠已安装域无法复原签名材料。 */
  private authorScope(ready: SnapshotInstallReady) {
    const { runtime } = this.deps
    const { syncSpaceId, snapshotBundleId, rootHash } = ready
    const catalog = runtime.snapshots.findSnapshotBundle(snapshotBundleId)
    if (!catalog || catalog.syncSpaceId !== syncSpaceId || catalog.rootHash !== rootHash || syncSpaceId !== this.round.space) {
      throw new Error('REBASE_UNSAFE: installed Snapshot catalog changed before signature recovery')
    }
    const lanes = runtime.snapshots.listSnapshotShardDescriptors(snapshotBundleId).map(row => row.replicationLaneId)
    if (!lanes.length) throw new Error('REBASE_UNSAFE: original signed Snapshot required for activation')
    return { catalog, lanes }
  }

  /** 断线前若保留了完整流式清单，则直接重验其签名，不从另一传输连接重取分片。 */
  private async originalTarget(catalog: SyncSnapshotBundleRecord, lanes: string[]) {
    const stage = this.deps.runtime.snapshots.findSnapshotStreamStage(catalog.syncSpaceId, catalog.snapshotBundleId)
    if (stage?.state === 'READY') {
      return { target: JSON.parse(stage.manifestJson) as SyncSnapshotStreamManifestWire, saved: true }
    }
    return { target: await this.requestSnapshot(catalog.snapshotClass, lanes), saved: false }
  }

  /** 恢复签名按原快照类别和原完整域取证，不混用本轮的工作快照与稳定快照。 */
  private async requestSnapshot(snapshotClass: LegacyTarget['snapshotClass'], lanes: string[]): Promise<LegacyTarget | null> {
    const { session } = this.deps
    if (this.round.streaming && session.getLatestSnapshotStreamManifest && session.fetchSnapshotStreamShard) {
      return session.getLatestSnapshotStreamManifest({ class: snapshotClass, lanes })
    }
    if (!session.getLatestSnapshot) throw new Error('REBASE_UNSAFE: endpoint cannot provide a baseline Snapshot')
    return session.getLatestSnapshot({ class: snapshotClass, lanes })
  }

  /** 只有本机真正安装的 ID 才交由尾部激活。服务器空历史或显式要求合并时走反向发布。 */
  async restore(input: Omit<RecoveryInput, 'target'>): Promise<SnapshotInstallReady | undefined> {
    const target = await this.latest([...input.lanes])
    if (!target) {
      await this.recover(input)
      return
    }
    await this.deps.report()
    const available = 'shardDescriptors' in target ? target.shardDescriptors : target.shards
    const lanes = new Set(available.map(shard => shard.replicationLaneId))
    if (target.syncSpaceId !== this.round.space || [...input.lanes].some(lane => !lanes.has(lane))) {
      throw new Error('REBASE_UNSAFE: Snapshot is outside the negotiated space or lane policy')
    }
    let staged: string
    try {
      staged = await this.install(input.localAccountId, target, input.lanes)
    } catch (cause) {
      // 只有安装器明确要求本地恢复快照时才允许反向合并，其他失败必须中止。
      if (!(cause instanceof SyncLocalRecoverySnapshotRequiredError)) {
        throw new Error('REBASE_UNSAFE: baseline Snapshot installation failed: ' + cause, { cause })
      }
      await this.recover({ ...input, target: { ...this.exactTarget(target), verified: cause.verified } })
      if ('shardDescriptors' in target) this.deps.runtime.snapshots.deleteSnapshotStreamStage(this.round.space, target.snapshotBundleId)
      return
    }
    await this.deps.report()
    if (staged !== target.snapshotBundleId) throw new Error('SNAPSHOT_CONFLICT: installed another Snapshot')
    return { snapshotBundleId: staged, syncSpaceId: target.syncSpaceId, rootHash: target.rootHash,
      authorDeviceId: target.authorDeviceId, installedLanes: [...input.lanes] }
  }

  /** 安装与历史补证必须共用持有本机信任账本的安装器。 */
  private requireInstaller(): DesktopSnapshotInstallService {
    if (!this.deps.installer) throw new Error('REBASE_UNSAFE: authenticated Snapshot installer is not configured')
    return this.deps.installer
  }

  /** 流式安装断点只在成功安装后移除；单包分片也只取选定域的附件。 */
  private async install(account: number, target: LegacyTarget, lanes: Lanes): Promise<string> {
    const { runtime, blobs } = this.deps
    const installer = this.requireInstaller()
    if ('shardDescriptors' in target) {
      const load = await new StreamStage(this.deps, target).prepare(lanes)
      const result = installer.installStream(account, target, { load, now: this.round.now, selectedLanes: lanes })
      runtime.snapshots.deleteSnapshotStreamStage(this.round.space, target.snapshotBundleId)
      return result.snapshotBundleId
    }
    for (const shard of target.shards) {
      if (lanes.has(shard.replicationLaneId as SyncReplicationLane)) await blobs.snapshot('receive', this.round.space, shard)
    }
    return installer.install(account, target, { now: this.round.now, selectedLanes: lanes }).snapshotBundleId
  }

  /** 已由安装器验过的分片就是合并输入，不能按 latest 重取同名目录或另一份正文。 */
  private exactTarget(target: LegacyTarget): LegacyRecoveryTarget {
    if ('shardDescriptors' in target) return { manifest: target, load: new StreamStage(this.deps, target).loader() }
    const shards = new Map(target.shards.map(shard => [shard.replicationLaneId, shard]))
    return { manifest: target, load: lane => {
      const shard = shards.get(lane)
      if (!shard) throw new Error('SNAPSHOT_CORRUPTED: recovery target lacks ' + lane)
      return shard
    } }
  }

  /** 先补签并提交 cut 后尾部。只有日志覆盖不足才允许 OWNER 接受恢复变体。 */
  async recover(input: RecoveryInput): Promise<void> {
    const { genesis, session } = this.deps
    if (!genesis || !session.acceptRecoverySnapshot || (!session.pushSnapshot && !this.canStream())) {
      throw new Error('REBASE_UNSAFE: LocalRecoverySnapshot transport is not configured')
    }
    const { sourceId, preview, verified } = this.preview(genesis, input)
    await input.pushOperations()
    if (coverageDominates(await input.retained(), preview.coverage)) {
      await this.push(sourceId, input.lanes)
      return
    }
    if (!this.round.acceptsRecovery) throw new Error('REBASE_UNSAFE: endpoint cannot accept a recovery Snapshot for rewound history')
    const proof = await input.accept(preview.snapshotBundleId, verified)
    const finalId = genesis.promoteLegacy({ snapshotBundleId: sourceId, checkpointId: proof.authObjectId,
      now: this.round.now, selectedLanes: input.lanes, snapshotClass: 'BOOTSTRAP_RECOVERY' })
    const published = await this.push(finalId, input.lanes)
    await session.acceptRecoverySnapshot(published, proof)
  }

  /** 对端已有的已验证范围不得在合并后丢失；未收到目标时不伪造外部覆盖证明。 */
  private preview(genesis: DesktopGenesisSnapshotService, input: RecoveryInput) {
    const { lanes, localAccountId, target } = input
    const { space, now } = this.round
    const localSnapshotBundleId = genesis.run({ localAccountId, syncSpaceId: space, now }).snapshotBundleId
    // 安装器已确认需要反向恢复。前缀只覆盖操作，无法证明零 Dot 订阅和旧 Genesis 已在本机。
    const sourceId = target ? genesis.mergeRecoverySnapshot({ localSnapshotBundleId, target, selectedLanes: lanes, now })
      : localSnapshotBundleId
    const preview = describeLegacy(this.deps.runtime, { snapshotBundleId: sourceId, selectedLanes: lanes }).manifest
    if (!target) return { sourceId, preview }
    const verified: SyncCoverage = Object.fromEntries(Object.entries(target.manifest.coverage)
      .filter(([lane]) => lanes.has(lane as SyncReplicationLane)))
    if (!coverageDominates(preview.coverage, verified)) {
      throw new Error('REBASE_UNSAFE: causal LocalRecoverySnapshot merge did not dominate the target Snapshot')
    }
    return { sourceId, preview, verified }
  }

  /** 流式发送须有完整的开始、分片、提交能力；读取能力独立协商。 */
  private canStream(): boolean {
    const { session } = this.deps
    return this.round.streaming && Boolean(session.pushSnapshotStreamManifest &&
      session.pushSnapshotStreamShard && session.commitSnapshotStream)
  }

  /** 先交付附件，再发布选定范围的快照；返回远端实际提交的变体 ID。 */
  async push(bundleId: string, lanes: Lanes): Promise<string> {
    const { session, genesis, blobs } = this.deps
    if (!genesis) throw new Error('Snapshot exporter is not configured')
    if (!this.canStream()) {
      if (!session.pushSnapshot) throw new Error('Snapshot transport is not supported by this endpoint')
      const wire = genesis.exportWire(bundleId, lanes)
      for (const shard of wire.shards) await blobs.snapshot('send', this.round.space, shard)
      await session.pushSnapshot(wire)
      return wire.snapshotBundleId
    }
    const manifest = genesis.exportStreamManifest(bundleId, lanes)
    for (const descriptor of manifest.shardDescriptors) {
      const shard = genesis.exportStreamShard(manifest.sourceSnapshotBundleId, descriptor.replicationLaneId)
      await blobs.snapshot('send', this.round.space, shard)
    }
    await session.pushSnapshotStreamManifest!(manifest)
    for (const descriptor of manifest.shardDescriptors) {
      await session.pushSnapshotStreamShard!(manifest.snapshotBundleId,
        genesis.exportStreamShard(manifest.sourceSnapshotBundleId, descriptor.replicationLaneId))
    }
    await session.commitSnapshotStream!(manifest.snapshotBundleId)
    return manifest.snapshotBundleId
  }
}
