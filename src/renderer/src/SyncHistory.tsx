import { Network, RotateCcw } from 'lucide-react'
import type { SyncNetworkDiagnostics, SyncRunHistorySummary } from '../../shared/sync-control'

/** 运行历史按二进制单位展示实际传输字节。 */
const KIB = 1024
const MIB = KIB * KIB

/** 协议阶段与运行结果相互独立，失败时保留最后到达的阶段。 */
const STAGE: Record<string, string> = {
  CONNECTING: '连接中', NEGOTIATING: '协商中', AUTHORIZING: '核对授权', PREPARING: '准备中',
  SYNCING_OPERATIONS: '同步操作', SYNCING_BLOBS: '同步附件', SYNCING_SNAPSHOT: '同步快照',
  FINALIZING: '正在收尾', COMPLETED: '已完成', MORE_WORK: '本轮已完成，仍有内容待同步',
  AUTH_STABILITY_PENDING: '等待 OWNER 确认稳定历史'
}

/** 操作阶段不能把仍有积压或待确认的历史显示为全部完成。 */
function runStatus(run: SyncRunHistorySummary): string {
  if (run.status === 'FAILED') return '失败'
  if (run.status === 'RUNNING') return '进行中'
  if (run.stage === 'MORE_WORK') return '待继续'
  if (run.stage === 'AUTH_STABILITY_PENDING') return '等待确认'
  return '成功'
}

/** 小于一 KiB 时保留准确字节数。 */
function formatBytes(value: number): string {
  if (value >= MIB) return (value / MIB).toFixed(1) + ' MiB'
  if (value >= KIB) return (value / KIB).toFixed(1) + ' KiB'
  return value + ' B'
}

/** 不用客户端计时或猜测的比例代替主进程记录的进度。 */
export function SyncHistory({ history }: { history: SyncRunHistorySummary[] }): React.JSX.Element {
  return <section className="settings-section">
    <h3><RotateCcw size={18} />同步运行历史</h3>
    {!history.length && <div className="sync-empty">暂无同步运行记录</div>}
    {history.map(run => <div key={run.runId} className="sync-card">
      <div className="sync-row">
        <strong className="sync-grow">{run.transport ?? 'SYNC'} · {runStatus(run)}</strong>
        <span className="sync-meta">{new Date(run.startedAt).toLocaleString()}</span>
      </div>
      <div className="sync-meta">阶段 {STAGE[run.stage] ?? run.stage} · 重试 {run.retryAttempt}</div>
      <div>操作 ↑{run.pushedOperations} ↓{run.pulledOperations} · 应用 {run.appliedOperations} · 拒绝 {run.rejectedOperations}</div>
      <div>Blob ↑{formatBytes(run.blobBytesSent)} ↓{formatBytes(run.blobBytesReceived)}</div>
      {run.errorMessage && <div className="sync-error">{run.errorCode ?? 'SYNC_FAILED'}: {run.errorMessage}</div>}
    </div>)}
  </section>
}

/** 停止广播不等同于端口被防火墙阻断。 */
export function SyncDiagnostics({ diagnostics, listening }: {
  diagnostics: SyncNetworkDiagnostics; listening?: boolean
}): React.JSX.Element {
  const multicast = diagnostics.multicastBindOk ? '正常 (5353/UDP)' : '异常或受阻'
  return <section className="settings-section">
    <h3><Network size={18} />局域网环境诊断</h3>
    <div className="sync-card">
      <dl>
        <dt>局域网可用地址:</dt><dd>{diagnostics.hasUsableLanAddress ? '有可用活跃 IP' : '未检测到局域网 IP'}</dd>
        <dt>组播端口绑定:</dt><dd>{listening === false ? '未启用广播' : multicast}</dd>
        <dt>网络网卡接口:</dt><dd>{diagnostics.interfaces.map(item => `${item.name} (${item.address})`).join(', ') || '无'}</dd>
      </dl>
      {diagnostics.warnings.length > 0 && <ul>
        {diagnostics.warnings.map(warning => <li key={warning}>{warning}</li>)}
      </ul>}
    </div>
  </section>
}
