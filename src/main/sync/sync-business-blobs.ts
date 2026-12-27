import type { DatabaseSync } from 'node:sqlite'
import type { SyncBlobManifest } from '../../shared/sync-protocol'
import type { SyncOperationRecord } from '../../shared/sync-runtime'
import { isHistoryBody } from './sync-snapshot-bodies'
import type { DesktopAiHistoryApplier } from './desktop-ai-history-applier'
import type { DesktopSyncLocalEvictionService } from './sync-alias-protocol'
import { PendingArticleBody, SyncApplyDeferredError } from './sync-apply-coordinator'
import { syncPayloadBlobRefs, SYNC_ARTICLE_FULL_CONTENT_FIELD as CONTENT,
  SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND as BODY } from './sync-blob-payload'
import type { DesktopSyncBlobStateService, SyncBlobReferenceRecord as Owner } from './sync-blob-state'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { ChangeIdentity } from './sync-local-mutation'
import type { BusinessIdentity, Target } from './sync-business-identity'
import type { Changes } from './sync-business-payload'
import type { BusinessHistory } from './sync-business-history'
import type { SyncFieldVersionRecord } from './sync-state-repository'
import type { FieldPatch } from './sync-business-registers'

export type AiProjection = Pick<DesktopAiHistoryApplier, 'owns' | 'bodies' | 'apply'>
interface Storage {
  readonly history: Pick<BusinessHistory, 'acceptsBody'>
  readonly files?: Pick<DesktopSyncLocalBlobStore, 'putVerified' | 'readVerified'>
  readonly blobs: Pick<DesktopSyncBlobStateService, 'articleOwners' | 'isCurrentReference' |
    'manifest' | 'registerManifest' | 'replaceOwnerReference' | 'markMissing' | 'markReadyVerified'>
  readonly eviction: Pick<DesktopSyncLocalEvictionService, 'isEvicted'>
  readonly ai?: AiProjection
}

interface Attachment extends Target {
  readonly space: string
  readonly id: string
  readonly generation: number
  readonly hash: string
}

/** 正文持有者与本机驱逐策略由同一处判断；AI 附件交还原有的业务投影实现。 */
export class BusinessBlobs {
  constructor(private readonly db: DatabaseSync, private readonly identity: BusinessIdentity,
    private readonly storage: Storage) {}

  /** 允许延后下载的附件仍由 AI_HISTORY 声明，阅读库正文不借用该策略。 */
  canApplyWithoutBlob(type: string, kind: string): boolean {
    const { ai } = this.storage
    return ai?.owns(type) === true && isHistoryBody(type, kind)
  }

  /** 重新接收正文操作不能取消本机驱逐决定。 */
  shouldFetchBlob(space: string, owner: Owner): boolean {
    return owner.ownerEntityType !== 'article' || owner.referenceKind !== BODY ||
      !this.evicted(space, owner.ownerEntitySyncId, owner.ownerEntityGeneration)
  }

  /** 补件要求现有同代映射；首次接收可能在创建业务行之前。 */
  shouldRefillReferencedBlob(space: string, owner: Owner): boolean {
    const { ownerEntityType, referenceKind } = owner
    if (ownerEntityType !== 'article' || referenceKind !== BODY) return this.canApplyWithoutBlob(ownerEntityType, referenceKind)
    return this.shouldFetchBlob(space, owner) && this.identity.aliases.resolveMapping(articleIdentity(space, owner)) != null
  }

  /** 传输过程中持有者可能已变化。过期引用只留已验证字节，不回写现有业务行。 */
  persist(space: string, owner: Owner, input: { manifest: SyncBlobManifest; bytes: Uint8Array; refill: boolean }): void {
    const { ownerEntityType: type, ownerEntitySyncId: id, ownerEntityGeneration: generation, referenceKind: kind } = owner
    const { manifest: { hash }, bytes, refill } = input
    const { blobs, files, ai } = this.storage
    const stale = refill && !blobs.isCurrentReference(space, { ...owner, hash })
    if (stale || type === 'article') {
      if (!files) throw new SyncApplyDeferredError('Local Blob store is unavailable')
      files.putVerified(hash, bytes)
      if (!stale && refill && kind === BODY) this.refill(space, owner, hash)
      return
    }
    if (!ai?.owns(type)) throw new SyncApplyDeferredError('No Blob materializer for entity type ' + type)
    ai.bodies.persistFetchedBlob({ space, type, id, generation, kind, hash }, bytes)
  }

  /** 文件已验证，但仍要在写入前重新检查业务归属。 */
  private refill(space: string, owner: Owner, hash: string): void {
    if (!this.currentBody(space, owner)) return
    const identity = articleIdentity(space, owner)
    const mapping = this.identity.aliases.resolveMapping(identity)
    if (!mapping) throw new SyncApplyDeferredError('Missing Article mapping for Blob refill')
    this.materializeSnapshot({ space, id: identity.syncId, generation: identity.generation,
      account: this.identity.account(space), localId: mapping.localId, hash })
  }

  /** 保留每次到达的清单。当前操作遮蔽旧胜者后，早先的并发败者也可能成为新胜者。 */
  apply(op: SyncOperationRecord, target: Target, input: { payload: Changes; changes: Changes; patch: FieldPatch }): void {
    const ref = this.reference(input.payload, input.changes[CONTENT])
    const { blobs, files } = this.storage
    const logical = input.patch.logical.get(CONTENT)!
    const winner = input.patch.versions.get(CONTENT)!
    const hash = JSON.parse(winner.valueJson) as string
    const owned = JSON.parse(logical.valueJson) as string
    // 引用归逻辑寄存器，业务正文由组件胜者决定；未被选中的清单不能冒充已验证正文。
    blobs.registerManifest(ref.manifest, 'BLOB_MISSING')
    if (owned !== hash) this.manifest(logical, owned)
    const manifest = this.manifest(winner, hash)
    blobs.replaceOwnerReference(op.syncSpaceId, {
      replicationLaneId: op.replicationLaneId, ownerEntityType: 'article', ownerEntitySyncId: op.entitySyncId,
      ownerEntityGeneration: op.entityGeneration, referenceKind: BODY, hash: owned
    })
    if (this.evicted(op.syncSpaceId, winner.entitySyncId, op.entityGeneration)) return
    const bytes = files?.readVerified(hash)
    if (!bytes || bytes.byteLength !== manifest.totalBytes) throw this.missing(target, winner, manifest)
    this.write(target, hash, bytes)
  }

  /** 本机对实际文章或其引用身份的驱逐均有效，不能经另一个别名绕开。 */
  private evicted(space: string, id: string, generation: number): boolean {
    const { eviction } = this.storage
    const identity: ChangeIdentity = { syncSpaceId: space, entityType: 'article', syncId: id, generation }
    if (eviction.isEvicted(identity, BODY)) return true
    const mapping = this.identity.aliases.resolveMapping(identity)
    return !!mapping && mapping.syncId !== id && eviction.isEvicted(mapping, BODY)
  }

  /** 老库中并发败者可能只剩原日志，按真实来源取回同字段、同哈希的清单。 */
  private manifest(version: SyncFieldVersionRecord, hash: string): SyncBlobManifest {
    const manifest = this.storage.blobs.manifest(hash)
    if (manifest) return manifest
    const row = this.db.prepare(`SELECT payload_json FROM sync_operation_log WHERE operation_id=? AND sync_space_id=?
      AND entity_type='article' AND entity_sync_id=? AND entity_generation=?`)
      .get(version.sourceOperationId, version.syncSpaceId, version.entitySyncId, version.entityGeneration)
    if (!row) throw new SyncApplyDeferredError('BLOB_MISSING:' + hash)
    const ref = this.reference(JSON.parse(String(row.payload_json)), hash)
    this.storage.blobs.registerManifest(ref.manifest, 'BLOB_MISSING')
    return ref.manifest
  }

  /** C 的观察向量可能让历史 B 重新胜出。只预约 B 的真实清单，原作者的 C 仍由 Inbox 持久保留。 */
  private missing(target: Target, winner: SyncFieldVersionRecord, manifest: SyncBlobManifest): PendingArticleBody {
    const reference = {
      replicationLaneId: 'ARTICLE_STATE', ownerEntityType: 'article', ownerEntitySyncId: winner.entitySyncId,
      ownerEntityGeneration: winner.entityGeneration, referenceKind: BODY, hash: manifest.hash
    }
    return new PendingArticleBody({ manifest, references: [reference] }, () => {
      // 此处业务保存点已回滚，仍持有外层写锁。仅隐藏旧正文；重新投影成功才提交字段及持有者。
      this.storage.blobs.registerManifest(manifest, 'BLOB_MISSING')
      this.storage.blobs.markMissing(manifest.hash)
      this.db.prepare('UPDATE articles SET full_content_html=NULL WHERE id=? AND account_id=? AND full_content_html IS NOT NULL')
        .run(target.localId, target.account)
    })
  }

  /** 异步回填不能让仍持有独立引用的败选别名覆盖同一物理行。 */
  private currentBody(space: string, owner: Owner): boolean {
    if (this.evicted(space, owner.ownerEntitySyncId, owner.ownerEntityGeneration)) return false
    return this.storage.history.acceptsBody({ syncSpaceId: space, entityType: 'article',
      entitySyncId: owner.ownerEntitySyncId, entityGeneration: owner.ownerEntityGeneration }, CONTENT, owner.hash)
  }

  /** 正文必须和作者签名的 Blob 清单指向同一份字节。 */
  private reference(payload: Changes, value: unknown) {
    const ref = syncPayloadBlobRefs(payload).find(item => item.field === CONTENT && item.referenceKind === BODY)
    if (!ref) throw new SyncApplyDeferredError('Article full-content operation has no Blob reference')
    const hash = value
    if (typeof hash !== 'string' || !hash) throw new SyncApplyDeferredError('Article full-content operation has no Blob hash')
    if (ref.manifest.hash !== hash) throw new Error('Article full-content field hash does not match Blob manifest')
    return ref
  }

  /** 快照允许先写元数据并保留缺件状态，普通增量不能据此把缺失正文标为成功。 */
  materializeSnapshot(item: Attachment): void {
    if (this.evicted(item.space, item.id, item.generation)) return
    const bytes = this.storage.files?.readVerified(item.hash)
    if (!bytes) {
      this.storage.blobs.markMissing(item.hash)
      return
    }
    this.write(item, item.hash, bytes)
  }

  /** 已校验文件须实际写入当前账户才完成物化。 */
  private write(target: Target, hash: string, bytes: Uint8Array): void {
    const result = this.db.prepare('UPDATE articles SET full_content_html=?,updated_at=? WHERE id=? AND account_id=?')
      .run(Buffer.from(bytes).toString('utf8'), Date.now(), target.localId, target.account)
    if (!result.changes) throw new SyncApplyDeferredError('Missing article row')
    this.storage.blobs.markReadyVerified(hash, bytes.byteLength)
  }

  /** 文件校验在锁外完成，写事务内重新检查仍有效的所有持有者和当前账户。 */
  materializeArticleBlobOwnersFromLocal(space: string, manifest: SyncBlobManifest, write: (work: () => void) => void): void {
    const bytes = this.storage.files?.readVerified(manifest.hash)
    if (!bytes || bytes.byteLength !== manifest.totalBytes) {
      throw new Error('SNAPSHOT_BODY_CORRUPTED: verified article file is missing or changed: ' + manifest.hash)
    }
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    write(() => {
      const account = this.identity.account(space)
      const current = this.db.prepare('SELECT full_content_html FROM articles WHERE id=? AND account_id=?')
      const update = this.db.prepare('UPDATE articles SET full_content_html=?,updated_at=? WHERE id=? AND account_id=?')
      for (const owner of this.storage.blobs.articleOwners(space, manifest.hash)) {
        if (!this.currentBody(space, owner)) continue
        const mapping = this.identity.aliases.resolveMapping(articleIdentity(space, owner))
        if (!mapping) throw new SyncApplyDeferredError('Missing Article mapping for Blob refill')
        const article = current.get(mapping.localId, account)
        if (!article) throw new SyncApplyDeferredError('Missing current Article for Blob refill')
        if (article.full_content_html === content) continue
        update.run(content, Date.now(), mapping.localId, account)
        if (current.get(mapping.localId, account)?.full_content_html !== content) {
          throw new Error('SNAPSHOT_BODY_WRITE_MISMATCH: ' + owner.ownerEntitySyncId)
        }
      }
    })
  }
}

/** 正文引用指向原始签名身份，不能提前改成当前物理行的别名。 */
function articleIdentity(syncSpaceId: string, owner: Owner): ChangeIdentity {
  return { syncSpaceId, entityType: 'article', syncId: owner.ownerEntitySyncId, generation: owner.ownerEntityGeneration }
}
