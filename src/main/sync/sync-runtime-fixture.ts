import type { SyncIdentityRepository } from './sync-identity-repository'
import type { DesktopSyncRollbackWitnessStore } from './sync-rollback-witness'
import { DesktopSyncRuntimeCoordinator } from './sync-runtime-coordinator'
import type { SyncRuntimeRepository } from './sync-runtime-repository'

/** 与主进程一样按当前账户类型决定能否同步；测试账户由真实迁移和账户操作创建。 */
export function localRuntimeCoordinator(runtime: SyncRuntimeRepository, identity: SyncIdentityRepository,
  witness: DesktopSyncRollbackWitnessStore) {
  return new DesktopSyncRuntimeCoordinator({
    runtime, identity, witness,
    isAccountSyncEligible: id => runtime.databaseHandle().prepare('SELECT type FROM accounts WHERE id=?').get(id)?.type === 'local'
  })
}
