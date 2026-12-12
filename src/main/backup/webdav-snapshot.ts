import { createHash, randomBytes } from 'node:crypto'
import type { Snapshot } from '../../shared/webdav'

export function fingerprint(raw: string) {
  const data = JSON.parse(raw)
  data.createdAtEpochMillis = 0
  const canonical = JSON.stringify(data, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
  return createHash('sha256').update(canonical).digest('hex')
}

export function snapshotName(time: number, kind: 'manual' | 'auto', id: string) {
  const stamp = new Date(time).toISOString().replace(/[-:]/g,'').slice(0,15) + 'Z'
  return ['origread-v1', stamp, kind, id, randomBytes(3).toString('hex')].join('-') + '.json'
}

export function snapshot(name: string, id: string, modified: number, size: number | null): Snapshot | null {
  if (name.startsWith('.') || !/\.json$/i.test(name) || /[\/\\\x00-\x1f\x7f-\x9f]/.test(name)) return null
  const match = /^origread-v1-(\d{8}T\d{6}Z)-(manual|auto)-([0-9a-f]{8})-[0-9a-f]{6}\.json$/.exec(name)
  if (match) {
    const date = match[1]!.replace(/(....)(..)(..T..)(..)(..Z)/, '$1-$2-$3:$4:$5')
    const time = Date.parse(date)
    if (Number.isFinite(time) && new Date(time).toISOString() === date.replace('Z','.000Z')) {
      return { name, kind: match[2] === 'auto' ? 'auto' : 'manual', local: match[3] === id, time, size }
    }
  }
  return { name, kind: 'external', local: false, time: modified, size }
}
