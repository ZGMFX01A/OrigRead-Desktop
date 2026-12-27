import { isDeepStrictEqual } from 'node:util'
import { isDefaultUserSyncState } from '../sources/website/website-parse-preference-repository'
import { parentGeneration } from './sync-business-payload'
import type { MutationPorts } from './sync-local-mutation'
import { projectCurrentFeedConfig } from './sync-paged-feed-config'

type Fields = Record<string, unknown>
interface PreferenceView {
  logical: ReadonlyMap<string, unknown>
  after: ReadonlyMap<string, unknown>
  feeds: ReadonlySet<string>
}

/** 按同代组件中真实存在的物理行比较。别名建立等价关系，不一定合并了本地订阅行。 */
export function expectedPreferences(ports: MutationPorts, space: string, view: PreferenceView): Map<string, unknown> {
  const expected = new Map<string, unknown>()
  if (!view.logical.size) return expected
  const local = ports.identities.findByLocalIds(space, 'feed', [...view.feeds])
  const bySyncId = new Map([...local.values()].map(feed => [feed.syncId, feed]))
  const visited = new Set<string>()
  for (const [id, value] of view.logical) {
    if (visited.has(id)) continue
    const { generation, component, members, winner } = preferenceWinner(ports, view.logical, { space, id, value })
    for (const member of members) visited.add(member)
    const targets = [...component].filter(key => bySyncId.get(key)?.generation === generation)
    if (targets.length === 1) compareSharedSlot({ targets, members, winner }, view, expected)
    if (targets.length > 1) compareSeparateSlots({ targets, generation, winner }, view, expected)
  }
  return expected
}

/** 多个逻辑寄存器共享唯一物理行；真正清空时只删除真实存在的原寄存器。 */
function compareSharedSlot(input: { targets: string[]; members: Set<string>; winner: Fields },
  view: PreferenceView, expected: Map<string, unknown>): void {
  const state = userPreference(input.winner)
  if (!state) return
  const key = input.targets[0]!
  if (view.after.has(key)) {
    const generation = parentGeneration(input.winner.feedGeneration, 'feedGeneration') ?? 0
    expected.set(key, { feedSyncId: key, feedGeneration: generation, ...state })
    return
  }
  for (const member of input.members) expected.set(member, state)
}

/** 旧资料可能仍是建边前各自保存的值。原寄存器值和同代组件选胜后的投影都不是新编辑。 */
function compareSeparateSlots(input: { targets: string[]; generation: number; winner: Fields },
  view: PreferenceView, expected: Map<string, unknown>): void {
  const projected = userPreference(input.winner)
  for (const key of input.targets) {
    const direct = directPreference(view.logical.get(key) as Fields | undefined, input.generation)
    const actual = view.after.get(key)
    const own = direct && { feedSyncId: key, feedGeneration: input.generation, ...direct }
    const shared = projected && { feedSyncId: key, feedGeneration: input.generation, ...projected }
    if (actual && isDeepStrictEqual(shared, actual)) expected.set(key, shared)
    else if (own && (actual || projected)) expected.set(key, own)
  }
}

/** 多物理行逐一核对原始配置，不能将旧代寄存器投射到同 ID 的新订阅。 */
function directPreference(raw: Fields | undefined, generation: number) {
  if (!raw || (parentGeneration(raw.feedGeneration, 'feedGeneration') ?? 0) !== generation) return null
  return userPreference(raw)
}

/** 同一槽位复用增量投影的候选裁决，无别名时直接采用当前寄存器。 */
function preferenceWinner(ports: MutationPorts, logical: ReadonlyMap<string, unknown>,
  { space, id, value }: { space: string; id: string; value: unknown }) {
  const raw = value as Fields
  if (raw.feedSyncId !== id) throw new Error('Website preference parent identity mismatch')
  const generation = parentGeneration(raw.feedGeneration, 'feedGeneration') ?? 0
  const component = raw.feedGeneration == null ? new Set([id]) :
    ports.aliases.componentMembers({ syncSpaceId: space, entityType: 'feed', syncId: id, generation })
  const members = currentPreferences(logical, component, generation)
  const winner = members.size === 1 ? raw : projectCurrentFeedConfig({
    database: ports.database, state: ports.state, space, type: 'website_parse_preference', parent: raw, members
  })
  return { generation, component, members, winner }
}

/** 已重建的 Feed 不能继承旧代次偏好，旧协议缺代次时只认直接首代引用。 */
function currentPreferences(logical: ReadonlyMap<string, unknown>, component: ReadonlySet<string>, generation: number): Set<string> {
  const ids = new Set<string>()
  for (const member of component) {
    const raw = logical.get(member) as Fields | undefined
    if (!raw) continue
    if (raw.feedSyncId !== member) throw new Error('Website preference parent identity mismatch')
    if (raw.feedGeneration == null && component.size > 1) continue
    if ((parentGeneration(raw.feedGeneration, 'feedGeneration') ?? 0) === generation) ids.add(member)
  }
  return ids
}

/** 与网站偏好仓库一致：显式缺席和三列均为默认值时不产生用户偏好记录。 */
function userPreference(raw: Fields) {
  if (raw.__syncAbsent === true) return null
  const state = {
    dynamicRenderingEnabled: raw.dynamicRenderingEnabled === true,
    preferredRuleId: typeof raw.preferredRuleId === 'string' ? raw.preferredRuleId : null,
    preferredRuleName: typeof raw.preferredRuleName === 'string' ? raw.preferredRuleName : null
  }
  return isDefaultUserSyncState(state) ? null : state
}
