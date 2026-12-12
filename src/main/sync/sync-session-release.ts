/** 运行历史与端点诊断共享原有消息长度。 */
const MAX_ERROR_LENGTH = 1_000

/** 业务通知、传输和快照租约都必须释放；清理失败不能掩盖网络、业务或持久化错误。 */
export async function withRelease<T>(action: () => Promise<T>, release: () => void | Promise<void>): Promise<T> {
  const errors: unknown[] = []
  try {
    return await action()
  } catch (error) {
    // 先保留原始失败，正常清理时原样抛回。
    errors.push(error)
    throw error
  } finally {
    try { await release() } catch (error) {
      // 单独标识释放失败，使关闭屏障也能报告它。
      errors.push(error)
      throw new AggregateError(errors, errors.map(errorMessage).join('; '))
    }
  }
}

/** 诊断字段长度有限，原始异常仍由上层保留。 */
export function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH)
}
