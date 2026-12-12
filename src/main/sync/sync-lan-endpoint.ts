import type { SyncStateRepository } from './sync-state-repository'

/** 已部署的单空间端点键始终保留，历史、队列与游标都以该键关联。 */
const LEGACY = 'lan:'
/** 新命名空间只用于全局主键冲突，不能与含冒号的旧设备 ID 混淆。 */
const SCOPED = 'lan-space:'

/** 两端字符串长度均按 UTF-16 单元，空间名和设备名允许包含冒号。 */
function prefix(space: string): string {
  return `${SCOPED}${space.length}:${space}:`
}

/** 仅解析当前空间的设备身份。其他传输没有 LAN 身份。 */
export function lanDeviceId(space: string, id?: string): string | null {
  if (!id) return null
  if (id.startsWith(LEGACY)) return id.slice(LEGACY.length)
  if (!id.startsWith(SCOPED)) return null
  const expected = prefix(space)
  if (!id.startsWith(expected)) throw new Error('LAN endpoint belongs to another Sync Space')
  return id.slice(expected.length)
}

/** 先复用本空间旧记录；旧键释放后仍沿用已建立的独立端点，保留其历史与游标。 */
export function lanEndpointId(state: Pick<SyncStateRepository, 'findEndpoint'>, space: string, device: string): string {
  const legacyId = LEGACY + device
  const legacy = state.findEndpoint(legacyId)
  if (legacy?.syncSpaceId === space && legacy.kind !== 'SERVER') return legacyId
  const scopedId = prefix(space) + device
  const scoped = state.findEndpoint(scopedId)
  if (scoped && (scoped.syncSpaceId !== space || scoped.kind === 'SERVER')) {
    throw new Error('LAN endpoint identity conflicts with an existing endpoint')
  }
  return scoped || legacy ? scopedId : legacyId
}
