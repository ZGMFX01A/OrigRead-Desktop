import type { SnapshotInstallReady } from './sync-snapshot-install-journal'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import { finishMergeDelivery, markMergePublished, pendingDeliveries } from './sync-paged-merge-delivery'
import type { SyncEndpointSession, SyncSnapshotShardWire } from '../../shared/sync-protocol'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'
import type { SyncPagedSnapshotTransfer } from './sync-paged-snapshot-transfer'
import type { SyncCoverage, SyncAuthProtocolObject } from '../../shared/sync-protocol'
import { coverageDominates } from '../../shared/sync-protocol'

/** 产品 Blob 传输只需要一个真实拥有者的索引，不依赖整 lane JSON。 */
export type SnapshotBlobIndex = Pick<SyncSnapshotShardWire, 'replicationLaneId' | 'blobManifestIndexJson' | 'blobReferenceIndexJson'>

export interface PagedSessionSnapshotDependencies {
  runtime: SyncRuntimeRepository
  genesis: DesktopGenesisSnapshotService
  installer: DesktopSnapshotInstallService
  transfer: SyncPagedSnapshotTransfer
  session: SyncEndpointSession
  peer: string
  authorize(): void
  fetchBlobs(index: SnapshotBlobIndex): Promise<void>
  uploadBlobs(index: SnapshotBlobIndex): Promise<void>
  now: number
}

export interface RecoveryActions {
  pushOperations(): Promise<void>
  retained(): Promise<SyncCoverage>
  accept(bundleId: string, coverage?: SyncCoverage): Promise<SyncAuthProtocolObject>
}

interface RecoveryOptions extends RecoveryActions {
  localAccountId: number
  syncSpaceId: string
  lanes: ReadonlySet<string>
  target?: SyncPagedSnapshotManifest
}

/** 正式会话仅调度分页契约；LAN 不能借旧 streaming capability 回到聚合正文。 */
export class SyncPagedSessionSnapshots {
  private readonly publishedMerges = new Set<string>()
  private readonly lazyDownloads = new Map<string, SyncPagedSnapshotManifest>()
  private readonly lazyUploads = new Map<string, SyncPagedSnapshotManifest>()
  private readonly leases = new Map<string, string>()
  constructor(private readonly deps: PagedSessionSnapshotDependencies) {}

  /** 拉取同一完整选定范围，先验作者，再收缺页、验证索引与单拥有者正文。 */
  async latest(lanes: ReadonlySet<string>): Promise<SyncPagedSnapshotManifest | null> {
    const { session } = this.deps
    if (!session.getLatestPagedSnapshot) throw new Error('SNAPSHOT_INCOMPATIBLE: paged manifest fetch is unavailable')
    this.deps.authorize()
    const manifest = await session.getLatestPagedSnapshot({ class: 'WORKING', lanes: [...lanes] })
      ?? await session.getLatestPagedSnapshot({ class: 'GC_BASELINE', lanes: [...lanes] })
    if (!manifest) return null
    if (manifest.lanes.length !== lanes.size || manifest.lanes.some(lane => !lanes.has(lane.replicationLaneId))) {
      throw new Error('SNAPSHOT_INCOMPATIBLE: remote paged Snapshot changed negotiated scope')
    }
    this.deps.installer.verifyPagedAuthor(manifest)
    this.hold(manifest.snapshotBundleId)
    await this.deps.transfer.receive({ manifest, session, authorize: this.deps.authorize, now: this.deps.now })
    this.deps.installer.verifyPaged({ manifest, store: this.deps.genesis.pagedSnapshotStore })
    this.lazyDownloads.set(manifest.snapshotBundleId, manifest)
    for (const index of this.deps.transfer.blobIndexes(manifest)) {
      if (index.replicationLaneId === 'ARTICLE_STATE') continue
      this.deps.authorize()
      await this.deps.fetchBlobs(index)
    }
    return manifest
  }

  /** 本机发布的原始页逐页发送，持久接收进度和 commit 都绑定最终 bundle ID。 */
  async push(bundleId: string, lanes: ReadonlySet<string>): Promise<string> {
    this.deps.authorize()
    const manifest = this.deps.genesis.exportPagedManifest({ snapshotBundleId: bundleId, selectedLanes: lanes })
    this.hold(manifest.snapshotBundleId)
    this.deps.installer.verifyPaged({ manifest, store: this.deps.genesis.pagedSnapshotStore })
    for (const index of this.deps.transfer.blobIndexes(manifest)) {
      if (index.replicationLaneId === 'ARTICLE_STATE') { this.lazyUploads.set(manifest.snapshotBundleId, manifest); continue }
      this.deps.authorize()
      await this.deps.uploadBlobs(index)
    }
    await this.deps.transfer.push({ manifest, session: this.deps.session, authorize: this.deps.authorize, now: this.deps.now })
    return manifest.snapshotBundleId
  }

  /** 本轮 metadata 已应用后才按索引流式补齐正文，不在内存收集全部 Blob 引用。 */
  async flushLazyBlobs(): Promise<void> {
    await this.flush(this.lazyUploads.values(), index => this.deps.uploadBlobs(index))
    this.lazyUploads.clear()
    await this.flush(this.lazyDownloads.values(), index => this.deps.fetchBlobs(index))
    this.completeConsumption()
    this.lazyDownloads.clear()
    this.publishedMerges.clear()
  }

  /** 双向正文都已处理才结清本端义务；两份下载共享同一原根时最后一条交付释放容量。 */
  private completeConsumption(): void {
    if (!this.lazyDownloads.size && !this.publishedMerges.size) return
    const { runtime, genesis, peer, installer } = this.deps
    const store = genesis.pagedSnapshotStore
    runtime.writeTransaction(() => {
      for (const id of this.publishedMerges) finishMergeDelivery({ runtime, store, downloads: this.lazyDownloads }, peer, id)
      for (const manifest of this.lazyDownloads.values()) {
        // 控制库可能已受理同一根的独立安装，尚未写入业务 journal。
        if (installer.snapshotJobs?.pending(manifest.syncSpaceId)?.bundle !== manifest.snapshotBundleId) {
          store.lifecycle.consumed(manifest.snapshotBundleId)
        }
      }
    })
  }

  /** 只处理本次发布新增的延迟清单；每个正文都重新确认传输授权。 */
  private async flush(manifests: Iterable<SyncPagedSnapshotManifest>, transfer: (index: SnapshotBlobIndex) => Promise<void>): Promise<void> {
    for (const manifest of manifests) {
      for (const index of this.deps.transfer.blobIndexes(manifest)) {
        if (index.replicationLaneId !== 'ARTICLE_STATE') continue
        this.deps.authorize()
        await transfer(index)
      }
    }
  }

  /** 当前已经收到的精确清单进入安装；调用方处理真实本地 Recovery 要求。 */
  async install(localAccountId: number, manifest: SyncPagedSnapshotManifest): Promise<SnapshotInstallReady> {
    this.hold(manifest.snapshotBundleId)
    this.deps.authorize()
    const result = await this.deps.installer.installPagedAsync({ localAccountId, manifest, store: this.deps.genesis.pagedSnapshotStore,
      now: this.deps.now })
    if (result.snapshotBundleId !== manifest.snapshotBundleId) throw new Error('SNAPSHOT_CONFLICT: installed another Snapshot')
    return { snapshotBundleId: manifest.snapshotBundleId, syncSpaceId: manifest.syncSpaceId, rootHash: manifest.rootHash,
      authorDeviceId: manifest.authorDeviceId, installedLanes: manifest.lanes.map(lane => lane.replicationLaneId) }
  }

  /** 激活前仍在同一轮协商范围内，按最新成员关系和本地域策略复核。 */
  authorizeActivation(): void { this.deps.authorize() }

  /** Genesis 没有操作序号，不能只比较 coverage 判断是否需要接收首次已有库。 */
  hasUnobservedGenesis(manifest: SyncPagedSnapshotManifest, observed: Readonly<Record<string, readonly string[]>>): boolean {
    return manifest.lanes.some(lane => {
      for (const record of this.deps.genesis.pagedSnapshotStore.records({ snapshotBundleId: manifest.snapshotBundleId,
        lane: lane.replicationLaneId, kind: 'GENESIS' })) {
        if (!(observed[lane.replicationLaneId] ?? []).includes(String(record.value.genesisBaselineId))) return true
      }
      return false
    })
  }

  /** 先接续原始合并，再恢复已经生成的预览；每个阶段只依赖自己的持久回执。 */
  async resumeMerge(input: Pick<RecoveryOptions, 'localAccountId' | 'syncSpaceId' | 'lanes'>): Promise<{ staged?: SnapshotInstallReady; pushed: boolean }> {
    const { genesis, authorize, peer, now, runtime, installer } = this.deps
    const session = { space: input.syncSpaceId, account: input.localAccountId, lanes: input.lanes, peer }
    const pending = genesis.pendingPagedMerge(session)
    if (pending) {
      authorize()
      this.hold(pending.local.snapshotBundleId)
      this.hold(pending.target.snapshotBundleId)
      await genesis.mergePagedRecoveryAsync({ localBundleId: pending.local.snapshotBundleId, target: pending.target, session, now })
    }
    const store = genesis.pagedSnapshotStore
    let staged: SnapshotInstallReady | undefined
    let pushed = false
    for (const item of pendingDeliveries({ runtime, store }, session)) {
      authorize()
      this.hold(item.target.snapshotBundleId)
      this.hold(item.preview.snapshotBundleId)
      installer.verifyPaged({ manifest: item.target, store })
      this.lazyDownloads.set(item.target.snapshotBundleId, item.target)
      if (!item.installed) staged = await this.install(input.localAccountId, item.preview)
      if (!item.published) {
        await this.publishMerge(item.preview)
        pushed = true
        continue
      }
      installer.verifyPaged({ manifest: item.preview, store })
      this.lazyUploads.set(item.preview.snapshotBundleId, item.preview)
      this.publishedMerges.add(item.preview.snapshotBundleId)
    }
    return { staged, pushed }
  }

  /** 远端确认与本地安装分别完成；即使提交后没有新日志，延迟正文仍有独立的交付义务。 */
  async publishMerge(preview: SyncPagedSnapshotManifest): Promise<void> {
    // 重连后的协商范围可能扩大；只发布已安装的原始签名视图，不得派生新身份。
    await this.push(preview.snapshotBundleId, new Set(preview.lanes.map(lane => lane.replicationLaneId)))
    markMergePublished(this.deps.runtime, this.deps.peer, preview)
    this.publishedMerges.add(preview.snapshotBundleId)
  }

  /** 两个真实固定视图总是保留字段候选和 Genesis 观察，零操作的既有库也参与合并。 */
  async mergeLocal(input: Pick<RecoveryOptions, 'localAccountId' | 'syncSpaceId' | 'lanes' | 'target'>): Promise<SyncPagedSnapshotManifest> {
    this.deps.authorize()
    const cut = await this.deps.genesis.runPagedAsync({ localAccountId: input.localAccountId, syncSpaceId: input.syncSpaceId, now: this.deps.now })
    this.hold(cut.snapshotBundleId)
    if (input.target) this.hold(input.target.snapshotBundleId)
    if (!input.target) return this.deps.genesis.exportPagedManifest({ snapshotBundleId: cut.snapshotBundleId, selectedLanes: input.lanes })
    return this.deps.genesis.mergePagedRecoveryAsync({ localBundleId: cut.snapshotBundleId, target: input.target,
      session: { space: input.syncSpaceId, account: input.localAccountId, peer: this.deps.peer, lanes: input.lanes }, now: this.deps.now })
  }

  /** 只有真实历史缺口才请求 OWNER 接受；两条路径始终返回本机安装回执，不能激活对外变体。 */
  async recover(input: RecoveryOptions): Promise<SnapshotInstallReady> {
    const preview = await this.mergeLocal(input)
    const installed = await this.install(input.localAccountId, preview)
    await input.pushOperations()
    if (coverageDominates(await input.retained(), preview.coverage)) {
      await this.push(preview.snapshotBundleId, input.lanes)
      return installed
    }
    if (!this.deps.session.acceptRecoverySnapshot) throw new Error('REBASE_UNSAFE: paged recovery acceptance is unavailable')
    const finalId = this.deps.genesis.pagedVariantId({ snapshotBundleId: preview.snapshotBundleId,
      selectedLanes: input.lanes, snapshotClass: 'BOOTSTRAP_RECOVERY' })
    const acceptance = await input.accept(finalId, input.target?.coverage)
    const bundleId = this.deps.genesis.promotePaged({ snapshotBundleId: preview.snapshotBundleId, selectedLanes: input.lanes,
      snapshotClass: 'BOOTSTRAP_RECOVERY', checkpointId: acceptance.authObjectId, now: this.deps.now })
    await this.push(bundleId, input.lanes)
    this.deps.authorize()
    await this.deps.session.acceptRecoverySnapshot(bundleId, acceptance)
    return installed
  }

  /** 任何结束路径均释放本轮根，失败不把正文队列传给下一 Peer。 */
  close(): void {
    const errors: unknown[] = []
    for (const [bundle, owner] of this.leases) {
      try {
        this.deps.genesis.pagedSnapshotStore.lifecycle.release(bundle, owner)
      } catch (error) {
        // 独立租约必须逐一释放，最后统一向调用者暴露全部故障。
        errors.push(error)
      }
    }
    this.publishedMerges.clear()
    this.leases.clear(); this.lazyDownloads.clear(); this.lazyUploads.clear()
    if (errors.length) throw new AggregateError(errors, errors.map(String).join('; '))
  }

  /** 每个根只持有一份消费租约，覆盖后续安装和延迟正文读取。 */
  private hold(bundle: string): void {
    if (!this.leases.has(bundle)) this.leases.set(bundle, this.deps.genesis.pagedSnapshotStore.lifecycle.hold(bundle))
  }
}
