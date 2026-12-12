import type { SyncAuthProtocolObject } from '../../shared/sync-protocol'
import { SyncEndpointUrl } from './sync-endpoint-url'

/** 与 Android 一致，明文地址只允许本机隧道；凭据不能出现在 URL 中。 */
export function cloudAddress(value: string): string {
  const url = new SyncEndpointUrl(value.trim())
  const tunnel = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (url.protocol !== 'https:' && !tunnel) throw new Error('云同步需要 HTTPS，只有本机隧道允许 HTTP')
  if (url.search || url.hash || url.zone) throw new Error('云同步地址不能包含参数、片段或接口标识')
  return url.toString().replace(/\/$/, '')
}

/** 仅提交公开的签名根，不上传设备私钥。令牌不能随重定向转发给其他服务。 */
export async function provisionServer(input: { url: string; root: SyncAuthProtocolObject; token: string }): Promise<void> {
  const { root, token, url } = input
  const scope = encodeURIComponent(root.syncSpaceId)
  const device = encodeURIComponent(root.ownerDeviceId)
  const response = await fetch(`${url}/v1/spaces/${scope}/members/${device}`, {
    method: 'PUT', redirect: 'error', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ root })
  })
  if (!response.ok) throw new Error(`服务器初始化失败（HTTP ${response.status}）`)
}
