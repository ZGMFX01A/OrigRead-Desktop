/**
 * 专供外部公开查询的配对状态 DTO，杜绝私钥与会话秘钥泄露 (B28)
 */
export interface PublicPairingStatusDto {
  sessionId: string
  syncSpaceId: string
  role: 'INITIATOR' | 'RESPONDER'
  status: 'WAITING_CONFIRMATION' | 'WAITING_PEER' | 'CONFIRMED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED'
  peerDeviceId: string
  peerDisplayName: string
  peerPlatform: string
  sas: string
  initiatorFingerprint: string
  responderFingerprint: string
  expiresAt: number
  isLocalConfirmed: boolean
  isPeerConfirmed: boolean
  targetHost?: string | null
  targetPort?: number | null
  failureMessage?: string
  cancellationOrigin?: 'LOCAL' | 'PEER'

  // 跨端双向兼容别名
  remoteDeviceId?: string
  remoteDisplayName?: string
  remotePlatform?: string
  remoteFingerprint?: string
  localFingerprint?: string
  sasCode?: string
  localConfirmed?: boolean
  remoteConfirmed?: boolean
}
