import type { SyncAuthProtocolObject } from '../../shared/sync-protocol'
import { cloudServerUrl } from '../../shared/sync-control'
import { setupProof } from './sync-http-auth'
import { SyncEndpointUrl, syncPathSegment } from './sync-endpoint-url'

/** 地址由部署者指定；省略协议时选择 HTTPS，不因连接失败自动切换。 */
export function cloudAddress(value: string): string {
  const url = new SyncEndpointUrl(cloudServerUrl(value))
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('请输入 HTTP 或 HTTPS 服务器地址')
  if (url.search || url.hash || url.zone) throw new Error('云同步地址不能包含参数、片段或接口标识')
  return url.toString().replace(/\/+$/, '')
}

/** 仅提交公开的签名根，不上传设备私钥。令牌不能随重定向转发给其他服务。 */
export async function provisionServer(input: { url: string; root: SyncAuthProtocolObject; token: string; signal?: AbortSignal }): Promise<void> {
  const { root, token, url } = input
  const scope = syncPathSegment(root.syncSpaceId)
  const device = syncPathSegment(root.ownerDeviceId)
  const body = JSON.stringify({ root })
  const endpoint = new URL(url)
  // 既有回环隧道和 HTTPS 的建库协议不变，新开放的 HTTP 地址不传输原令牌。
  const cleartext = endpoint.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)
  const authorization = cleartext ? setupProof(token, body) : 'Bearer ' + token
  const response = await fetch(`${url}/v1/spaces/${scope}/members/${device}`, {
    method: 'PUT', redirect: 'error', headers: { authorization, 'content-type': 'application/json' },
    body, signal: input.signal
  })
  if (!response.ok) throw new Error(`服务器初始化失败（HTTP ${response.status}）`)
}
