import {
  coverageDominates, type SyncCoverage, type SyncEndpointSession, type SyncSnapshotBundleWire,
  type SyncSnapshotStreamManifestWire
} from '../../shared/sync-protocol'
import type { SyncReplicationLane } from '../../shared/sync-runtime'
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
  target?: SyncSnapshotBundleWire
}

/** Cloud 和旧端点保留独立的流式、整包能力协商，不参与 LAN 分页恢复。 */
export class LegacySessionSnapshots {
  constructor(private readonly deps: LegacySources, private readonly round: {
    space: string; now: number; streaming: boolean; acceptsRecovery: boolean
  }) {}

  /** 先取稳定基线再取工作快照；双方均支持流式读取时不加载全包。 */
  private async latest(lanes: string[]): Promise<LegacyTarget | null> {
    const { session } = this.deps
    if (this.round.streaming && session.getLatestSnapshotStreamManifest && session.fetchSnapshotStreamShard) {
      return await session.getLatestSnapshotStreamManifest({ class: 'GC_BASELINE', lanes })
        ?? session.getLatestSnapshotStreamManifest({ class: 'WORKING', lanes })
    }
    if (!session.getLatestSnapshot) throw new Error('REBASE_UNSAFE: endpoint cannot provide a baseline Snapshot')
    return await session.getLatestSnapshot({ class: 'GC_BASELINE', lanes })
      ?? session.getLatestSnapshot({ class: 'WORKING', lanes })
  }

  /** 只有本机真正安装的 ID 才交由尾部激活。服务器空历史或显式要求合并时走反向发布。 */
  async restore(input: Omit<RecoveryInput, 'target'>): Promise<string | undefined> {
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
      await this.recover({ ...input, target: await this.exactTarget(target, input.lanes) })
      return
    }
    await this.deps.report()
    return staged
  }

  /** 流式安装断点只在成功安装后移除；单包分片也只取选定域的附件。 */
  private async install(account: number, target: LegacyTarget, lanes: Lanes): Promise<string> {
    const { installer, runtime, blobs } = this.deps
    if (!installer) throw new Error('REBASE_UNSAFE: authenticated Snapshot installer is not configured')
    if ('shardDescriptors' in target) {
      const load = await new StreamStage(this.deps, target).prepare(lanes)
      const result = installer.installStream(account, target, load, this.round.now, lanes)
      runtime.deleteSnapshotStreamStage(this.round.space, target.snapshotBundleId)
      return result.snapshotBundleId
    }
    for (const shard of target.shards) {
      if (lanes.has(shard.replicationLaneId as SyncReplicationLane)) await blobs.snapshot('receive', this.round.space, shard)
    }
    return installer.install(account, target, this.round.now, lanes).snapshotBundleId
  }

  /** 旧合并器依赖整包，重新取包必须与刚刚验证的流式根完全对应。 */
  private async exactTarget(target: LegacyTarget, lanes: Lanes): Promise<SyncSnapshotBundleWire> {
    if ('shards' in target) return target
    const { session } = this.deps
    if (!session.getLatestSnapshot) throw new Error('REBASE_UNSAFE: recovery merge requires the exact target Snapshot payload')
    const bundle = await session.getLatestSnapshot({ class: target.snapshotClass, lanes: [...lanes] })
    if (!bundle || bundle.snapshotBundleId !== target.snapshotBundleId || bundle.rootHash !== target.rootHash ||
      bundle.syncSpaceId !== target.syncSpaceId) {
      throw new Error('REBASE_UNSAFE: recovery target changed while streamed baseline was staged')
    }
    return bundle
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
    const finalId = genesis.promoteToBootstrapRecoveryPersisted(sourceId, proof.authObjectId, this.round.now, input.lanes)
    const published = await this.push(finalId, input.lanes)
    await session.acceptRecoverySnapshot(published, proof)
  }

  /** 对端已有的已验证范围不得在合并后丢失；未收到目标时不伪造外部覆盖证明。 */
  private preview(genesis: DesktopGenesisSnapshotService, input: RecoveryInput) {
    const { lanes, localAccountId, target } = input
    const { space, now } = this.round
    let sourceId = genesis.run(localAccountId, space, undefined, now).snapshotBundleId
    let preview = genesis.exportStreamManifest(sourceId, lanes)
    if (!target) return { sourceId, preview }
    const verified: SyncCoverage = Object.fromEntries(Object.entries(target.coverage)
      .filter(([lane]) => lanes.has(lane as SyncReplicationLane)))
    if (!coverageDominates(preview.coverage, verified)) {
      sourceId = genesis.mergeRecoverySnapshot(sourceId, target, lanes, now).snapshotBundleId
      preview = genesis.exportStreamManifest(sourceId, lanes)
    }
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
