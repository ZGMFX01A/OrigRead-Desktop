import type { ConfigurationRestoreResult } from './configuration-backup'

export interface DavConnection {
  url: string
  username: string
  account: number | null
}

export interface DavSettings extends DavConnection {
  verified: boolean
  automatic: boolean
  unmetered: boolean
  retention: number
  pending: boolean
  waiting?: 'offline' | 'metered' | 'unknown'
  success?: { time: number; kind: 'manual' | 'auto' }
  failure?: { time: number; message: string }
}

export interface Snapshot {
  name: string
  kind: 'manual' | 'auto' | 'external'
  local: boolean
  time: number
  size: number | null
}

export type DavAction =
  | { type: 'status' | 'clear' | 'upload' | 'list' | 'dismiss' }
  | { type: 'test' | 'create'; connection: DavConnection; password: string }
  | { type: 'options'; automatic: boolean; unmetered: boolean; retention: number }
  | { type: 'inspect' | 'delete'; name: string }
  | { type: 'cancelPreview'; token: string }
  | { type: 'restore'; token: string; account: number; password: string }

export interface DavResult {
  settings: DavSettings
  password: 'saved' | 'missing' | 'unreadable'
  warning?: string
  error?: string
  message?: 'read_write_ok' | 'read_only' | 'directory_missing' | 'uploaded' | 'uploaded_direct'
  snapshots?: Snapshot[]
  preview?: {
    token: string
    sourceVersion: string
    createdAtEpochMillis: number
    feeds: number
    groups: number
    hasEncryptedSecrets: boolean
  }
  restored?: ConfigurationRestoreResult
}
