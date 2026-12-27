import type { SyncCoverageVector, SyncDiscoveredPeer } from './sync-protocol'

export type SyncEndpointKind = 'LAN' | 'SERVER' | 'MANUAL'

/** 换账户要清空整个设置页；局域网重启只使握手和设备发现失效。 */
export type SyncPairingReset = 'ACCOUNT' | 'LAN'

/** 输入域名或 IP 时补全协议；显式 HTTP 原样交给本机同步服务。 */
export function cloudServerUrl(input: string): string {
  const address = input.trim()
  return address.includes('://') ? address : 'https://' + address
}

export interface SyncEndpointConfig {
  endpointId: string
  syncSpaceId: string
  kind: SyncEndpointKind
  url: string
  displayName: string
  enabled: boolean
  localBindAddress?: string | null
  lastError: string | null
}

export interface SyncPeerRegistration {
  syncSpaceId: string
  deviceId: string
  publicKeySpkiBase64: string
  authEpoch?: number
}

export interface SyncDesktopStatus {
  localAccountId: number
  syncSpaceId: string | null
  lifecycleState: string | null
  deviceId: string | null
  /** 本机创建了空间根且仍为当前 OWNER，可初始化云服务器。 */
  isOwner: boolean
  coverage: SyncCoverageVector | null
  endpoints: SyncEndpointConfig[]
  lastDiagnostics: string[]
  isLanRequested?: boolean
  isLanEnabled?: boolean
  lanPort?: number | null
  lanSuspendedReason?: string | null
  snapshotInstalling?: boolean
}

export interface SyncRunHistorySummary {
  runId: string
  syncSpaceId: string
  endpointId: string | null
  remoteDeviceId: string | null
  transport: string | null
  stage: string
  status: 'RUNNING' | 'SUCCEEDED' | 'FAILED'
  startedAt: number
  finishedAt: number | null
  pushedOperations: number
  pulledOperations: number
  appliedOperations: number
  rejectedOperations: number
  blobBytesSent: number
  blobBytesReceived: number
  retryAttempt: number
  errorCode: string | null
  errorMessage: string | null
}

export interface SyncTrustedDeviceSummary {
  id: string
  syncSpaceId: string
  deviceId: string
  staticPublicKey: string
  fingerprint: string
  displayName: string
  platform: string
  trustState: 'TRUSTED' | 'REVOKED' | 'PROVISIONAL'
  pairedAt: number
  lastSeenAt: number
  authEpoch: number
  isOwner?: boolean
  /** 本机是空间所有者，且目标是仍受信任的其他成员。 */
  canRevoke: boolean
}

export interface SyncNetworkDiagnostics {
  interfaces: Array<{ name: string; address: string; family: string; internal: boolean }>
  hasUsableLanAddress: boolean
  multicastBindOk: boolean
  firewallSuspected: boolean
  warnings: string[]
}

export interface SyncEndpointInput {
  endpointId?: string
  syncSpaceId: string
  kind: SyncEndpointKind
  url: string
  displayName: string
  /** 仅初次签名建库使用，不能写入端点或作为每次请求的凭据。 */
  setupToken?: string
  accessToken?: string
  enabled?: boolean
  localBindAddress?: string | null
}

export interface SyncDesktopRunResult {
  endpointId: string
  status?: 'COMPLETE' | 'MORE_WORK'
  maintenanceStatus?: 'UP_TO_DATE' | 'AUTH_STABILITY_PENDING'
  pushedOperationIds: string[]
  pulledOperationIds: string[]
  appliedOperationIds: string[]
  deferredOperationIds: string[]
  rejectedOperationIds: string[]
  blobBytesSent: number
  blobBytesReceived: number
  diagnostics: Array<{ code: string; message: string; retryable: boolean; at: number }>
}

/** 未授权地址只建立配对会话，不产生同步结果。验证码只通过配对状态提供。 */
export type SyncManualResult = SyncDesktopRunResult | { pairingSessionId: string }

/** 广播标识不是设备公钥身份；仅主进程完成挑战后附带精确的本机端点。 */
export interface SyncPeerCandidate extends SyncDiscoveredPeer {
  verified?: { deviceId: string; endpointId: string }
}

export interface SyncDiscoverySnapshot {
  peers: SyncPeerCandidate[]
  diagnostic: { code: string; message: string; retryable: boolean; at: number } | null
}
