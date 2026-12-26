import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { gzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { SyncLanPeerTlsClient } from './sync-lan-tls'

/** 公开挑战的协议边界，按字节而非字符计量。 */
const LIMIT = 64 * 1024

/** 用真实 HTTP 监听器控制分块及 EOF，不替代待测的网络和限流逻辑。 */
async function challenge(write: (response: ServerResponse) => void): Promise<void> {
  const server = createServer((request, response) => {
    request.resume()
    write(response)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No bootstrap port')
    const client = await SyncLanPeerTlsClient.connect(`https://127.0.0.1:${address.port + 1}`)
    client.close()
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}

it('无长度的挑战恰好达到 64 KiB 后继续验证身份字段', async () => {
  await expect(challenge(response => {
    response.write('{}')
    response.end(' '.repeat(LIMIT - 2))
  })).rejects.toThrow('missing signed device')
})

it('无长度挑战跨分块超出一字节时不等待 EOF，按 UTF-8 字节中断', async () => {
  await expect(challenge(response => {
    response.write('é'.repeat(LIMIT / 2))
    response.write('!')
  })).rejects.toThrow('exceeds the size limit')
})

it('声明超限的挑战在正文到达前拒绝', async () => {
  await expect(challenge(response => {
    response.writeHead(200, { 'content-length': LIMIT + 1 })
    response.flushHeaders()
  })).rejects.toThrow('exceeds the size limit')
})

it('引导响应只接受明文 JSON，未协商压缩时不展开 gzip', async () => {
  await expect(challenge(response => {
    response.writeHead(200, { 'content-encoding': 'gzip' })
    response.end(gzipSync(Buffer.alloc(LIMIT + 1)))
  })).rejects.toThrow('unsupported content encoding')
})
