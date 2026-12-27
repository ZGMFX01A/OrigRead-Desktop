import type { SyncDesktopRunResult, SyncEndpointKind } from '../../shared/sync-control'
import type { SyncSessionRunResult } from './sync-session-coordinator'

/** 正常积压沿用短间隔继续，失败交给已有维护/重连退避。 */
const CONTINUATION_MS = 1_000

export interface OutboundTarget {
  readonly endpointId: string
  readonly syncSpaceId: string
  readonly localAccountId: number
  readonly kind: SyncEndpointKind
  readonly lan: boolean
}

export interface OutboundAttempt {
  readonly target: OutboundTarget
  readonly signal: AbortSignal
  readonly onPause: (pause: () => Promise<void>) => void
}

type RunResult = SyncDesktopRunResult & Pick<SyncSessionRunResult, 'status'>
/** 轮询只取空闲机会，写入和恢复联网分别有不同的续跑条件。 */
export type SyncWake = 'timer' | 'online' | 'change'
type WaitingRun = {
  target: OutboundTarget
  signal?: AbortSignal
  beforeStart?: () => void
  cancel: () => void
  resolve: (result: RunResult) => void
  reject: (error: unknown) => void
}

interface Lane {
  readonly controller: AbortController
  readonly waiting: WaitingRun[]
  readonly target: OutboundTarget
  running?: Promise<void>
  pause?: () => Promise<void>
  timer?: ReturnType<typeof setTimeout>
  changedDuringRun?: boolean
}

/** 同一端点只允许一个实际执行者；停止时既等业务终态，也等传输释放。 */
export class SyncOutboundQueue {
  // endpoint_id 是配置表主键；等待期间仍须在执行时复核原账户和空间。
  private readonly lanes = new Map<string, Lane>()
  private closed = false

  constructor(private readonly execute: (attempt: OutboundAttempt) => Promise<RunResult>) {}

  /** 手动意图不借用已经固定目标的轮次，取消等待者只移除该意图。 */
  async manual(target: OutboundTarget, signal?: AbortSignal, beforeStart?: () => void): Promise<RunResult> {
    signal?.throwIfAborted()
    if (this.closed) throw new Error('Sync queue is closed')
    const lane = this.lanes.get(target.endpointId) ?? this.open(target)
    lane.controller.signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const cancel = (): void => {
        lane.waiting.splice(lane.waiting.indexOf(request), 1)
        reject(signal?.reason)
      }
      const request = { target, signal, resolve, reject, cancel, beforeStart }
      lane.waiting.push(request)
      signal?.addEventListener('abort', cancel, { once: true })
      if (!lane.running) this.advance(lane)
    })
  }

  /** 普通轮询跳过忙端点。写入晚于本轮切点时，合并成一次成功后续跑，不排队重试故障端点。 */
  async automatic(target: OutboundTarget, signal?: AbortSignal, wake: SyncWake = 'timer'): Promise<void> {
    const lane = this.lanes.get(target.endpointId)
    if (lane) {
      if (wake === 'change' && lane.running) lane.changedDuringRun = true
      // 旧连接可能在 online 事件之后才报错。保留一次新连接机会，已有等待者或续跑时复用它。
      if (wake !== 'online' || lane.waiting.length || lane.timer) return
    }
    await this.manual(target, signal)
  }

  /** 首个请求建立端点所有权，所有者持续到传输和历史都已释放。 */
  private open(target: OutboundTarget): Lane {
    const lane = { target, controller: new AbortController(), waiting: [] }
    this.lanes.set(target.endpointId, lane)
    return lane
  }

  /** 先占用端点，再执行会触发外部回调的准备工作；后到手动任务可以替代短续跑。 */
  private advance(lane: Lane): void {
    const request = lane.waiting.shift()
    if (!request) {
      if (!lane.timer) this.lanes.delete(lane.target.endpointId)
      return
    }
    request.signal?.removeEventListener('abort', request.cancel)
    clearTimeout(lane.timer)
    lane.timer = undefined
    lane.changedDuringRun = false
    lane.running = Promise.resolve().then(() => this.perform(lane, request))
  }

  /** 每次执行独立传递取消；即使失败也释放所有权，失败由对应调用方接收。 */
  private async perform(lane: Lane, request: WaitingRun): Promise<void> {
    const { target } = request
    const owner = lane.controller.signal
    const signal = request.signal ? AbortSignal.any([owner, request.signal]) : owner
    try {
      signal.throwIfAborted()
      // 手动探测完成后仍可能排队；首次真正启动前复核探测时的绑定。
      request.beforeStart?.()
      const result = await this.execute({ target, signal, onPause: pause => { lane.pause = pause } })
      signal.throwIfAborted()
      if (result.status === 'MORE_WORK' || lane.changedDuringRun) this.schedule(lane, request)
      request.resolve(result)
    } catch (error) {
      // 运行错误完整交还发起者；停止期间的复合清理错误还须交给退出调用者。
      request.reject(error)
      if (owner.aborted && error instanceof AggregateError) throw error
    } finally {
      lane.pause = undefined
      lane.running = undefined
      this.advance(lane)
    }
  }

  /** 续跑绑定原空间和取消源，定时器只在本轮无后继手动任务时保留。 */
  private schedule(lane: Lane, request: WaitingRun): void {
    const { target, signal } = request
    lane.timer = setTimeout(() => {
      this.lanes.delete(target.endpointId)
      if (signal?.aborted) return
      void this.automatic(target, signal).catch(error => console.error('Sync continuation failed:', error))
    }, CONTINUATION_MS)
    lane.timer.unref?.()
  }

  /** 删除、撤销只影响对应端点；已排队的请求尚未创建历史。 */
  async cancel(endpointId: string): Promise<void> {
    const lane = this.lanes.get(endpointId)
    if (!lane) return
    clearTimeout(lane.timer)
    lane.timer = undefined
    const reason = new Error('Sync endpoint stopped: ' + endpointId)
    for (const request of lane.waiting.splice(0)) {
      request.signal?.removeEventListener('abort', request.cancel)
      request.reject(reason)
    }
    lane.controller.abort(reason)
    if (!lane.running) this.lanes.delete(endpointId)
    await lane.running
  }

  /** 只向真正持有 LAN 会话的端点请求暂停，不能拿云会话代发。 */
  pauseLan(): Promise<void> {
    return finishAll(this.lanLanes().map(lane => lane.pause?.()), 'Remote snapshot cancellation failed')
  }

  /** 挂起或切网终止当前 LAN 代次，独立的云同步保留。 */
  stopLan(): Promise<void> {
    return finishAll(this.lanLanes().map(lane => this.cancel(lane.target.endpointId)), 'LAN synchronization cleanup failed')
  }

  /** 先封闭入口再发取消，关闭中发生的任何失败都不能跳过其他端点。 */
  close(): Promise<void> {
    this.closed = true
    return finishAll([...this.lanes.keys()].map(id => this.cancel(id)), 'Synchronization cleanup failed')
  }

  private lanLanes(): Lane[] {
    return [...this.lanes.values()].filter(lane => lane.target.lan)
  }
}

/** 关闭屏障必须等所有资源释放，且保留多个失败原因。 */
export async function finishAll(tasks: readonly (Promise<void> | undefined)[], message: string): Promise<void> {
  const results = await Promise.allSettled(tasks)
  const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
  if (errors.length) throw new AggregateError(errors, message)
}
