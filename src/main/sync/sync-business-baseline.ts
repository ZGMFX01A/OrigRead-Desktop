import { SyncVersionToken } from './sync-version-token'

export interface Baseline { valueJson: string; versionToken: string | null }

/** 保留旧版裸 JSON 及带前任版本的 V2；不能把损坏的 V2 当成业务对象恢复。 */
export function decodeBaseline(raw: string): Baseline {
  const parsed = JSON.parse(raw)
  if (parsed?.__syncRollbackBaselineV2 !== true) return { valueJson: raw, versionToken: null }
  const { valueJson, versionToken } = parsed
  if (typeof valueJson !== 'string' || typeof versionToken !== 'string') {
    throw new Error('REBASE_UNSAFE: malformed rollback baseline envelope')
  }
  SyncVersionToken.source(versionToken)
  return { valueJson, versionToken }
}
