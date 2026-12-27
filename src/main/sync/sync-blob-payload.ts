import { createHash } from 'node:crypto'
import type { SyncBlobManifest, SyncPayloadBlobRef } from '../../shared/sync-protocol'

/** 远端文章完整正文只通过此字段传输清单哈希。 */
export const SYNC_ARTICLE_FULL_CONTENT_FIELD = 'fullContentHtml'
/** 区分正文引用与缩略图等其它文章附件。 */
export const SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND = 'article_full_content'

/** 已解码的业务操作直接复用载荷，避免再次解析包含正文的完整 JSON。 */
export function syncPayloadBlobRefs(payload: string | Readonly<Record<string, unknown>>): SyncPayloadBlobRef[] {
  const root = typeof payload === 'string' ? JSON.parse(payload) as Record<string, unknown> : payload
  const refs = root.blobRefs
  if (refs == null) return []
  if (!Array.isArray(refs)) throw new Error('Operation blobRefs must be an array')
  return refs.map(decodeReference)
}

/** 入口校验引用形状，清单完整性和字节校验仍由 Blob 存储负责。 */
function decodeReference(value: unknown): SyncPayloadBlobRef {
  if (!value || typeof value !== 'object') throw new Error('Invalid Operation Blob reference')
  const row = value as Partial<SyncPayloadBlobRef>
  if (typeof row.field !== 'string' || typeof row.referenceKind !== 'string' || !row.manifest || typeof row.manifest !== 'object') {
    throw new Error('Invalid Operation Blob reference')
  }
  return { field: row.field, referenceKind: row.referenceKind, manifest: decodeManifest(row.manifest) }
}

/** 保留旧版可省略的存储属性，缺少必要清单承诺则直接失败。 */
function decodeManifest(manifest: Partial<SyncBlobManifest>): SyncBlobManifest {
  if (typeof manifest.hash !== 'string' || typeof manifest.totalBytes !== 'number' || typeof manifest.durability !== 'string') {
    throw new Error('Invalid Operation Blob manifest')
  }
  return {
    hash: manifest.hash,
    totalBytes: manifest.totalBytes,
    mediaType: manifest.mediaType ?? null,
    compression: manifest.compression ?? null,
    encryptionInfoJson: manifest.encryptionInfoJson ?? null,
    availabilityPolicy: manifest.availabilityPolicy ?? 'LAZY',
    durability: manifest.durability,
    referenceCount: Number(manifest.referenceCount ?? 0)
  }
}

type TextReference = Pick<SyncPayloadBlobRef, 'field' | 'referenceKind'> &
  Pick<SyncBlobManifest, 'durability' | 'availabilityPolicy'>

/** 摘要和清单长度都按 UTF-8 字节计算，持久性由持有该字段的业务指定。 */
export function utf8TextBlobRef(text: string, options: TextReference): SyncPayloadBlobRef {
  const { field, referenceKind, durability, availabilityPolicy = 'LAZY' } = options
  const bytes = Buffer.from(text, 'utf8')
  return {
    field,
    referenceKind,
    manifest: {
      hash: createHash('sha256').update(bytes).digest('hex'),
      totalBytes: bytes.byteLength,
      mediaType: 'text/plain; charset=utf-8',
      compression: null,
      encryptionInfoJson: null,
      availabilityPolicy,
      durability,
      referenceCount: 0
    }
  }
}

/** 文章正文可重新获取，不承担 AI 历史原件的持久化义务。 */
export function articleFullContentBlobRef(text: string): SyncPayloadBlobRef {
  return utf8TextBlobRef(text, {
    field: SYNC_ARTICLE_FULL_CONTENT_FIELD,
    referenceKind: SYNC_ARTICLE_FULL_CONTENT_REFERENCE_KIND,
    durability: 'REHYDRATABLE'
  })
}
