export class SyncServerError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(`[${code}] ${message}`) }
}
