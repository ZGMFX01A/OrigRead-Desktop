import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { lanCapabilities } from './lan-space-routes'
import { SyncHttpEndpointSession } from './sync-http-session'

/** 测试用例只破坏 commit 的 HTTP 回执，保留实际客户端的能力协商、请求编码和关闭路径。 */
async function lostReceipt(mode: 'same' | 'reclaimed' | 'legacy') {
  const controls: unknown[] = []
  let submissionId: string | undefined
  const status = { snapshotBundleId: 'bundle', rootHash: 'root', generation: 2, phase: 'ACCEPTED' }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const path = request.url!
    if (path.endsWith('/session')) {
      const capabilities = { ...lanCapabilities(true), snapshotJobCancelV1: mode !== 'legacy' }
      return response.end(JSON.stringify({ capabilities }))
    }
    if (path.endsWith('/commit?jobs=v1')) {
      submissionId = JSON.parse(raw).submissionId
      return response.destroy()
    }
    if (path.endsWith('/job-status')) {
      controls.push('status')
      const id = mode === 'same' ? submissionId : 'another-submission'
      return response.end(JSON.stringify({ ...status, state: 'RUNNING', submissionId: id }))
    }
    if (!path.endsWith('/job-cancel')) throw new Error('unexpected path: ' + path)
    controls.push(JSON.parse(raw))
    response.end(JSON.stringify({ ...status, state: 'CANCELLING' }))
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('TCP test server missing')
  const session = new SyncHttpEndpointSession({ baseUrl: 'http://127.0.0.1:' + address.port, syncSpaceId: 'space', deviceId: 'pc' })
  try {
    await session.negotiateProtocolAndCapabilities()
    await expect(session.commitPagedSnapshot('bundle', 'root')).rejects.toThrow()
    const [pause, close] = await Promise.allSettled([session.requestSnapshotPause(), session.close()])
    return { controls, submissionId, pause, close }
  } finally {
    server.close()
    await once(server, 'close')
  }
}

it.each(['legacy', 'reclaimed'] as const)('回执断开后不向 %s 任务发送无依据的暂停，关闭时保留错误', async mode => {
  const result = await lostReceipt(mode)
  expect(result.controls).toEqual(mode === 'legacy' ? [] : ['status'])
  expect(result.pause).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('SNAPSHOT_JOB_') } })
  expect(result.close).toEqual(result.pause)
})

it('原提交仍持有任务时，在 HTTP 取消正文中提交确切的根及代次', async () => {
  const result = await lostReceipt('same')
  expect(result.submissionId).toBeTruthy()
  expect(result.controls).toEqual(['status', { generation: 2, rootHash: 'root' }])
  expect(result.pause.status).toBe('fulfilled')
  expect(result.close.status).toBe('fulfilled')
})
