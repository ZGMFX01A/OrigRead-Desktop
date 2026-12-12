import { createHash } from 'node:crypto'
import { statSync, type BigIntStats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { SyncServerError } from './server-error'

/** 校验和范围读取共用分块边界；返回任意子区间也须验证其所在的完整块。 */
const PAGE_BYTES = 256 * 1024

/** 仅用于已断开的传输，不把主动取消计为存储错误。 */
export class BlobCancelled extends Error {
  constructor() { super('Blob transfer cancelled') }
}

export interface BlobAccess {
  readonly cancelled: () => boolean
  readonly authorize: () => void
}

export interface BlobFile {
  readonly path: string
  readonly size: number
}

export interface BlobRange {
  readonly offset: number
  readonly length?: number
  readonly access?: BlobAccess
}

interface Digest {
  readonly hash: string
  readonly pages: readonly string[]
}

interface Verification {
  readonly readers: Set<() => boolean>
  readonly result: Promise<Digest>
}

/** 同一文件名可能被替换或原地重写。保留原生纳秒精度，同时核对打开句柄和目录项。 */
function version(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.birthtimeNs, info.ctimeNs, info.mtimeNs].join(':')
}

/** 只将真实缺失映射为缺件；权限和 I/O 故障由 HTTP 服务报告为内部错误。 */
function identify(file: BlobFile): string {
  const info = statSync(file.path, { bigint: true, throwIfNoEntry: false })
  if (!info) throw new SyncServerError(404, 'BLOB_MISSING', 'Missing Blob file')
  if (info.size !== BigInt(file.size)) throw corrupt()
  return version(info)
}

function corrupt(): SyncServerError {
  return new SyncServerError(409, 'BLOB_HASH', 'Durable blob is missing or corrupt')
}

/** 以文件版本为读边界，路径替换或同一打开句柄的内容变化都使本次结果失效。 */
async function readVersion<T>(file: BlobFile, expected: string, read: (handle: FileHandle) => Promise<T>): Promise<T> {
  const handle = await open(file.path, 'r')
  let result: T
  try {
    if (version(await handle.stat({ bigint: true })) !== expected) throw corrupt()
    result = await read(handle)
    if (version(await handle.stat({ bigint: true })) !== expected) throw corrupt()
  } finally { await handle.close() }
  if (identify(file) !== expected) throw corrupt()
  return result
}

/** 文件系统允许短读，只有提前 EOF 才意味着丢失已登记的字节。 */
async function readPage(handle: FileHandle, page: Buffer, offset: number): Promise<void> {
  let filled = 0
  while (filled < page.length) {
    const { bytesRead } = await handle.read(page, filled, page.length - filled, offset + filled)
    if (!bytesRead) throw new SyncServerError(500, 'BLOB_READ', 'Unexpected end of Blob')
    filled += bytesRead
  }
}

/** 只有全部订阅者都已断开才停止共享扫描。 */
function checkReaders(readers: Set<() => boolean>): void {
  for (const cancelled of readers) if (!cancelled()) return
  throw new BlobCancelled()
}

/** 一次顺序扫描同时得到协议要求的 SHA-256 和可独立核验的分块索引。 */
async function scan(file: BlobFile & { index: boolean }, stamp: string, readers: Set<() => boolean>): Promise<Digest> {
  return readVersion(file, stamp, async handle => {
    const hash = createHash('sha256')
    const pages: string[] = []
    const buffer = Buffer.allocUnsafe(Math.min(file.size, PAGE_BYTES))
    for (let offset = 0; offset < file.size; offset += PAGE_BYTES) {
      checkReaders(readers)
      const page = buffer.subarray(0, file.size - offset)
      await readPage(handle, page, offset)
      hash.update(page)
      if (file.index) pages.push(createHash('sha256').update(page).digest('hex'))
    }
    return { hash: hash.digest('hex'), pages }
  })
}

/** 暂存区只承诺已登记前缀，其散列不能作为正式文件证明。 */
export async function prefixDigest(file: BlobFile, access?: BlobAccess): Promise<string> {
  const readers = new Set([() => access?.cancelled() === true])
  return (await scan({ ...file, index: false }, identify(file), readers)).hash
}

/** 取出命中区间的整页并再次验页，时间戳粒度不足也不能返回损坏字节。 */
async function selectPages(handle: FileHandle, range: BlobRange, source: { size: number; digest?: Digest }): Promise<Buffer> {
  const { offset } = range
  const end = Math.min(source.size, offset + (range.length ?? source.size))
  const selected = Buffer.allocUnsafe(end - offset)
  if (!selected.length) return selected
  const buffer = Buffer.allocUnsafe(Math.min(source.size, PAGE_BYTES))
  for (let start = offset - offset % PAGE_BYTES; start < end; start += PAGE_BYTES) {
    if (range.access?.cancelled()) throw new BlobCancelled()
    const page = buffer.subarray(0, source.size - start)
    await readPage(handle, page, start)
    if (source.digest && createHash('sha256').update(page).digest('hex') !== source.digest.pages[start / PAGE_BYTES]) {
      throw corrupt()
    }
    page.copy(selected, Math.max(0, start - offset), Math.max(0, offset - start))
  }
  return selected
}

/** NAS 元数据不保证能检测静默损坏，证明只在同一轮扫描期间共享。 */
export class BlobIntegrity {
  private readonly scanning = new Map<string, Verification>()

  /** status 和重传 ACK 是整件持有证明，只可加入在途校验，不沿用早前的 Range 索引。 */
  async confirm(file: BlobFile, hash: string, access?: BlobAccess): Promise<void> {
    const stamp = identify(file)
    await this.verify({ ...file, hash, stamp }, access)
    if (identify(file) !== stamp) throw corrupt()
  }

  /** 完整副本每轮重验整件，最终发送的内容再核对本轮对应页。 */
  async read(file: BlobFile, hash: string | null, range: BlobRange): Promise<Buffer> {
    const stamp = identify(file)
    const digest = hash ? await this.verify({ ...file, hash, stamp }, range.access) : undefined
    if (range.offset > file.size) throw new SyncServerError(416, 'BLOB_OFFSET', 'Blob offset is beyond the durable prefix')
    if (identify(file) !== stamp) throw corrupt()
    return readVersion(file, stamp, handle => selectPages(handle, range, { size: file.size, digest }))
  }

  /** 索引只属于某一空间下的不可变版本；失败的扫描不得成为后续请求的证明。 */
  private async verify(file: BlobFile & { hash: string; stamp: string }, access?: BlobAccess): Promise<Digest> {
    const key = file.path + ':' + file.stamp
    const cancelled = () => access?.cancelled() === true
    const running = this.scanning.get(key)
    if (running && [...running.readers].some(active => !active())) {
      running.readers.add(cancelled)
      return running.result
    }
    const readers = new Set([cancelled])
    const result = scan({ ...file, index: true }, file.stamp, readers).then(digest => {
      if (digest.hash !== file.hash) throw corrupt()
      return digest
    })
    this.scanning.set(key, { readers, result })
    try { return await result }
    finally { if (this.scanning.get(key)?.result === result) this.scanning.delete(key) }
  }
}
