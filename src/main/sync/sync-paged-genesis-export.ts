import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import type { GenesisAuthor } from './sync-genesis-model'
import { narrowedIdentity } from './sync-genesis-model'
import { genesisAuthor } from './sync-genesis-authority'
import { PagedConfigProof } from './sync-genesis-config-proof'
import { pagedSnapshotRoot, pagedSnapshotSigningMaterial, requireExportScope, reuseSignedScope,
  verifyPagedSnapshotManifest } from './sync-paged-snapshot-wire'
import type { SyncPagedSnapshotStore } from './sync-paged-snapshot-store'

export interface PageScope { snapshotBundleId: string; selectedLanes?: ReadonlySet<string> }
export interface PagePromotion extends PageScope { snapshotClass: 'GC_BASELINE' | 'BOOTSTRAP_RECOVERY' }

/** 已验证清单是收窄与发页的唯一来源；签名授权按次核验，不从目录状态推断。 */
export class PagedGenesisExport {
  private readonly configs = new PagedConfigProof()
  constructor(private readonly source: GenesisAuthor, private readonly store: SyncPagedSnapshotStore) {}

  /** 同一 GET 只消费一次原清单，筛选出的候选仍需经过作者与签名校验。 */
  latest(input: { space: string; snapshotClass: string | null; requested?: string[]; enabled: string[] }) {
    const enabled = input.requested ?? input.enabled
    const required = input.requested ?? ['AUTH', 'CORE_META']
    const raw = this.source.runtime.snapshots.latestPagedExport({ ...input, required, enabled })
    if (raw == null) return null
    const original = JSON.parse(raw) as SyncPagedSnapshotManifest
    this.verifyAuthor(original)
    const selected = new Set(original.lanes.map(item => item.replicationLaneId).filter(lane => enabled.includes(lane)))
    return this.publishable(original, selected)
  }

  /** 只读取真实签名清单，供 LAN 在检查本地域策略后再选择公开范围。 */
  private manifest(snapshotBundleId: string): SyncPagedSnapshotManifest {
    const stored = this.store.find(snapshotBundleId)
    if (stored?.state !== 'VERIFIED') throw new Error('SNAPSHOT_INCOMPATIBLE: source has no verified paged Snapshot')
    const manifest = JSON.parse(stored.manifestJson) as SyncPagedSnapshotManifest
    if (manifest.syncSpaceId !== stored.syncSpaceId || manifest.snapshotBundleId !== snapshotBundleId) {
      throw new Error('SNAPSHOT_CONFLICT: published Snapshot identity changed')
    }
    this.verifyAuthor(manifest)
    return manifest
  }

  /** 已验证索引不替代当前授权和签名身份。 */
  private verifyAuthor(manifest: SyncPagedSnapshotManifest): void {
    if (manifest.authorDeviceId !== genesisAuthor(this.source, manifest.syncSpaceId)) {
      throw new Error('SNAPSHOT_CONFLICT: published Snapshot identity changed')
    }
    verifyPagedSnapshotManifest(manifest, this.source.signingKeys.publicKeySpkiBase64(manifest.authorDeviceId))
  }

  /** 只对真正传输的域检查历史凭据；重发时复用已验证的同根同修订索引。 */
  select(input: PageScope): SyncPagedSnapshotManifest {
    return this.publishable(this.manifest(input.snapshotBundleId), input.selectedLanes)
  }

  /** 最新头与按 ID 重发共用同一收窄、字节和配置证据。 */
  private publishable(original: SyncPagedSnapshotManifest, selected?: ReadonlySet<string>): SyncPagedSnapshotManifest {
    const full = !selected || (selected.size === original.lanes.length && original.lanes.every(lane => selected.has(lane.replicationLaneId)))
    const manifest = full ? original : this.narrow(original, selected)
    this.store.verifyAndPublish(manifest, Date.now())
    this.configs.check(this.store, manifest)
    return manifest
  }

  /** 调用方先完成策略和空间检查，再按签名索引定位页面，损坏页不可作为成功响应。 */
  page(input: { snapshotBundleId: string; lane: string; pageIndex: number }, authorize?: (manifest: SyncPagedSnapshotManifest) => void) {
    const manifest = this.manifest(input.snapshotBundleId)
    authorize?.(manifest)
    this.publishable(manifest)
    const descriptor = manifest.lanes.find(lane => lane.replicationLaneId === input.lane)
    if (!descriptor || !Number.isSafeInteger(input.pageIndex) || input.pageIndex < 0 || input.pageIndex >= descriptor.pageHashes.length) {
      throw new Error('SNAPSHOT_CORRUPTED: requested page is outside the published manifest')
    }
    return { replicationLaneId: input.lane, pageIndex: input.pageIndex,
      bytesBase64: this.store.readPage(input.snapshotBundleId, input.lane, input.pageIndex).toString('base64') }
  }

  /** 复制器按页提交数据与断点，恢复时必须保留已签名的精确字节与原始来源。 */
  private narrow(manifest: SyncPagedSnapshotManifest, selected: ReadonlySet<string>): SyncPagedSnapshotManifest {
    requireExportScope(manifest, selected)
    const unsigned = { ...manifest, ...narrowedIdentity(manifest, selected),
      lanes: manifest.lanes.filter(lane => selected.has(lane.replicationLaneId)),
      coverage: Object.fromEntries(Object.entries(manifest.coverage).filter(([lane]) => selected.has(lane))),
      rootHash: '', authorSignature: '' }
    const rooted = { ...unsigned, rootHash: pagedSnapshotRoot(unsigned) }
    const existing = this.store.find(rooted.snapshotBundleId)
    const { signingKeys } = this.source
    const signed = reuseSignedScope({ rooted, existing, publicKey: id => signingKeys.publicKeySpkiBase64(id) })
    if (signed && existing?.state === 'VERIFIED') return signed
    const scoped = signed ?? { ...rooted, authorSignature: signingKeys.signBase64(manifest.authorDeviceId, pagedSnapshotSigningMaterial(rooted)) }
    this.store.copyScope({ sourceBundleId: manifest.snapshotBundleId, manifest: scoped, now: Date.now() })
    return scoped
  }
}
