import type { DatabaseSync } from 'node:sqlite'
import type { SyncEntityType, SyncIdentityMappingRecord } from '../../shared/sync-identity'
import type { SyncMutationType, SyncWritableActorContext } from '../../shared/sync-runtime'
import { CURRENT_ACCOUNT_SETTING_KEY, DEFAULT_LOCAL_ACCOUNT_ID } from '../database/migrations'
import { adoptUuidOrNull, newSyncId } from './sync-canonical-identity'
import { syncPayloadBlobRefs } from './sync-blob-payload'
import { DesktopSyncBlobStateService } from './sync-blob-state'
import { SyncIdentityRepository } from './sync-identity-repository'
import { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import { DesktopSyncOutboxAllocator } from './sync-outbox-allocator'
import { DesktopSyncRuntimeCoordinator, SyncActorRollbackDetectedError } from './sync-runtime-coordinator'
import { SyncRuntimeRepository } from './sync-runtime-repository'
import { SyncStateRepository } from './sync-state-repository'
import { SyncVersionToken } from './sync-version-token'
import { operationId } from './sync-operation-canonicalizer'

export interface LlmSyncMutationCapture {
  capture<T>(
    entityType: SyncEntityType,
    localId: string,
    mutationType: SyncMutationType,
    payloadJson: string,
    mutate: () => T
  ): T

  captureMany<T>(drafts: readonly LlmSyncMutationDraft[], mutate: () => T): T
}

export interface LlmSyncMutationDraft {
  entityType: SyncEntityType
  localId: string
  mutationType: SyncMutationType
  payloadJson: string
}

/** Desktop single-SQLite AI_HISTORY mutation + Outbox transaction boundary. */
export class DesktopLlmSyncMutationCapture implements LlmSyncMutationCapture {
  private readonly identities: SyncIdentityRepository
  private readonly blobs: DesktopSyncBlobStateService
  private readonly state: SyncStateRepository

  constructor(
    private readonly database: DatabaseSync,
    private readonly runtime: SyncRuntimeRepository,
    private readonly coordinator: DesktopSyncRuntimeCoordinator,
    private readonly allocator: DesktopSyncOutboxAllocator,
    private readonly localBlobStore?: DesktopSyncLocalBlobStore
  ) {
    this.identities = new SyncIdentityRepository(database)
    this.blobs = new DesktopSyncBlobStateService(database)
    this.state = new SyncStateRepository(database)
  }

  capture<T>(
    entityType: SyncEntityType,
    localId: string,
    mutationType: SyncMutationType,
    payloadJson: string,
    mutate: () => T
  ): T {
    return this.captureMany([{ entityType, localId, mutationType, payloadJson }], mutate)
  }

  /** 同库原子保存聊天变更、Outbox 与关系删除见证。 */
  captureMany<T>(drafts: readonly LlmSyncMutationDraft[], mutate: () => T): T {
    // 未绑定空间也要保证替换附加文章、终态引用等多行变更原子提交。
    if (drafts.length === 0) return this.runtime.writeTransaction(mutate)
    const accountId = this.currentAccountId()
    const context = this.coordinator.currentWritableContext(accountId)
    if (!context) return this.runtime.writeTransaction(mutate)

    // 先创建全部身份，让同批引用可以解析尚未落地的父实体。
    const attempt = (actor: SyncWritableActorContext): T => this.runtime.writeTransaction(() => {
      const owners = drafts.map((draft) => ({ draft, mapping: this.ensureMapping(actor.syncSpaceId, draft) }))
      for (const { draft, mapping } of owners) this.captureDraft(actor, draft, mapping)
      return mutate()
    })

    try {
      return attempt(context)
    } catch (error) {
      // 仅回滚见证失配时轮换作者，业务或存储错误交由外层事务处理。
      if (!(error instanceof SyncActorRollbackDetectedError)) throw error
      return attempt(this.coordinator.rotateActor(accountId, 'ai-history-outbox-witness-mismatch'))
    }
  }

  /** 批内保留实际身份，分配 Outbox 时无需逐条再查映射。 */
  private ensureMapping(syncSpaceId: string, draft: LlmSyncMutationDraft): SyncIdentityMappingRecord {
    const { entityType, localId } = draft
    const existing = this.identities.findByLocalId(syncSpaceId, entityType, localId)
    if (existing) return existing
    const now = Date.now()
    const mapping = {
      syncSpaceId, entityType, localId, syncId: adoptUuidOrNull(localId) ?? newSyncId(),
      canonicalKey: null, generation: 0, createdAt: now, updatedAt: now
    }
    this.identities.insertMapping(mapping)
    return mapping
  }

  /** 捕获单条变更；RELATION_SET 只在确认旧代已删除后升级代次。 */
  private captureDraft(
    context: SyncWritableActorContext,
    draft: LlmSyncMutationDraft,
    owner: SyncIdentityMappingRecord
  ): void {
    const mapping = draft.mutationType === 'RELATION_SET' ? this.reviveRelationMapping(owner) : owner
    const payloadJson = draft.mutationType === 'GLOBAL_DELETE'
      ? JSON.stringify({ deleted: true })
      : resolveLlmSyncPayloadReferences(this.identities, context.syncSpaceId, draft.payloadJson)
    this.captureBlobReferences(mapping, payloadJson)
    const outbox = this.allocator.allocate(context, 'AI_HISTORY', {
      entityType: draft.entityType,
      entitySyncId: mapping.syncId,
      entityGeneration: mapping.generation,
      mutationType: draft.mutationType,
      payloadJson
    })
    if (draft.mutationType === 'GLOBAL_DELETE') this.recordLocalTombstone(outbox, mapping)
  }

  /** 在本地 Outbox 提交前核对正文 Blob，并登记其当前代次所有权。 */
  private captureBlobReferences(mapping: SyncIdentityMappingRecord, payloadJson: string): void {
    const refs = syncPayloadBlobRefs(payloadJson)
    if (refs.length > 0 && !this.localBlobStore) {
      throw new Error('Blob-backed AI_HISTORY mutation requires a local Blob store')
    }
    for (const ref of refs) {
      const bytes = this.localBlobStore!.readVerified(ref.manifest.hash)
      if (!bytes || bytes.byteLength !== ref.manifest.totalBytes) {
        throw new Error(`Local Blob ${ref.manifest.hash} is missing or does not match its manifest`)
      }
      this.blobs.registerManifest(ref.manifest, 'READY')
      this.blobs.replaceOwnerReference(mapping.syncSpaceId, {
        replicationLaneId: 'AI_HISTORY', ownerEntityType: mapping.entityType, ownerEntitySyncId: mapping.syncId,
        ownerEntityGeneration: mapping.generation, referenceKind: ref.referenceKind, hash: ref.manifest.hash
      })
    }
  }

  /** 旧客户端离线删除可能只留在 Outbox；与墓碑取最高删除代次，不能重复提升仍存活的关系。 */
  private reviveRelationMapping(mapping: SyncIdentityMappingRecord): SyncIdentityMappingRecord {
    const { syncSpaceId, entityType, syncId } = mapping
    const row = this.database.prepare(`
      SELECT MAX(generation) AS deleted FROM (
        SELECT generation FROM sync_entity_tombstone
        WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=?
        UNION ALL
        SELECT entity_generation FROM sync_outbox
        WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? AND mutation_type='GLOBAL_DELETE'
      )
    `).get(syncSpaceId, entityType, syncId, syncSpaceId, entityType, syncId) as { deleted: number | null }
    if (row.deleted === null || row.deleted < mapping.generation) return mapping
    const revived = { ...mapping, generation: row.deleted + 1, updatedAt: Date.now() }
    this.identities.updateMappings([revived])
    return revived
  }

  /** 本地删除与 Outbox 共事务移除正文归属、留存墓碑，防止旧代操作重建已删除实体。 */
  private recordLocalTombstone(
    outbox: ReturnType<DesktopSyncOutboxAllocator['allocate']>,
    mapping: SyncIdentityMappingRecord
  ): void {
    this.blobs.removeOwnerReferences(outbox.syncSpaceId, {
      replicationLaneId: 'AI_HISTORY', ownerEntityType: mapping.entityType, ownerEntitySyncId: mapping.syncId,
      ownerEntityGeneration: mapping.generation
    })
    this.state.recordTombstone({
      syncSpaceId: outbox.syncSpaceId, entityType: mapping.entityType, entitySyncId: mapping.syncId,
      generation: mapping.generation,
      versionToken: SyncVersionToken.operation(outbox.actorIncarnationId, outbox.replicationLaneId, outbox.sequence),
      deletedAt: outbox.createdAt,
      sourceOperationId: operationId(outbox.syncSpaceId, outbox.actorIncarnationId, outbox.replicationLaneId, outbox.sequence)
    })
  }

  /** 读取当前本地账号，用于选择写入空间。 */
  private currentAccountId(): number {
    const row = this.database.prepare('SELECT value FROM app_settings WHERE key=?')
      .get(CURRENT_ACCOUNT_SETTING_KEY) as { value?: string } | undefined
    const value = Number(row?.value ?? DEFAULT_LOCAL_ACCOUNT_ID)
    return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_LOCAL_ACCOUNT_ID
  }

}

/** 递归将本地关系端点换为同步身份，根实体身份由操作头携带。 */
export function resolveLlmSyncPayloadReferences(
  identities: SyncIdentityRepository,
  syncSpaceId: string,
  payloadJson: string
): string {
  const root = JSON.parse(payloadJson) as unknown
  const resolve = (value: unknown, isRoot = false): unknown => {
    if (Array.isArray(value)) return value.map((item) => resolve(item))
    if (!value || typeof value !== 'object') return value
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isRoot && key === 'id') continue
      const entityType = localReferenceType(key)
      if (entityType && typeof child === 'string') {
        const mapping = identities.findByLocalId(syncSpaceId, entityType, child)
        if (!mapping) throw new Error(`Missing ${entityType} Sync ID for local reference ${child}`)
        result[syncReferenceKey(key)] = mapping.syncId
      } else {
        result[key] = resolve(child)
      }
    }
    return result
  }
  return JSON.stringify(resolve(root, true))
}

function localReferenceType(key: string): SyncEntityType | null {
  switch (key) {
    case 'conversationLocalId': return 'conversation'
    case 'assistantMessageLocalId': return 'message'
    case 'contextRefLocalId': return 'context_ref'
    case 'evidenceBlockLocalId': return 'evidence_block'
    case 'annotationLocalId': return 'citation_annotation'
    case 'citationRefLocalId': return 'citation_ref'
    case 'articleLocalId': return 'article'
    case 'toolCallLocalId': return 'tool_call'
    default: return null
  }
}

function syncReferenceKey(localKey: string): string {
  return localKey.replace(/LocalId$/, 'SyncId')
}
