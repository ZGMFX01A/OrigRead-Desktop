import { randomBytes } from 'node:crypto'
import { entries } from './webdav-xml'
import { snapshot } from './webdav-snapshot'
import type { Snapshot } from '../../shared/webdav'

const xml = '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getlastmodified/></prop></propfind>'
const limit = 10 * 1024 * 1024
const nonce = () => randomBytes(6).toString('hex')

export class DavError extends Error {
  constructor(readonly status: number) {
    super(status ? 'WebDAV HTTP ' + status + ({401:'：请检查用户名和应用密码',403:'：权限不足',404:'：目录或文件不存在',429:'：请求过于频繁'}[status] ?? '') : 'WebDAV 网络连接失败，请检查网络、地址及 HTTPS 证书')
  }
}

export function directory(raw: string) {
  if (!/^https:\/\/[^/?#\\]+/i.test(raw.trim()) || /^https:\/\/[^/?#]*@/i.test(raw.trim())) throw new Error('请填写不含内嵌凭据的 HTTPS 目录地址')
  const url = new URL(raw.trim())
  if (url.username || url.password) throw new Error('请勿在地址中填写凭据')
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

function child(base: URL, name: string) {
  if (!name || /[\/\\\x00-\x1f\x7f-\x9f]/.test(name) || name === '.' || name === '..') throw new Error('文件名无效')
  const url = new URL(base)
  url.pathname += encodeURIComponent(name)
  return url
}

export class DavClient {
  private readonly auth: string
  constructor(private base: URL, username: string, password: string, private readonly send = fetch) {
    this.auth = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
  }

  private async request(method: string, url: URL, body?: string, extra: Record<string,string> = {}) {
    const headers = { Authorization: this.auth, ...(body ? {'Content-Type': (method === 'PROPFIND' ? 'application/xml' : 'application/json') + '; charset=utf-8'} : {}), ...extra }
    const signal = AbortSignal.timeout(method === 'DELETE' ? 5000 : 30000)
    for (let hops = 0; ; hops++) {
      const response = await this.send(url, { method, headers, body, signal, redirect: 'manual' }).catch(() => { throw new DavError(0) })
      const code = response.status
      if (method !== 'MOVE' && method !== 'DELETE' && [301,302,303,307,308].includes(code)) {
        await response.body?.cancel()
        const location = response.headers.get('location')
        const next = new URL(location || '', url)
        if (!location || hops >= 3 || next.origin !== url.origin || next.username || next.password) throw new Error('WebDAV 重定向被拒绝')
        url = next
        continue
      }
      const max = method === 'GET' && code === 200 ? limit : method === 'PROPFIND' && code === 207 ? 4 * 1024 * 1024 : 0
      if (!max) {
        await response.body?.cancel()
        return { code, url, text: '' }
      }
      const reader = response.body?.getReader()
      const chunks: Uint8Array[] = []
      let bytes = 0
      while (reader) {
        const part = await reader.read().catch(() => { throw new DavError(0) })
        if (part.done) break
        bytes += part.value.length
        if (bytes > max) {
          await reader.cancel()
          throw new Error('WebDAV 响应超过 ' + max / 1048576 + ' MB')
        }
        chunks.push(part.value)
      }
      const data = Buffer.concat(chunks)
      let charset = 'utf-8'
      if (method === 'PROPFIND') {
        if (data[0] === 0xfe && data[1] === 0xff) charset = 'utf-16be'
        else if (data[0] === 0xff && data[1] === 0xfe) charset = 'utf-16le'
        else charset = /charset=["']?([\w-]+)/i.exec(response.headers.get('content-type') ?? '')?.[1] ?? charset
      }
      return { code, url, text: new TextDecoder(charset).decode(data) }
    }
  }

  private async find(depth: '0' | '1') {
    const { code, url, text } = await this.request('PROPFIND', this.base, xml, { Depth: depth })
    if (code !== 207) throw new DavError(code)
    this.base = directory(url.href)
    return entries(text, this.base)
  }

  async test(create: boolean) {
    if (create) {
      const {code, url} = await this.request('MKCOL', this.base)
      if (![200,201,204,405].includes(code)) throw new DavError(code)
      this.base = directory(url.href)
    }
    const files = await this.find('0')
    if (!files.get('')?.folder) throw new Error('此 URL 未返回有效的 WebDAV 目录')
    const probe = child(this.base, '.origread-probe-' + nonce() + '.tmp')
    let cleanup: URL | undefined = probe
    try {
      const {code, url} = await this.request('PUT', probe, '{}')
      cleanup = code >= 200 && code < 300 ? url : undefined
      if ([403,405].includes(code)) return { url: this.base.href, writable: false }
      if (!cleanup || code === 207) throw new DavError(code)
      return { url: this.base.href, writable: true }
    } finally {
      if (cleanup) await this.remove(cleanup).catch(() => {})
    }
  }

  async list(id: string) {
    const snapshots: Snapshot[] = []
    const orphans: string[] = []
    for (const [name, file] of await this.find('1')) {
      if (!name || file.folder) continue
      const item = snapshot(name, id, file.modified, file.size)
      if (item) snapshots.push(item)
      if (/^\.origread-uploading-[0-9a-f]{12}\.tmp$/.test(name) && file.modified && file.modified < Date.now() - 86400000) orphans.push(name)
    }
    return { snapshots: snapshots.sort((a,b) => b.time - a.time), orphans }
  }

  async download(name: string) {
    const {code, text} = await this.request('GET', child(this.base, name))
    if (code !== 200) throw new DavError(code)
    return text
  }

  delete(name: string) { return this.remove(child(this.base, name)) }

  private async remove(url: URL) {
    const {code} = await this.request('DELETE', url)
    if (![200,204,404].includes(code)) throw new DavError(code)
  }

  async upload(name: string, content: string) {
    if (Buffer.byteLength(content) > limit) throw new Error('配置备份超过 10 MB')
    let temp = child(this.base, '.origread-uploading-' + nonce() + '.tmp')
    let published = false
    let target: URL
    try {
      const put = await this.request('PUT', temp, content)
      temp = put.url
      if (put.code < 200 || put.code >= 300 || put.code === 207) throw new DavError(put.code)
      const parent = new URL(temp)
      parent.pathname = parent.pathname.slice(0, parent.pathname.lastIndexOf('/') + 1)
      target = child(parent, name)
      const {code} = await this.request('MOVE', temp, undefined, { Destination: target.href, Overwrite: 'F' })
      published = [200,201,204].includes(code)
      if (published) return 'uploaded' as const
      if (![405,501,502].includes(code) && !(code >= 300 && code < 400)) throw new DavError(code)
    } finally {
      if (!published) await this.remove(temp).catch(() => {})
    }
    const {code} = await this.request('PUT', target, content, { 'If-None-Match': '*' })
    if (code < 200 || code >= 300 || code === 207) throw new DavError(code)
    return 'uploaded_direct' as const
  }
}
