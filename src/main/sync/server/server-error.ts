export class SyncServerError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(`[${code}] ${message}`) }
}

/** 服务端持久化未完成，不能作为远端的业务拒绝返回。 */
export class ServerStorageError extends Error {}

/** SQLite 抛出的原始错误与回滚的组合错误仅写入服务端诊断。 */
export function isStorageFailure(error: unknown): boolean {
  if (error instanceof ServerStorageError || error instanceof AggregateError) return true
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ERR_SQLITE_ERROR'
}
