import type { SyncAuthProtocolObject } from '../../shared/sync-protocol'

export interface ActiveAuthGrant {
  authGrantId: string
  authEpoch: number
  isOwner: boolean
}

/** 旧账本没有序号，同一任期的这些记录维持原有的稳定顺序。 */
export function compareAuth(a: SyncAuthProtocolObject, b: SyncAuthProtocolObject): number {
  return a.authEpoch - b.authEpoch || (a.authSequence ?? 0) - (b.authSequence ?? 0)
}

/** 本地账本通常已经排好序，外部历史只在无序时复制并排序，不改动调用者持有的数组。 */
function orderedAuth(objects: readonly SyncAuthProtocolObject[]): readonly SyncAuthProtocolObject[] {
  const unordered = objects.some((entry, i) => i > 0 && compareAuth(objects[i - 1]!, entry) > 0)
  return unordered ? [...objects].sort(compareAuth) : objects
}

/** 只有根、移交与恢复会产生新的所有者凭证。 */
function newOwner(entry: SyncAuthProtocolObject): string | null | undefined {
  if (entry.objectType === 'SPACE_ROOT') return entry.ownerDeviceId
  if (entry.objectType === 'OWNER_TRANSFER' || entry.objectType === 'OWNER_RECOVERY') return entry.targetDeviceId
  return null
}

/** 服务端、LAN 与客户端按同一顺序折叠账本。只跟踪目标设备，旧所有者移交后保留成员资格，直至被显式撤销。 */
export function computeActiveGrant(objects: readonly SyncAuthProtocolObject[], deviceId: string): ActiveAuthGrant | null {
  const history = orderedAuth(objects)
  let ownerGrant: string | undefined
  let activeGrant: string | undefined
  for (const entry of history) {
    const owner = newOwner(entry)
    if (owner) ownerGrant = owner === deviceId ? entry.authObjectId : undefined
    if (owner === deviceId) activeGrant = entry.authObjectId
    if (entry.targetDeviceId !== deviceId) continue
    if (entry.objectType === 'MEMBER_GRANT') activeGrant = entry.authObjectId
    if (entry.objectType === 'MEMBER_REVOKE') activeGrant = undefined
  }
  if (activeGrant === undefined) return null
  // 任何后续授权（即使目标是其他设备）都会更新签发操作所用的当前任期。
  return {
    authGrantId: ownerGrant ?? activeGrant,
    authEpoch: history.at(-1)!.authEpoch,
    isOwner: ownerGrant !== undefined
  }
}
