import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createConfigurationBackupFixture } from '../../../tests/helpers/configuration-backup-test-support'
import { AccountRepository } from '../accounts/account-repository'
import { LibraryRepository } from '../database/library-repository'
import { ConfigurationBackupService } from './configuration-backup-service'
import { entries } from './webdav-xml'
import { fingerprint, snapshot } from './webdav-snapshot'
import { DavClient, directory } from './webdav-client'
import { WebDavSettingsRepository } from './webdav-settings-repository'
import * as storage from '../storage/atomic-json-file'
import type { NetworkCost } from './webdav-network'
import type { DavSettings } from '../../shared/webdav'
import { WebDavService } from './webdav-service'

const connection = {url:'https://dav.example/reader/',username:'user',account:null}
const base = directory(connection.url)
const response = (name: string) => '<d:response><d:href>' + name + '</d:href><d:propstat><d:prop><d:resourcetype>' +
  (name.endsWith('/') ? '<d:collection/>' : '') + '</d:resourcetype><d:getlastmodified>Sat, 01 Jan 2022 12:00:00 GMT</d:getlastmodified></d:prop>' +
  '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
const listing = (names: string[]) => '<d:multistatus xmlns:d="DAV:">' + ['/reader/',...names].map(response).join('') + '</d:multistatus>'
const cleanup: Array<() => void> = []
afterEach(() => {
  cleanup.splice(0).forEach(fn => fn())
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function fixture(options: {cost?: () => Promise<NetworkCost>; changed?: (s: DavSettings) => void; onMove?: () => void} = {}) {
  const dir = mkdtempSync(join(tmpdir(),'origread-webdav-'))
  const f = createConfigurationBackupFixture(dir)
  const db = f.database.connection
  const accounts = new AccountRepository(db,f.secrets)
  const files = new Map<string,string>()
  let failures = 0
  const send: typeof fetch = async (url, init) => {
    const name = new URL(String(url)).pathname.slice('/reader/'.length)
    if (init?.method === 'PROPFIND') return new Response(listing([...files.keys()]),{status:207})
    if (init?.method === 'DELETE') files.delete(name)
    if (init?.method === 'GET') return new Response(files.get(name))
    if (init?.method === 'PUT') {
      if (failures) { failures--; return new Response(null,{status:503}) }
      files.set(name,String(init.body))
    }
    if (init?.method === 'MOVE') {
      options.onMove?.()
      const target = new URL(new Headers(init.headers).get('Destination')!)
      files.set(target.pathname.slice('/reader/'.length),files.get(name)!)
      files.delete(name)
    }
    return new Response(null,{status:201})
  }
  const service = new WebDavService(dir,db,f.secrets,accounts,id => new ConfigurationBackupService(
    '1',new LibraryRepository(db,undefined,id),f.settings,f.websiteRules,f.jsonRules,f.filters,f.websitePreferences,f.rssHub,
    f.translation,f.ai,new AccountRepository(db,f.secrets,id),f.skills,f.quickMessages,f.customization,
    f.webSearch,f.mcpRemote,f.mcpLocal,db,f.secrets
  ),() => true,{send, ...options})
  cleanup.push(() => { service.stop(); f.database.close(); rmSync(dir,{recursive:true,force:true}) })
  return {dir,f,accounts,files,service,failOnce:()=>{ failures = 1 }}
}

it('recognizes only valid Android timestamps and direct children; keeps nested timestamps in the fingerprint', () => {
  const item = 'origread-v1-20240229T040506Z-auto-12345678-abcdef.json'
  expect(snapshot(item,'12345678',0,3)).toMatchObject({kind:'auto',local:true,time:Date.UTC(2024,1,29,4,5,6)})
  expect(snapshot(item.replace('2024','2023'),'12345678',1,3)?.kind).toBe('external')
  expect([...entries(listing(['a+b%20test.JSON','a%2fb.json','../other.json','https://else.example/reader/b.json']),base).keys()]).toEqual(['','a+b test.JSON'])
  expect(fingerprint('{"createdAtEpochMillis":2,"foo":1}')).toBe(fingerprint('{"foo":1,"createdAtEpochMillis":3}'))
  expect(fingerprint('{"foo":{"createdAtEpochMillis":1}}')).not.toBe(fingerprint('{"foo":{"createdAtEpochMillis":2}}'))
})

it('blocks cross-origin and DELETE redirects and uses a conditional PUT when MOVE is unavailable',async () => {
  expect(() => directory('http://dav.example/')).toThrow()
  const redirect = vi.fn(async () => Response.redirect('https://else.example/'))
  const blocked = new DavClient(base,'user','pass',redirect)
  await expect(blocked.download('a.json')).rejects.toThrow()
  await expect(blocked.delete('b.json')).rejects.toThrow()
  expect(redirect).toHaveBeenCalledTimes(2)
  const requests: RequestInit[] = []
  const client = new DavClient(base,'user','pass',async (_,init) => {
    requests.push(init!)
    return new Response(null,{status:init!.method === 'MOVE' ? 405 : 201})
  })
  expect(await client.upload('a.json','{}')).toBe('uploaded_direct')
  expect(requests.map(r => r.method)).toEqual(['PUT','MOVE','DELETE','PUT'])
  expect(new Headers(requests.at(-1)!.headers).get('If-None-Match')).toBe('*')
})

it('exports a bound account without switching and restores only the inspected bytes to the chosen account',async () => {
  const {f,accounts,files,service} = fixture()
  const other = accounts.add({type:'local',name:'Second'})
  f.library.upsertGroup({id:'bound',name:'Bound',isDefault:false,sortOrder:2})
  accounts.switchTo(1)
  const r = await service.run({type:'test',connection:{...connection,account:other.id},password:'test-secret'})
  expect(r.settings.verified).toBe(true)
  expect(JSON.stringify(r)).not.toContain('test-secret')
  expect((await service.run({type:'test',connection:{...connection,url:'https://other.example/'},password:''})).error).toBeTruthy()
  expect((await service.run({type:'upload'})).message).toBe('uploaded')
  const [name,raw] = [...files][0]!
  expect(raw).not.toContain('test-secret')
  expect(JSON.parse(raw)).toMatchObject({subscriptions:{sourceAccountId:other.id},encryptedSecrets:null})
  expect(accounts.currentId()).toBe(1)
  const {preview} = await service.run({type:'inspect',name})
  files.set(name,'invalid')
  accounts.switchTo(other.id)
  expect((await service.run({type:'restore',account:1,password:'',token:preview!.token})).restored?.groupsAdded).toBe(1)
  expect(accounts.currentId()).toBe(other.id)
  expect(f.library.listGroupsForAccount(1).map(g => g.name)).toContain('Bound')
})

it('deduplicates, debounces, retries and prunes only this installation’s old automatic backups and stale uploads',async () => {
  vi.useFakeTimers()
  const {service,f,files,failOnce} = fixture()
  await service.run({type:'test',connection,password:'test'})
  await service.run({type:'options',automatic:true,unmetered:false,retention:1})
  await vi.advanceTimersByTimeAsync(0)
  const first = [...files.keys()][0]!
  expect(first).toContain('-auto-')
  const manual = first.replace('-auto-','-manual-')
  const other = 'origread-v1-20210101T000000Z-auto-' + (first.includes('-fafafafa-') ? 'babababa' : 'fafafafa') + '-123456.json'
  files.set(manual,'{}')
  files.set(other,'{}')
  files.set('.origread-uploading-aaaaaaaaaaaa.tmp','')
  files.set('external.json','')
  await vi.advanceTimersByTimeAsync(40000)
  expect(files.size).toBe(5)
  f.settings.update({language:'zh'})
  await vi.advanceTimersByTimeAsync(20000)
  f.settings.update({language:'en'})
  failOnce()
  await vi.advanceTimersByTimeAsync(29999)
  expect((await service.run({type:'status'})).settings.failure).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1)
  expect((await service.run({type:'status'})).settings.failure?.message).toContain('503')
  await vi.advanceTimersByTimeAsync(30000)
  expect((await service.run({type:'status'})).settings.pending).toBe(false)
  expect(files.has(first)).toBe(false)
  expect([...files.keys()]).toEqual([manual,other,'external.json',expect.stringContaining('-auto-')])
})

const enable = {type:'options',automatic:true,unmetered:false,retention:10} as const
const testConnection = {type:'test',connection,password:'test'} as const

it('preserves the original settings and a recovery copy when the saved file is damaged', () => {
  const {dir,f} = fixture()
  const path = join(dir,'webdav.json')
  writeFileSync(path,'{"id":"abc')
  expect(() => new WebDavSettingsRepository(dir,f.secrets)).toThrow(/损坏/)
  expect(readFileSync(path,'utf8')).toBe('{"id":"abc')
  const copy = readdirSync(dir).find(name => name.startsWith('webdav.json.corrupt-'))
  expect(readFileSync(join(dir,copy!),'utf8')).toBe('{"id":"abc')
})

it.each(['test','clear'] as const)('rolls back secret changes when %s cannot persist settings', async type => {
  const {service,f} = fixture()
  const original = await service.run(testConnection)
  const before = f.secrets.snapshot()
  vi.spyOn(storage,'writeAtomicTextFile').mockImplementationOnce(() => {throw new Error('disk full')})
  const result = await service.run(type === 'test' ? {...testConnection,password:'replacement'} : {type})
  expect(result.error).toBe('disk full')
  expect(result.settings).toEqual(original.settings)
  expect(f.secrets.snapshot()).toEqual(before)
})

it('rejects a cancelled preview without invalidating a newer one',async () => {
  const {service,files} = fixture()
  await service.run(testConnection)
  await service.run({type:'upload'})
  const name = [...files.keys()][0]!
  const {preview} = await service.run({type:'inspect',name})
  const token = preview!.token
  await service.run({type:'cancelPreview',token})
  expect((await service.run({type:'restore',token,account:1,password:''})).error).toBeTruthy()
  const fresh = await service.run({type:'inspect',name})
  await service.run({type:'cancelPreview',token})
  expect((await service.run({type:'restore',token:fresh.preview!.token,account:1,password:''})).restored).toBeDefined()
})

it('notifies the UI of unknown and metered networks, then resumes when unmetered',async () => {
  vi.useFakeTimers()
  const changed = vi.fn()
  let cost: NetworkCost = 'unknown'
  const {service,files} = fixture({cost:async () => cost,changed})
  await service.run(testConnection)
  await service.run({...enable,unmetered:true})
  await vi.advanceTimersByTimeAsync(0)
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({waiting:'unknown',pending:true}))
  cost = 'metered'
  await vi.advanceTimersByTimeAsync(30000)
  expect(files.size).toBe(0)
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({waiting:'metered'}))
  cost = 'unmetered'
  await vi.advanceTimersByTimeAsync(30000)
  expect(files.size).toBe(1)
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({pending:false,waiting:undefined}))
})

it('queues edits made during upload, ignores unrelated SQLite changes and suppresses remote restore writes',async () => {
  vi.useFakeTimers()
  let moves = 0
  const {service,f,files} = fixture({onMove:() => { if (++moves === 1) f.settings.update({language:'zh'}) }})
  await service.run(testConnection)
  await service.run(enable)
  await vi.advanceTimersByTimeAsync(0)
  expect((await service.run({type:'status'})).settings.pending).toBe(true)
  await vi.advanceTimersByTimeAsync(30000)
  expect(files.size).toBe(2)
  const name = [...files.keys()][0]!
  const {preview} = await service.run({type:'inspect',name})
  const restored = await service.run({type:'restore',token:preview!.token,account:1,password:''})
  expect(restored.restored).toBeDefined()
  f.database.connection.exec('UPDATE accounts SET updated_at=1')
  f.database.connection.prepare('INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?)')
    .run('llm.mcp.tool-catalog','{}',Date.now())
  await vi.advanceTimersByTimeAsync(0)
  expect((await service.run({type:'status'})).settings.pending).toBe(false)
  await vi.advanceTimersByTimeAsync(31000)
  expect(moves).toBe(2)
})

it('reports a failed baseline write separately from a successful restore',async () => {
  const {service,files} = fixture()
  await service.run(testConnection)
  await service.run({type:'upload'})
  const {preview} = await service.run({type:'inspect',name:[...files.keys()][0]!})
  const write = storage.writeAtomicTextFile
  vi.spyOn(storage,'writeAtomicTextFile').mockImplementation((path,...args) => {
    if (path.endsWith('webdav.json')) throw new Error('disk full')
    write(path,...args)
  })
  const r = await service.run({type:'restore',account:1,password:'',token:preview!.token})
  expect(r.restored).toBeDefined()
  expect(r.warning).toContain('disk full')
})

it('retries a failed export without waiting for another edit or acknowledging its content', async () => {
  vi.useFakeTimers()
  const {service,files} = fixture()
  await service.run(testConnection)
  const exporter = vi.spyOn(ConfigurationBackupService.prototype,'exportBackup')
    .mockRejectedValueOnce(new Error('export interrupted'))
  await service.run(enable)
  await vi.advanceTimersByTimeAsync(0)
  expect((await service.run({type:'status'})).settings).toMatchObject({
    pending:true, failure:{message:'export interrupted'}
  })
  expect(files.size).toBe(0)
  await vi.advanceTimersByTimeAsync(30000)
  expect(exporter).toHaveBeenCalledTimes(2)
  expect(files.size).toBe(1)
  expect((await service.run({type:'status'})).settings.failure).toBeUndefined()
})
