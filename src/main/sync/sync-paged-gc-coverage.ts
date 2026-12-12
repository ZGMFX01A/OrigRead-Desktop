import type { SyncCoverage } from '../../shared/sync-protocol'
import type { SyncSnapshotBundleRecord } from '../../shared/sync-runtime'
import type { DesktopGenesisSnapshotService } from './genesis-snapshot-service'
import type { DesktopSnapshotInstallService } from './desktop-snapshot-install-service'

interface PagedEvidence {
  genesis: DesktopGenesisSnapshotService
  installer: DesktopSnapshotInstallService
  device: string
  requireBlob(value: Record<string, unknown>): void
}

/** 使用正式导出及安装校验器核实根、授权、页、派生索引和来源；仅最终事务再验修订。 */
export function pagedGcCoverage(bundle: SyncSnapshotBundleRecord, evidence: PagedEvidence): () => SyncCoverage {
  const { genesis, installer } = evidence
  const { snapshotBundleId } = bundle
  const manifest = genesis.exportPagedManifest({ snapshotBundleId })
  const store = genesis.pagedSnapshotStore
  if (manifest.snapshotBundleId !== snapshotBundleId || manifest.authorDeviceId !== evidence.device ||
      manifest.rootHash !== bundle.rootHash || manifest.policyHash !== bundle.policyHash ||
      manifest.snapshotClass !== bundle.snapshotClass || manifest.authStabilityCheckpoint !== bundle.authStabilityCheckpointId ||
      manifest.syncSpaceId !== bundle.syncSpaceId || manifest.genesisBaselineId !== bundle.genesisBaselineId) {
    throw new Error('SNAPSHOT_CORRUPTED: paged GC baseline differs from published bundle')
  }
  installer.verifyPaged({ manifest, store })
  // AI 历史使用外部正文，受签名保护的索引不能代替真实文件；文章仍允许按需补取。
  for (const record of store.records({ snapshotBundleId, lane: 'AI_HISTORY', kind: 'BLOB_MANIFEST' })) {
    evidence.requireBlob(record.value)
  }
  return () => {
    installer.requirePagedPublicationProof({ manifest, store })
    return manifest.coverage
  }
}
