/** 云端点在发起时已知 ID，LAN 端点必须等 TLS 身份挑战后再核验。 */
export interface EndpointProbe {
  readonly signal: AbortSignal
  readonly requireCurrent: (endpointId: string) => void
}

/** 删除引起的探测失效是用户操作，不是设备离线或网络故障。 */
export class EndpointProbeRemovedError extends Error {}

/** 非协议入口（初始化、发现、配对）持有数据库的时间可能跨越网络和 Worker 等待。 */
export class SyncApplicationLifetime {
  private readonly application = new AbortController()
  private readonly tasks = new Map<Promise<unknown>, boolean>()
  private readonly probes = new Set<(endpointId: string) => void>()
  private lan = new AbortController()

  /** 关闭后在任何读取账户或配置之前拒绝新任务。 */
  requireOpen(lan = false): void {
    this.application.signal.throwIfAborted()
    if (lan) this.lan.signal.throwIfAborted()
  }

  /** 保留实际执行 Promise，调用方接收原结果，退出只等待其完成。 */
  async use<T>(lan: boolean, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.requireOpen(lan)
    const signal = lan ? this.lan.signal : this.application.signal
    const task = action(signal)
    this.tasks.set(task, lan)
    try {
      return await task
    } finally {
      this.tasks.delete(task)
    }
  }

  /** 端点删除立即中止已知目标的初始化，尚未识别设备的探测只作废命中的结果。 */
  async probe<T>(scope: { lan: boolean; endpointId?: string; signal?: AbortSignal },
    action: (probe: EndpointProbe) => Promise<T>): Promise<T> {
    const removed = new Set<string>()
    const controller = scope.endpointId ? new AbortController() : undefined
    const invalidate = (id: string): void => {
      if (scope.lan) removed.add(id)
      if (scope.endpointId === id) controller?.abort(new EndpointProbeRemovedError('Sync endpoint removed: ' + id))
    }
    this.probes.add(invalidate)
    try {
      return await this.use(scope.lan, owner => {
        const signals = [owner]
        if (scope.signal) signals.push(scope.signal)
        if (controller) signals.push(controller.signal)
        return action({
          signal: AbortSignal.any(signals),
          requireCurrent: id => {
            if (removed.has(id)) throw new EndpointProbeRemovedError('Sync endpoint removed during probe: ' + id)
          }
        })
      })
    } finally {
      this.probes.delete(invalidate)
    }
  }

  /** 仅通知当前仍在执行的操作；同一 ID 随后可重新连接。 */
  invalidateProbes(endpointId: string): void {
    for (const invalidate of this.probes) invalidate(endpointId)
  }

  /** 换网后尚未返回的探测结果不得创建旧地址或触发同步。 */
  async stopLan(): Promise<void> {
    this.lan.abort(new Error('LAN runtime stopped'))
    await Promise.allSettled([...this.tasks].filter(([, lan]) => lan).map(([task]) => task))
  }

  /** 监听生命周期已完全停止后，仍允许用户主动发起下一次手动连接。 */
  resetLan(): void {
    if (!this.application.signal.aborted) this.lan = new AbortController()
  }

  /** 先关入口再等待；业务拒绝由原调用者处理，不用拒绝提前结束关闭屏障。 */
  async close(): Promise<void> {
    this.application.abort(new Error('Sync service is closed'))
    this.lan.abort(this.application.signal.reason)
    await Promise.allSettled(this.tasks.keys())
  }
}
