import type { SyncEntityType } from '../../shared/sync-identity'
import { SYNC_REPLICATION_LANES, type SyncReplicationLane } from '../../shared/sync-runtime'
import type { GenesisFieldVersionSnapshot } from './sync-genesis-field-capture'
import type { DesktopGenesisCut } from './sync-runtime-coordinator'
import type { SyncRuntimeRepository } from './sync-runtime-repository'
import type { DesktopSyncLocalBlobStore } from './sync-local-blob-store'
import type { DesktopSyncDeviceSigningKeyStore } from './sync-device-signing-key-store'
import type { GenesisConfigs } from './genesis-identity-backfill-service'
import { canonicalJson, sha256Hex } from './sync-operation-canonicalizer'

export interface GenesisSource extends GenesisConfigs {
  readonly runtime: SyncRuntimeRepository
  readonly localBlobStore?: DesktopSyncLocalBlobStore
}

export interface GenesisAuthor {
  readonly runtime: SyncRuntimeRepository
  readonly signingKeys: DesktopSyncDeviceSigningKeyStore
}

export interface GenesisInput {
  readonly localAccountId: number
  readonly syncSpaceId?: string
  readonly genesisSessionId?: string
  readonly now?: number
}

export interface FixedGenesis {
  readonly account: number
  readonly cut: DesktopGenesisCut
  readonly bundleId: string
  readonly now: number
}

export interface DesktopGenesisCutoverResult {
  syncSpaceId: string
  genesisSessionId: string
  genesisBaselineId: string
  crossDbCutId: string
  snapshotBundleId: string
  capturedAt: number
  tailOperationsBuilt: number
}

export interface GenesisEntity {
  entityType: string
  entitySyncId: string
  generation: number
  fields: Record<string, unknown>
}

export interface SnapshotTombstoneRow {
  entityType: string
  entitySyncId: string
  generation: number
  versionToken: string
  deletedAt: number
}

export interface LanePayload {
  entities: GenesisEntity[]
  fieldVersions: GenesisFieldVersionSnapshot[]
}

/** 捕获、恢复及分片编码共同使用域所属的删除范围。 */
export function snapshotEntityTypesForLane(lane: SyncReplicationLane): readonly SyncEntityType[] {
  switch (lane) {
    case 'CORE_META':
      return ['alias_edge']
    case 'LIBRARY':
      return ['group', 'feed']
    case 'ARTICLE_STATE':
      return ['article']
    case 'CONFIG':
      return ['filter_rule', 'website_rule', 'json_rule', 'rsshub_settings', 'website_parse_preference', 'rsshub_subscription_source']
    case 'AI_HISTORY':
      return [
        'conversation',
        'conversation_article',
        'message',
        'tool_call',
        'context_ref',
        'evidence_block',
        'citation_ref',
        'citation_annotation',
        'citation_annotation_ref'
      ]
    case 'AUTH':
      return []
  }
}

/** 固定协议策略只编码一次，旧分片和签名页保持相同根输入。 */
export const GENESIS_POLICY = sha256Hex(stableJson({
  defaultPolicy: 'DETERMINISTIC', fieldPolicies: { isStarred: 'STARRED_WINS', isUnread: 'READ_WINS' },
  lanes: SYNC_REPLICATION_LANES
}))

/** 历史派生 ID 截取策略摘要的前 16 个十六进制字符。 */
const SCOPE_LENGTH = 16

/** 只在真正收窄时使用新身份，域顺序不影响签名范围。 */
export function narrowedIdentity(source: { policyHash: string; snapshotBundleId: string }, selected: ReadonlySet<string>) {
  const policyHash = sha256Hex(stableJson({ basePolicyHash: source.policyHash, lanes: [...selected].sort() }))
  return { policyHash, snapshotBundleId: source.snapshotBundleId + ':scope:' + policyHash.slice(0, SCOPE_LENGTH) }
}

/** 沿用操作和快照共同的规范 JSON 规则。 */
export function stableJson(value: unknown): string {
  return canonicalJson(JSON.stringify(value))
}
