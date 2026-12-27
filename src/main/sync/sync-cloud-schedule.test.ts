import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SyncDesktopRunResult } from '../../shared/sync-control'
import { SyncCloudSchedule } from './sync-cloud-schedule'

/** 退避间隔按分钟约定，边界断言精确到毫秒。 */
const MINUTE_MS = 60_000
/** 同一空间从首笔写入开始合并 1.5 秒内的变更。 */
const CHANGE_DELAY_MS = 1_500
/** 无业务变更的成功轮次，按用例覆盖实际传输结果。 */
const empty: SyncDesktopRunResult = {
  endpointId: 'cloud', status: 'COMPLETE', pushedOperationIds: [], pulledOperationIds: [],
  appliedOperationIds: [], deferredOperationIds: [], rejectedOperationIds: [],
  blobBytesSent: 0, blobBytesReceived: 0, diagnostics: []
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

/** 同时检查到期前一毫秒和到期时刻，避免提前或延后一轮。 */
function expectWait(schedule: SyncCloudSchedule, minutes: number, failed = false): void {
  vi.advanceTimersByTime(minutes * MINUTE_MS - 1)
  expect(schedule.due('cloud', false)).toBe(false)
  expect(schedule.due('cloud', true)).toBe(!failed)
  vi.advanceTimersByTime(1)
  expect(schedule.due('cloud', false)).toBe(true)
}

it('空轮逐次退避至 15 分钟封顶，本地写入可提前唤醒', async () => {
  const schedule = new SyncCloudSchedule(vi.fn())
  for (const minutes of [2, 4, 8, 15, 15]) {
    await schedule.track('cloud', Promise.resolve(empty))
    expectWait(schedule, minutes)
  }
})

it('首次故障独立于此前空轮，连续失败期间写入不绕过退避', async () => {
  const schedule = new SyncCloudSchedule(vi.fn())
  await schedule.track('cloud', Promise.resolve(empty))
  expectWait(schedule, 2)
  const error = new Error('offline')
  for (const minutes of [2, 4, 8, 15, 15]) {
    await expect(schedule.track('cloud', Promise.reject(error))).rejects.toBe(error)
    expectWait(schedule, minutes, true)
  }
  await schedule.track('cloud', Promise.resolve(empty))
  expectWait(schedule, 2)
})

it.each([
  { pushedOperationIds: ['sent'] }, { pulledOperationIds: ['received'] }, { appliedOperationIds: ['applied'] },
  { blobBytesSent: 1 }, { blobBytesReceived: 1 }, { status: 'MORE_WORK' as const }
])('实际进展或积压 %j 清除退避，下一空轮从头计时', async progress => {
  const schedule = new SyncCloudSchedule(vi.fn())
  await schedule.track('cloud', Promise.resolve(empty))
  await schedule.track('cloud', Promise.resolve({ ...empty, ...progress }))
  expect(schedule.due('cloud', false)).toBe(true)
  await schedule.track('cloud', Promise.resolve(empty))
  expectWait(schedule, 2)
})

it('手动重置只影响指定端点，网络恢复重置全部端点', async () => {
  const schedule = new SyncCloudSchedule(vi.fn())
  await schedule.track('cloud', Promise.resolve(empty))
  await expect(schedule.track('other', Promise.reject(new Error('offline')))).rejects.toThrow('offline')
  schedule.reset('cloud')
  expect(schedule.due('cloud', false)).toBe(true)
  expect(schedule.due('other', true)).toBe(false)
  schedule.reset()
  expect(schedule.due('other', false)).toBe(true)
})

it('同空间连续写入从首次起合并 1.5 秒，关闭时清除各空间待触发的定时器', () => {
  const wake = vi.fn()
  const schedule = new SyncCloudSchedule(wake)
  schedule.changed('space')
  vi.advanceTimersByTime(CHANGE_DELAY_MS - 1)
  schedule.changed('space')
  expect(wake).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(wake).toHaveBeenCalledExactlyOnceWith('space')
  schedule.changed('space')
  schedule.changed('other')
  expect(vi.getTimerCount()).toBe(2)
  schedule.close()
  expect(vi.getTimerCount()).toBe(0)
  vi.advanceTimersByTime(CHANGE_DELAY_MS)
  expect(wake).toHaveBeenCalledOnce()
})
