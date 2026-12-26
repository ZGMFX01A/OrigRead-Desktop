import { join } from 'node:path'
import type { DesktopDatabase } from '../../src/main/database/database'
import { LibraryRepository } from '../../src/main/database/library-repository'
import { MemorySecretStore } from '../../src/main/security/secret-store'
import { createLibraryMutations } from '../../src/main/sync/library-sync-mutation-capture'
import { DesktopSyncAliasResolver, DesktopSyncLocalEvictionService } from '../../src/main/sync/sync-alias-protocol'
import { BusinessHistory } from '../../src/main/sync/sync-business-history'
import { DesktopSyncBlobStateService } from '../../src/main/sync/sync-blob-state'
import { SyncIdentityRepository } from '../../src/main/sync/sync-identity-repository'
import { DesktopSyncLocalBlobStore } from '../../src/main/sync/sync-local-blob-store'
import { DesktopSyncOutboxAllocator } from '../../src/main/sync/sync-outbox-allocator'
import { DesktopSyncRollbackWitnessStore } from '../../src/main/sync/sync-rollback-witness'
import { DesktopSyncRuntimeCoordinator } from '../../src/main/sync/sync-runtime-coordinator'
import { SyncRuntimeRepository } from '../../src/main/sync/sync-runtime-repository'
import { SyncStateRepository } from '../../src/main/sync/sync-state-repository'

/** 重开数据库时复用同一份独立见证和 Blob 目录；绑定阶段由用例显式控制。 */
export function libraryMutationFixture(db: Pick<DesktopDatabase, 'connection'>, root: string, secrets = new MemorySecretStore()) {
  const database = db.connection
  const runtime = new SyncRuntimeRepository(database)
  const identities = new SyncIdentityRepository(database)
  const witness = new DesktopSyncRollbackWitnessStore(secrets, root)
  const coordinator = new DesktopSyncRuntimeCoordinator(runtime, identities, witness)
  const allocator = new DesktopSyncOutboxAllocator(runtime, witness)
  const state = new SyncStateRepository(database)
  const blobs = new DesktopSyncBlobStateService(database)
  const aliases = new DesktopSyncAliasResolver(database, state)
  const localEviction = new DesktopSyncLocalEvictionService(database)
  const localBlobStore = new DesktopSyncLocalBlobStore(join(root, 'blobs'))
  const capture = createLibraryMutations({
    database, runtime, coordinator, allocator, identities, state, aliases, blobs, localEviction, localBlobStore,
    history: new BusinessHistory(database, state)
  })
  const library = new LibraryRepository(database, capture)
  return { runtime, identities, witness, coordinator, allocator, state, aliases, blobs, localEviction, capture, library, secrets }
}
