import type { SyncAuthProtocolObject, SyncSnapshotBundleWire } from '../../shared/sync-protocol'
import { snapshotTracePhase } from './sync-snapshot-trace'
import type { SyncPagedSnapshotManifest } from '../../shared/sync-paged-snapshot'
import { verifyPagedSnapshotManifest } from './sync-paged-snapshot-wire'
import { requirePagedEntityGraph } from './sync-paged-entity-graph'
import { SNAPSHOT_PUBLICATION_ATTEMPTS, snapshotRevisionConflict, snapshotNeedsStableInput } from './sync-snapshot-revalidation'
import { verifyPagedOperationEvidence } from './sync-paged-operation-evidence'
import { canonicalJson } from './sync-operation-canonicalizer'
import { activeSnapshotAuthor, requireLedger, requireStabilityProof } from './sync-snapshot-install-auth'
import { SnapshotCorruptedError, SyncRebaseUnsafeError, type InstallRepositories, type PagedSource } from './sync-snapshot-install-model'

/** 正式分页路径复用 R10 授权、验签和回滚协调器。 */
export function operationEvidence({ database, state, runtime, apply }: InstallRepositories) {
  if (!apply) throw new Error('REBASE_UNSAFE: paged operation evidence service is unavailable')
  return { database, runtime, state, apply }
}

/** 只读取已发布的 AUTH 记录，不把当前快照本身当作授权来源。 */
function* ledgerObjects({ manifest, store }: PagedSource): Generator<SyncAuthProtocolObject> {
  for (const record of store.records({ snapshotBundleId: manifest.snapshotBundleId, lane: 'AUTH', kind: 'AUTH_OBJECT' })) {
    yield record.value as unknown as SyncAuthProtocolObject
  }
}

/** 证明仅在同一安装器内复用，发布时必须再次比较权限与派生索引修订。 */
export class PagedInstallProof {
  private readonly pagedProofs = new Map<string, string>()
  constructor(private readonly deps: InstallRepositories) {}

  /** Recovery 仅能重签已经过普通安装边界验证的完整记录，校验本身不改变业务表。 */
  verifyPaged(input: PagedSource): void {
    if (this.deps.database.isTransaction) throw new Error('Snapshot full verification cannot inherit business transaction')
    for (let attempt = 0; attempt < SNAPSHOT_PUBLICATION_ATTEMPTS; attempt++) {
      try { this.preparePagedProof(input); return }
      catch (error) {
        // 只对修订竞争重准备，签名、权限或 SQL 错误原样传播。
        if (!snapshotRevisionConflict(error)) throw error
      }
    }
    snapshotNeedsStableInput()
  }

  /** 作者和全部来源证明必须落在同一次权威修订中，不能缓存旧授权。 */
  private preparePagedProof(input: PagedSource): void {
    const { manifest, store } = input
    this.verifyPagedAuthor(manifest)
    const staged = store.find(manifest.snapshotBundleId)
    if (staged?.state !== 'VERIFIED' || staged.manifestJson !== canonicalJson(JSON.stringify(manifest))) {
      throw new SnapshotCorruptedError('Paged Snapshot has no matching verified durable pages')
    }
    const bundle: SyncSnapshotBundleWire = { ...manifest, shards: [], authorSignature: manifest.authorSignature }
    requireStabilityProof(this.deps.runtime, bundle)
    // 授权或 actor 隔离变化都会失效；只有页/索引与当前权威证明同时不变才复用。
    const proof = this.pagedProof(input)
    if (store.reusable(manifest) && this.pagedProofs.get(manifest.snapshotBundleId) === proof) return
    this.pagedProofs.delete(manifest.snapshotBundleId)
    store.verifyAndPublish(manifest, Date.now())
    const prepared = this.pagedProof(input)
    this.verifyPagedAuthor(manifest)
    requireStabilityProof(this.deps.runtime, bundle)
    snapshotTracePhase('validate.entity-graph', () => requirePagedEntityGraph(input.store, input.manifest.snapshotBundleId))
    snapshotTracePhase('validate.auth', () => requireLedger(this.deps.runtime, manifest.syncSpaceId, ledgerObjects(input)))
    snapshotTracePhase('validate.sources', () => verifyPagedOperationEvidence(operationEvidence(this.deps), { manifest, store }))
    if (this.pagedProof(input) !== prepared) throw new Error('REVALIDATION_REQUIRED: Snapshot authority or index changed during evidence preparation')
    this.pagedProofs.set(manifest.snapshotBundleId, prepared)
  }

  /** 权威修订与派生索引修订均由 SQL 触发器维护，最终发布读取固定大小的标量。 */
  private pagedProof(input: PagedSource): string {
    const revision = this.deps.database.prepare('SELECT revision FROM sync_snapshot_authority_revision WHERE space=?').get(input.manifest.syncSpaceId)
    return `${input.manifest.rootHash}:${Number(revision?.revision ?? 0)}:${input.store.derivedRevision(input.manifest.snapshotBundleId)}`
  }

  /** 最终事务只能比较已有证明；失效向外暴露，不在事务内扫描图、授权或字段。 */
  requirePagedPublicationProof(input: PagedSource): void {
    if (!input.store.reusable(input.manifest) || this.pagedProofs.get(input.manifest.snapshotBundleId) !== this.pagedProof(input)) {
      throw new Error('REVALIDATION_REQUIRED: Snapshot changed before publication')
    }
  }

  /** 网络收页之前只验证作者和签名承诺，接收页面不会授予新权限。 */
  verifyPagedAuthor(manifest: SyncPagedSnapshotManifest): void {
    const author = activeSnapshotAuthor(this.deps, manifest.syncSpaceId, manifest.authorDeviceId)
    if (!author) {
      throw new SyncRebaseUnsafeError('REBASE_UNSAFE: paged Snapshot author has no active grant')
    }
    verifyPagedSnapshotManifest(manifest, author.publicKeySpkiBase64)
  }
}
