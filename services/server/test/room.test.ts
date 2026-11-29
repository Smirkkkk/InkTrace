import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tmpdir } from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import * as Y from 'yjs'
import * as encoding from 'lib0/encoding'
import { WebsocketProvider } from 'y-websocket'
import { createTextFile, fileById, listFiles, snapshot, textRuns } from '@inktrace/document-core'
import { createApp } from '../src/app'
import { MemoryStore } from '../src/store/memory'
import type { SessionKind } from '../src/store/types'

let app: ReturnType<typeof createApp>
let store: MemoryStore
let wsBase = ''
let n = 0
const providers: WebsocketProvider[] = []

beforeAll(async () => {
  store = new MemoryStore()
  app = createApp(store, {
    secret: 'test-secret',
    workerToken: 'w',
    dataDir: path.join(tmpdir(), 'inktrace-room-test'),
    assetsDir: path.join(__dirname, '../assets'),
    log: () => {},
  })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  wsBase = `ws://127.0.0.1:${(app.server.address() as { port: number }).port}/v1/rooms`
})

afterAll(async () => {
  for (const p of providers) p.destroy()
  await app.close()
})

async function waitFor(cond: () => boolean, ms = 4000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 15))
  }
}

async function makeDoc(state: 'ready' | 'initializing' = 'ready') {
  const id = `d${++n}x`
  await store.createProject({ id: 'p' + id, title: 't', owner_id: null })
  await store.createDocument({ id, project_id: 'p' + id, title: 't', state, source_name: null, source_sha256: null, source_bytes: null, created_by: null })
  return id
}

async function session(docId: string, kind: SessionKind, userId: string | null = null) {
  const s = await store.createSession({ id: `s${++n}x`, doc_id: docId, kind, user_id: userId, task_id: null, op_id: null })
  return { ...s, auth: app.sign({ typ: 'room', sid: s.id, exp: Date.now() + 60_000 }) }
}

async function connect(docId: string, s: { id: string; auth: string }) {
  const doc = new Y.Doc()
  const provider = new WebsocketProvider(wsBase, docId, doc, {
    WebSocketPolyfill: WebSocket as any,
    params: { session: s.id, auth: s.auth },
    disableBc: true,
  })
  providers.push(provider)
  await waitFor(() => provider.synced)
  return { doc, provider }
}

/** Write workspace files (what an importing system session does). */
function seed(doc: Y.Doc, files: Array<{ id: string; text: string }>) {
  doc.transact(() => {
    for (const f of files) createTextFile(doc, f.id + '.tex', f.text, f.id)
  })
}

const room = (docId: string) => app.rooms.loaded(docId)!
const textOf = (doc: Y.Doc, id: string) => fileById(doc, id)!.text!

async function seededDoc(files = [{ id: 'f1', text: '你好世界' }, { id: 'f2', text: '第二段' }]) {
  const docId = await makeDoc()
  const sys = await connect(docId, await session(docId, 'system'))
  seed(sys.doc, files)
  await waitFor(() => listFiles(room(docId).doc).length === files.length)
  return docId
}

function rawWrite(docId: string, s: { id: string; auth: string }, update: Uint8Array): Promise<number> {
  const ws = new WebSocket(`${wsBase}/${docId}?session=${s.id}&auth=${s.auth}`)
  return new Promise((resolve) => {
    ws.on('open', () => {
      const e = encoding.createEncoder()
      encoding.writeVarUint(e, 0)
      encoding.writeVarUint(e, 2)
      encoding.writeVarUint8Array(e, update)
      ws.send(encoding.toUint8Array(e))
      setTimeout(() => ws.close(1000), 400)
    })
    ws.on('close', (code) => resolve(code))
    ws.on('error', () => resolve(-1))
  })
}

function forgedEdit(base: Y.Doc, client: number, mutate: (d: Y.Doc) => void) {
  const d = new Y.Doc()
  // load the state first: Yjs would otherwise notice the id is in use and pick a new one
  Y.applyUpdate(d, Y.encodeStateAsUpdate(base))
  d.clientID = client
  let u!: Uint8Array
  d.on('update', (x: Uint8Array) => (u = x))
  mutate(d)
  return u
}

describe('room: authorship', () => {
  it('binds each client id to the session that first writes with it and attributes text', async () => {
    const docId = await seededDoc()
    const alice = await session(docId, 'human', 'u-alice')
    const a = await connect(docId, alice)
    textOf(a.doc, 'f1').insert(2, '甲')
    await waitFor(() => textOf(room(docId).doc, 'f1').toString() === '你好甲世界')
    const runs = textRuns(textOf(room(docId).doc, 'f1'))
    expect(runs.find((r) => r.text === '甲')?.client).toBe(a.doc.clientID)
    await room(docId).flush()
    const actors = await store.listActors(docId)
    expect(actors.find((x) => x.client_id === a.doc.clientID)).toMatchObject({ session_id: alice.id, kind: 'human', user_id: 'u-alice' })
  })

  it('refuses a write under a client id that belongs to another session', async () => {
    const docId = await seededDoc()
    const a = await connect(docId, await session(docId, 'human', 'u-a'))
    textOf(a.doc, 'f2').insert(0, 'A')
    await waitFor(() => textOf(room(docId).doc, 'f2').toString() === 'A第二段')
    const forged = forgedEdit(room(docId).doc, a.doc.clientID, (d) => textOf(d, 'f2').insert(0, '伪造'))
    const code = await rawWrite(docId, await session(docId, 'human', 'u-m'), forged)
    expect(code).toBe(4403)
    expect(textOf(room(docId).doc, 'f2').toString()).toBe('A第二段')
  })

  it('attributes server-side writes (applyAs) to their session and broadcasts them', async () => {
    const docId = await seededDoc()
    const a = await connect(docId, await session(docId, 'human', 'u-b'))
    const sys = await session(docId, 'revert', 'u-b')
    expect(room(docId).applyAs(sys, (d) => textOf(d, 'f1').insert(0, '服务端'))).toBe(true)
    await waitFor(() => textOf(a.doc, 'f1').toString() === '服务端你好世界')
    const client = textRuns(textOf(room(docId).doc, 'f1'))[0].client
    expect(room(docId).owners.get(client)).toBe(sys.id)
    room(docId).revokeSessions([sys.id])
    expect(() => room(docId).applyAs(sys, () => {})).toThrow(/revoked/)
  })

  it('refuses large client ids from a session that does not own them', async () => {
    const docId = await seededDoc()
    const owner = await session(docId, 'human', 'u-big')
    expect(await rawWrite(docId, owner, forgedEdit(room(docId).doc, 2 ** 32 + 7, (d) => textOf(d, 'f1').insert(0, 'a')))).toBe(1000)
    const other = forgedEdit(room(docId).doc, 2 ** 32 + 7, (d) => textOf(d, 'f1').insert(0, 'b'))
    expect(await rawWrite(docId, await session(docId, 'human', 'u-x'), other)).toBe(4403)
  })

  it('cuts off a revoked session and refuses it afterwards', async () => {
    const docId = await seededDoc()
    const s = await session(docId, 'human', 'u-revoked')
    const a = await connect(docId, s)
    textOf(a.doc, 'f1').insert(0, '一')
    await waitFor(() => textOf(room(docId).doc, 'f1').toString().startsWith('一'))
    const closed = new Promise<number>((r) => a.provider.ws?.addEventListener('close', (e: any) => r(e.code)))
    room(docId).revokeSessions([s.id])
    expect(await closed).toBe(4403)
    const late = forgedEdit(room(docId).doc, a.doc.clientID, (d) => textOf(d, 'f1').insert(0, '迟'))
    expect(await rawWrite(docId, s, late)).not.toBe(1000)
    expect(textOf(room(docId).doc, 'f1').toString().startsWith('迟')).toBe(false)
  })
})

describe('room: lifecycle', () => {
  it('admits only the importing session while the room is initializing', async () => {
    const docId = await makeDoc('initializing')
    const human = await session(docId, 'human', 'u-c')
    const err = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`${wsBase}/${docId}?session=${human.id}&auth=${human.auth}`)
      ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)))
      ws.on('open', () => resolve('open'))
      ws.on('error', () => {})
    })
    expect(err).toBe('423')
    const sys = await connect(docId, await session(docId, 'system'))
    seed(sys.doc, [{ id: 'b1', text: '导入中' }])
    await waitFor(() => listFiles(room(docId).doc).length === 1)
  })

  it('records where people are typing, and keeps the position as text moves', async () => {
    const docId = await seededDoc()
    const a = await connect(docId, await session(docId, 'human', 'u-d'))
    textOf(a.doc, 'f2').insert(2, '注')
    await waitFor(() => 'f2' in room(docId).activity())
    expect(room(docId).activity()['f2'][0].offset).toBe(2)
    expect(room(docId).activity()['f1']).toBeUndefined()
    room(docId).applyAs(await session(docId, 'system'), (d) => textOf(d, 'f2').insert(0, '前缀'))
    expect(room(docId).activity()['f2'][0].offset).toBe(4)
  })

  it('reloads a room from the update log with identical content', async () => {
    const docId = await seededDoc([{ id: 'x1', text: '第一段' }, { id: 'x2', text: '第二段' }])
    const a = await connect(docId, await session(docId, 'human', 'u-e'))
    textOf(a.doc, 'x2').insert(3, '（已改）')
    await waitFor(() => textOf(room(docId).doc, 'x2').toString() === '第二段（已改）')
    await room(docId).flush()
    const other = createApp(store, { secret: 'x', workerToken: 'y', dataDir: tmpdir(), assetsDir: tmpdir(), log: () => {} })
    const reloaded = await other.rooms.get(docId)
    expect(snapshot(reloaded.doc).texts.map((t) => t.text)).toEqual(['第一段', '第二段（已改）'])
    expect(reloaded.owners.get(a.doc.clientID)).toBeTruthy()
    await other.rooms.closeAll()
  })
})
