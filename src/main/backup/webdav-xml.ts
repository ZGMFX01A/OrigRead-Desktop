import { DOMParser } from 'linkedom'

type XmlElement = ReturnType<DOMParser['parseFromString']>['documentElement']
function elements(node: XmlElement, tag: string) {
  return Array.from(node.children).filter(el => {
    const parts = el.tagName.split(':')
    if (parts.pop() !== tag) return false
    const attr = parts.length ? 'xmlns:' + parts[0] : 'xmlns'
    for (let parent: typeof el | null = el; parent; parent = parent.parentElement) {
      if (parent.hasAttribute(attr)) return parent.getAttribute(attr) === 'DAV:'
    }
    return false
  })
}

export function entries(body: string, base: URL) {
  if (/<!DOCTYPE|<!ENTITY/i.test(body)) throw new Error('WebDAV XML 无效')
  const root = new DOMParser().parseFromString(body, 'text/xml').documentElement
  if (!root || root.tagName.split(':').pop() !== 'multistatus') throw new Error('WebDAV 返回的不是目录清单')
  const files = new Map<string, { folder: boolean; modified: number; size: number | null }>()
  const prefix = decodeURIComponent(base.pathname)
  for (const item of elements(root, 'response')) {
    const href = elements(item, 'href')[0]?.textContent?.trim()
    if (!href) continue
    let path: string
    try {
      const url = new URL(href, base)
      if (url.origin !== base.origin || url.username || url.password) continue
      path = decodeURIComponent(url.pathname)
    } catch { continue }
    const self = path === prefix || path + '/' === prefix
    if (!self && !path.startsWith(prefix)) continue
    const name = self ? '' : path.slice(prefix.length)
    if (/[\/\\\x00-\x1f\x7f-\x9f]/.test(name)) continue
    const props = elements(item,'propstat').filter(stat => /^HTTP\/\d+(?:\.\d+)?\s+200(?:\s|$)/.test(elements(stat,'status')[0]?.textContent?.trim() ?? ''))
      .flatMap(stat => elements(stat,'prop'))
    if (!props.length) continue
    const prop = (tag: string) => props.flatMap(p => elements(p, tag))[0]
    const types = props.flatMap(p => elements(p, 'resourcetype'))
    if (!types.length && !path.endsWith('/')) continue
    const size = Number(prop('getcontentlength')?.textContent ?? NaN)
    files.set(name, {
      folder: path.endsWith('/') || types.some(type => elements(type,'collection').length > 0),
      modified: Date.parse(prop('getlastmodified')?.textContent ?? '') || 0,
      size: Number.isSafeInteger(size) && size >= 0 ? size : null
    })
  }
  return files
}
