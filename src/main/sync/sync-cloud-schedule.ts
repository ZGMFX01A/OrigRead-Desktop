import type { SyncDesktopRunResult } from '../../shared/sync-control'

/** 云端检查复用本地维护的分钟时钟。 */
const MINUTE_MS = 60_000
/** 连续空轮或失败按倍数延长间隔，最长等待 15 分钟。 */
const MAX_INTERVAL_MS = 15 * MINUTE_MS
/** 合并同一批导入或阅读操作，持续写入也不会无限推迟第一次上传。 */
const CHANGE_DELAY_MS = 1_500

interface Wait { until: number; interval: number; failed: boolean }

/** 每个服务器独立退避。用户写入只打断空闲等待，不绕过故障退避。 */
export class SyncCloudSchedule {
  private readonly waits = new Map<string, Wait>()
  private readonly changes = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly wake: (space: string) => void) {}

  /** 业务事务只登记一次定时器，不在写锁内枚举端点。 */
  changed(space: string): void {
    if (this.changes.has(space)) return
    const timer = setTimeout(() => {
      this.changes.delete(space)
      this.wake(space)
    }, CHANGE_DELAY_MS)
    timer.unref?.()
    this.changes.set(space, timer)
  }

  /** 维护时钟负责补偿；本地修改允许空闲端点提前同步。 */
  due(id: string, changed: boolean): boolean {
    const wait = this.waits.get(id)
    return !wait || wait.until <= Date.now() || (changed && !wait.failed)
  }

  /** 仅实际运行的轮次改变节奏；队列跳过忙端点不算空轮，积压由原队列续跑。 */
  async track<T extends SyncDesktopRunResult>(id: string, task: Promise<T>): Promise<T> {
    try {
      const result = await task
      if (result.status === 'MORE_WORK' || result.pushedOperationIds.length || result.pulledOperationIds.length ||
          result.appliedOperationIds.length || result.blobBytesSent || result.blobBytesReceived) {
        this.reset(id)
      } else this.defer(id, false)
      return result
    } catch (error) {
      // 网络、5xx 等失败仍由原任务写入诊断并返回，不重复刷历史。
      this.defer(id, true)
      throw error
    }
  }

  /** 空闲与失败分开计时，不能把长时间空闲累积成首次失败的等待。 */
  private defer(id: string, failed: boolean): void {
    const last = this.waits.get(id)
    const previous = last?.failed === failed ? last.interval : MINUTE_MS
    const interval = Math.min(previous * 2, MAX_INTERVAL_MS)
    this.waits.set(id, { until: Date.now() + interval, interval, failed })
  }

  /** 手动发起只重置当前端点，网络恢复时重置所有端点。 */
  reset(id?: string): void {
    if (id === undefined) this.waits.clear()
    else this.waits.delete(id)
  }

  /** 退出后不允许延迟事件访问已关闭的数据库。 */
  close(): void {
    for (const timer of this.changes.values()) clearTimeout(timer)
    this.changes.clear()
  }
}
