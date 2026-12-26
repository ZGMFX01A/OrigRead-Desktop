import type {
  SyncAuthLedgerPage, SyncAuthProtocolObject, SyncOperationEnvelope, SyncSnapshotBundleWire, SyncRange, SyncCoverage, SyncCursor
} from '../../../shared/sync-protocol'
import { SyncServerError, type SyncServerStore, SYNC_SERVER_CAPABILITIES } from './sync-server-store'

interface SignedJson {
  method: string | undefined
  segments: string[]
  syncSpaceId: string
  deviceId: string
  bodyBuffer: Buffer
  url: URL
  ledger: SyncAuthLedgerPage
}

/** 在 HTTP 层完成校验后才分派；同步路由不跨 await 复用授权视图。 */
export class ServerJsonRoutes {
  constructor(private readonly store: Pick<SyncServerStore,
    'appendAuthObjects' | 'serverReplicaId' | 'currentCursor' | 'state' | 'requestOperations' | 'putOperations' |
    'latestSnapshot' | 'putSnapshot' | 'promoteRecoverySnapshot' | 'putCoverage'>) {}

  /** 有返回体（包括 null 清单）均答 200；仅显式写入且无返回体的路由答 204。 */
  dispatch(input: SignedJson): unknown {
    const { method, segments, syncSpaceId, deviceId } = input
    switch (segments[3]) {
      case 'auth': return this.auth(input)
      case 'session':
        if (method !== 'POST') break
        return { syncSpaceId, localDeviceId: deviceId, remoteDeviceId: this.store.serverReplicaId,
          capabilities: SYNC_SERVER_CAPABILITIES, serverCursor: this.store.currentCursor(syncSpaceId) }
      case 'state':
        if (method !== 'GET') break
        return this.store.state(syncSpaceId)
      case 'operations': return this.operations(input)
      case 'snapshots': return this.snapshot(input)
      case 'coverage': return this.coverage(input)
    }
    throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
  }

  /** GET 复用刚完成成员鉴权的账本，POST 在写事务重新核对待追加后缀。 */
  private auth({ method, segments, syncSpaceId, bodyBuffer, ledger }: SignedJson) {
    if (segments[4] !== 'ledger') throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
    if (method === 'GET') return ledger
    if (method !== 'POST') throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
    const body = parseJson(bodyBuffer)
    const objects = Array.isArray(body.objects) ? body.objects : body.object ? [body.object] : []
    return this.store.appendAuthObjects(syncSpaceId, objects as SyncAuthProtocolObject[])
  }

  /** 外层请求格式在事务外校验，正常业务拒绝由批回执表达。 */
  private operations({ method, syncSpaceId, bodyBuffer, url }: SignedJson) {
    if (method === 'GET') {
      const ranges = parseRanges(url.searchParams.get('ranges'))
      return this.store.requestOperations(syncSpaceId, ranges, parseCursor(url.searchParams.get('cursor')))
    }
    if (method !== 'POST') throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
    const { operations } = parseJson(bodyBuffer)
    const limit = SYNC_SERVER_CAPABILITIES.maxOperationBatch
    if (!Array.isArray(operations) || operations.length > limit) {
      throw new SyncServerError(400, 'INVALID_REQUEST', `Expected at most ${limit} operations`)
    }
    try {
      return this.store.putOperations(syncSpaceId, operations as SyncOperationEnvelope[])
    } catch (error) {
      // 未生成完整回执即为服务端故障；保留底层诊断，但不向远端泄露数据库细节。
      console.error('Sync operation batch failed', error)
      throw new SyncServerError(500, 'INTERNAL_ERROR', 'Failed to persist operation batch')
    }
  }

  /** 清单不可裁剪，上传与接受必须绑定 URL 指定的空间及快照。 */
  private snapshot({ method, segments, syncSpaceId, bodyBuffer, url }: SignedJson) {
    const id = segments[4]
    if (!id) throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
    if (method === 'GET' && id === 'latest') {
      const lanes = url.searchParams.get('lanes')?.split(',').filter(Boolean)
      const snapshotClass = url.searchParams.get('class') as SyncSnapshotBundleWire['snapshotClass'] | null
      return this.store.latestSnapshot(syncSpaceId, snapshotClass ?? undefined, lanes)
    }
    if (method === 'PUT') {
      const snapshot = parseJson(bodyBuffer) as unknown as SyncSnapshotBundleWire
      if (snapshot.syncSpaceId !== syncSpaceId || snapshot.snapshotBundleId !== id) {
        throw new SyncServerError(409, 'SNAPSHOT_INCOMPATIBLE', 'Snapshot identity does not match the endpoint scope')
      }
      return this.store.putSnapshot(snapshot)
    }
    if (method === 'POST' && segments[5] === 'accept') {
      return this.store.promoteRecoverySnapshot(syncSpaceId, id, parseJson(bodyBuffer).acceptance as SyncAuthProtocolObject)
    }
    throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
  }

  /** 仅登记验签设备自己的覆盖，兼容 v1 的分类字段与通用字段。 */
  private coverage({ method, segments, bodyBuffer, syncSpaceId, deviceId }: SignedJson): void {
    const kind = segments[4]
    if (!kind || method !== 'POST') throw new SyncServerError(404, 'NOT_FOUND', 'Unknown Sync endpoint')
    const body = parseJson(bodyBuffer)
    if (kind !== 'received' && kind !== 'applied' && kind !== 'retained') {
      throw new SyncServerError(404, 'NOT_FOUND', 'Unknown coverage kind')
    }
    const coverage = (body[kind] ?? body.coverage) as SyncCoverage | undefined
    if (!coverage) throw new SyncServerError(400, 'INVALID_COVERAGE', `${kind} coverage is required`)
    this.store.putCoverage(syncSpaceId, deviceId, { kind, coverage })
  }
}

/** 只有对象可以作为协议载荷，空正文保持 v1 的空对象语义。 */
export function parseJson(bodyBuffer: Buffer): Record<string, unknown> {
  if (bodyBuffer.length === 0) return {}
  try {
    const parsed = JSON.parse(bodyBuffer.toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON object expected')
    return parsed as Record<string, unknown>
  } catch (error) {
    // 在传输边界区分语法错误和业务拒绝。
    throw new SyncServerError(400, 'INVALID_JSON', error instanceof Error ? error.message : 'Invalid JSON')
  }
}

/** ranges 查询参数须声明一个区间数组。 */
function parseRanges(value: string | null): SyncRange[] {
  if (!value) return []
  try {
    const ranges = JSON.parse(value) as unknown
    if (!Array.isArray(ranges)) throw new Error('ranges must be an array')
    return ranges as SyncRange[]
  } catch (error) {
    // 畸形范围不能被当作无待拉取操作。
    throw new SyncServerError(400, 'INVALID_RANGE', error instanceof Error ? error.message : 'Invalid ranges')
  }
}

/** 解析原始游标，历史锚点由日志读事务核对。 */
function parseCursor(value: string | null): SyncCursor | null {
  if (!value) return null
  try { return JSON.parse(value) as SyncCursor } catch {
    // 沿用游标重新协商的错误码，不能丢弃无效游标后继续拉取。
    throw new SyncServerError(400, 'CURSOR_REWIND', 'Invalid cursor')
  }
}
