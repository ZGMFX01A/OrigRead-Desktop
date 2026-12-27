import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Network, RotateCcw } from 'lucide-react'
import type { SyncNetworkDiagnostics, SyncRunHistorySummary } from '../../shared/sync-control'

/** 运行历史按二进制单位展示实际传输字节。 */
const KIB = 1024
const MIB = KIB * KIB

/** 协议阶段与运行结果相互独立，失败时保留最后到达的阶段。 */
const STAGE: Record<string, string> = {
  CONNECTING: 'syncConnecting', NEGOTIATING: 'syncNegotiating', AUTHORIZING: 'syncAuthorizing', PREPARING: 'syncPreparing',
  SYNCING_OPERATIONS: 'syncOperations', SYNCING_BLOBS: 'syncBlobs', SYNCING_SNAPSHOT: 'syncSnapshot',
  FINALIZING: 'syncFinalizing', COMPLETED: 'syncCompleted', MORE_WORK: 'syncMoreWork',
  AUTH_STABILITY_PENDING: 'syncAwaitOwner'
}

/** 未识别的协议阶段保留原始标识，便于排查版本差异。 */
function stageName(stage: string, t: TFunction): string {
  const key = STAGE[stage]
  return key ? t(key) : stage
}

/** 操作阶段不能把仍有积压或待确认的历史显示为全部完成。 */
function runStatus(run: SyncRunHistorySummary, t: TFunction): string {
  if (run.status === 'FAILED') return t('syncRunFailed')
  if (run.status === 'RUNNING') return t('syncRunActive')
  if (run.stage === 'MORE_WORK') return t('syncPending')
  if (run.stage === 'AUTH_STABILITY_PENDING') return t('syncAwaitConfirmation')
  return t('syncSuccess')
}

/** 小于一 KiB 时保留准确字节数。 */
function formatBytes(value: number): string {
  if (value >= MIB) return (value / MIB).toFixed(1) + ' MiB'
  if (value >= KIB) return (value / KIB).toFixed(1) + ' KiB'
  return value + ' B'
}

/** 不用客户端计时或猜测的比例代替主进程记录的进度。 */
export function SyncHistory({ history }: { history: SyncRunHistorySummary[] }): React.JSX.Element {
  const { t } = useTranslation()
  return <section className="settings-section">
    <h3><RotateCcw size={18} />{t('syncHistoryTitle')}</h3>
    {!history.length && <div className="sync-empty">{t('syncNoHistory')}</div>}
    {history.map(run => <div key={run.runId} className="sync-card">
      <div className="sync-row">
        <strong className="sync-grow">{run.transport ?? 'SYNC'} · {runStatus(run, t)}</strong>
        <span className="sync-meta">{new Date(run.startedAt).toLocaleString()}</span>
      </div>
      <div className="sync-meta">
        {t('syncStageDetails', { stage: stageName(run.stage, t), retries: run.retryAttempt })}
      </div>
      <div>{t('syncOperationDetails', {
        sent: run.pushedOperations, received: run.pulledOperations,
        applied: run.appliedOperations, rejected: run.rejectedOperations
      })}</div>
      <div>Blob ↑{formatBytes(run.blobBytesSent)} ↓{formatBytes(run.blobBytesReceived)}</div>
      {run.errorMessage && <div className="sync-error">{run.errorCode ?? 'SYNC_FAILED'}: {run.errorMessage}</div>}
    </div>)}
  </section>
}

/** 停止广播不等同于端口被防火墙阻断。 */
export function SyncDiagnostics({ diagnostics, listening }: {
  diagnostics: SyncNetworkDiagnostics; listening?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const multicast = diagnostics.multicastBindOk ? t('syncMulticastOk') : t('syncMulticastBlocked')
  return <section className="settings-section">
    <h3><Network size={18} />{t('syncDiagnosticsTitle')}</h3>
    <div className="sync-card">
      <dl>
        <dt>{t('syncLanAddress')}</dt><dd>{diagnostics.hasUsableLanAddress ? t('syncIpAvailable') : t('syncIpMissing')}</dd>
        <dt>{t('syncMulticastPort')}</dt><dd>{listening === false ? t('syncBroadcastOff') : multicast}</dd>
        <dt>{t('syncInterfaces')}</dt><dd>{diagnostics.interfaces.map(item => `${item.name} (${item.address})`).join(', ') || t('syncNone')}</dd>
      </dl>
      {diagnostics.warnings.length > 0 && <ul>
        {diagnostics.warnings.map(warning => <li key={warning}>{warning}</li>)}
      </ul>}
    </div>
  </section>
}
