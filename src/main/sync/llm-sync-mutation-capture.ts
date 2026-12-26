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
    if (drafts.length === 0) return mutate()
    const accountId = this.currentAccountId()
    let context = this.coordinator.currentWritableContext(accountId)
    if (!context) return mutate()

    const attempt = (): T => this.runtime.transaction(() => {
      this.ensureDraftMappings(context!, drafts)
      for (const draft of drafts) this.captureDraft(context!, draft)
      return mutate()
    })

    try {
      return attempt()
    } catch (error) {
      if (!(error instanceof SyncActorRollbackDetectedError)) throw error
      context = this.coordinator.rotateActor(accountId, 'ai-history-outbox-witness-mismatch')
      return attempt()
    }
  }

  /** 先建齐批内身份，后续 payload 引用才能解析同批新实体。 */
  private ensureDraftMappings(context: SyncWritableActorContext, drafts: readonly LlmSyncMutationDraft[]): void {
    for (const draft of drafts) {
      if (this.identities.findByLocalId(context.syncSpaceId, draft.entityType, draft.localId)) continue
      const now = Date.now()
      this.identities.insertMapping({
        syncSpaceId: context.syncSpaceId,
        entityType: draft.entityType,
        localId: draft.localId,
        syncId: adoptUuidOrNull(draft.localId) ?? newSyncId(),
        canonicalKey: null,
        generation: 0,
        createdAt: now,
        updatedAt: now
      })
    }
  }

  /** 捕获单条变更；RELATION_SET 只在确认旧代已删除后升级代次。 */
  private captureDraft(
    context: SyncWritableActorContext,
    draft: LlmSyncMutationDraft
  ): void {
    let mapping = this.identities.findByLocalId(context.syncSpaceId, draft.entityType, draft.localId)
    if (!mapping) throw new Error(`Missing identity mapping for ${draft.entityType}/${draft.localId}`)
    if (draft.mutationType === 'RELATION_SET') mapping = this.reviveRelationMapping(context.syncSpaceId, mapping)
    const payloadJson = draft.mutationType === 'GLOBAL_DELETE'
      ? JSON.stringify({ deleted: true })
      : resolveLlmSyncPayloadReferences(this.identities, context.syncSpaceId, draft.payloadJson)
    this.captureBlobReferences({ syncSpaceId: context.syncSpaceId, draft, mapping, payloadJson })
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
  private captureBlobReferences(input: {
    syncSpaceId: string
    draft: LlmSyncMutationDraft
    mapping: SyncIdentityMappingRecord
    payloadJson: string
  }): void {
    const refs = syncPayloadBlobRefs(input.payloadJson)
    if (refs.length > 0 && !this.localBlobStore) {
      throw new Error('Blob-backed AI_HISTORY mutation requires a local Blob store')
    }
    for (const ref of refs) {
      const bytes = this.localBlobStore!.readVerified(ref.manifest.hash)
      if (!bytes || bytes.byteLength !== ref.manifest.totalBytes) {
        throw new Error(`Local Blob ${ref.manifest.hash} is missing or does not match its manifest`)
      }
      this.blobs.registerManifest(ref.manifest, 'READY')
      this.blobs.replaceOwnerReference(
        input.syncSpaceId,
        'AI_HISTORY',
        input.draft.entityType,
        input.mapping.syncId,
        input.mapping.generation,
        ref.referenceKind,
        ref.manifest.hash
      )
    }
  }

  /** tombstone 不撤销；新关系代次必须严格高于已删除代次。 */
  private reviveRelationMapping(syncSpaceId: string, mapping: SyncIdentityMappingRecord): SyncIdentityMappingRecord {
    if (mapping.entityType !== 'conversation_article' && mapping.entityType !== 'citation_annotation_ref') return mapping
    const tombstone = this.database.prepare(`
      SELECT generation FROM sync_entity_tombstone
      WHERE sync_space_id=? AND entity_type=? AND entity_sync_id=? LIMIT 1
    `).get(syncSpaceId, mapping.entityType, mapping.syncId) as { generation: number } | undefined
    if (!tombstone || tombstone.generation < mapping.generation) return mapping
    const revived = { ...mapping, generation: tombstone.generation + 1, updatedAt: Date.now() }
    this.identities.updateMappings([revived])
    return revived
  }

  /** 本地关系删除与其 Outbox 共事务留存墓碑，供后续显式重建升代。 */
  private recordLocalTombstone(
    outbox: ReturnType<DesktopSyncOutboxAllocator['allocate']>,
    mapping: SyncIdentityMappingRecord
  ): void {
    this.blobs.removeOwnerReferences(outbox.syncSpaceId, 'AI_HISTORY', mapping.entityType, mapping.syncId, mapping.generation)
    this.state.recordTombstone(
      outbox.syncSpaceId,
      mapping.entityType,
      mapping.syncId,
      mapping.generation,
      SyncVersionToken.operation(outbox.actorIncarnationId, outbox.replicationLaneId, outbox.sequence),
      outbox.createdAt,
      operationId(outbox.syncSpaceId, outbox.actorIncarnationId, outbox.replicationLaneId, outbox.sequence)
    )
  }

  private currentAccountId(): number {
    const row = this.database.prepare('SELECT value FROM app_settings WHERE key=?')
      .get(CURRENT_ACCOUNT_SETTING_KEY) as { value?: string } | undefined
    const value = Number(row?.value ?? DEFAULT_LOCAL_ACCOUNT_ID)
    return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_LOCAL_ACCOUNT_ID
  }

}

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
