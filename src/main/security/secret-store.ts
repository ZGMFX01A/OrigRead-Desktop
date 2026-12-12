import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { writeDurableFile } from './durable-file'
import { requireSecureStorageBackend } from './secure-storage-backend'
import { backupCorruptFileAndThrow, writeAtomicTextFile } from '../storage/atomic-json-file'
import { redactSensitiveText } from './sensitive-text'
import { safeStorage } from 'electron'

export interface SecretStore {
  get(key: string): string
  put(key: string, value: string): void
  contains(key: string): boolean
  delete(key: string): void
  snapshot(): Readonly<Record<string, string>>
  restoreSnapshot(snapshot: Readonly<Record<string, string>>): void
}

export class ElectronSecretStore implements SecretStore {
  constructor(private readonly file: string, private readonly strict = false, private readonly requireSlot = false) {}

  get(key: string): string {
    const encoded = this.load()[key]
    if (!encoded && this.requireSlot && existsSync(this.file)) throw new Error('Existing Sync witness file is missing its ciphertext')
    if (!encoded) return ''
    try {
      requireSecureStorageBackend()
      return safeStorage.decryptString(Buffer.from(encoded, 'base64'))
    } catch (error) {
      // 只暴露脱敏后的后端错误，不把解密故障解释成凭据缺失。
      throw new Error(`无法解密已保存凭据：${redactSensitiveText(error instanceof Error ? error.message : String(error))}`)
    }
  }

  put(key: string, value: string): void {
    const data = this.load()
    const normalized = value.trim()
    if (!normalized) {
      delete data[key]
    } else {
      requireSecureStorageBackend()
      data[key] = safeStorage.encryptString(normalized).toString('base64')
    }
    this.write(data)
  }

  contains(key: string): boolean {
    return Boolean(this.load()[key])
  }

  delete(key: string): void {
    const data = this.load()
    delete data[key]
    this.write(data)
  }

  /** Opaque ciphertext snapshot used only for transactional rollback. */
  snapshot(): Readonly<Record<string, string>> {
    return { ...this.load() }
  }

  restoreSnapshot(snapshot: Readonly<Record<string, string>>): void {
    this.write({ ...snapshot })
  }

  private load(): Record<string, string> {
    if (!existsSync(this.file)) return {}
    const raw = readFileSync(this.file, 'utf8')
    try {
      const value: unknown = JSON.parse(raw)
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.getPrototypeOf(value) !== Object.prototype
        || Object.values(value).some((item) => typeof item !== 'string')) {
        throw new Error('密钥存储必须是字符串值的 plain object')
      }
      if (this.strict && ((this.requireSlot && Object.keys(value).length === 0)
        || Object.values(value).some(item => !item.trim()))) {
        throw new Error('Invalid encrypted Sync witness content')
      }
      return value as Record<string, string>
    } catch (error) {
      // 见证文件损坏时保留原件，阻止设备身份重建。
      if (this.strict) throw error
      backupCorruptFileAndThrow(this.file, '密钥存储文件', error)
    }
  }

  private write(value: Record<string, string>): void {
    // 只保留已成功读取的上一代密文；恢复必须显式核验，不能自动回退并重置身份。
    if (!this.strict) return writeAtomicTextFile(this.file, JSON.stringify(value, null, 2), 0o600)
    if (existsSync(this.file)) writeDurableFile(this.file + '.previous', readFileSync(this.file))
    writeDurableFile(this.file, JSON.stringify(value, null, 2))
    try { chmodSync(this.file, 0o600) } catch { /* safeStorage ciphertext remains protected if chmod is unsupported */ }
  }
}

export class MemorySecretStore implements SecretStore {
  private readonly values = new Map<string, string>()
  get(key: string): string { return this.values.get(key) ?? '' }
  put(key: string, value: string): void { value.trim() ? this.values.set(key, value.trim()) : this.values.delete(key) }
  contains(key: string): boolean { return this.values.has(key) }
  delete(key: string): void { this.values.delete(key) }
  snapshot(): Readonly<Record<string, string>> { return Object.fromEntries(this.values) }
  restoreSnapshot(snapshot: Readonly<Record<string, string>>): void {
    this.values.clear()
    for (const [key, value] of Object.entries(snapshot)) this.values.set(key, value)
  }
}

