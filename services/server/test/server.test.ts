import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import * as Y from 'yjs'
import * as encoding from 'lib0/encoding'
import { WebsocketProvider } from 'y-websocket'
import { blockRuns, findBlock, listBlocks } from '@inktrace/document-core'
import { createApp } from '../src/app'
import { MemoryStore } from '../src/store/memory'

const WORKER = 'worker-secret'
let app: ReturnType<typeof createApp>
let store: MemoryStore
let base = ''
let wsBase = ''
const providers: WebsocketProvider[] = []

beforeAll(async () => {
  store = new MemoryStore()
  app = createApp(store, { secret: 'test-secret', workerToken: WORKER, activeEditMs: 300, log: () => {} })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  const port = (app.server.address() as { port: number }).port
  base = `http://127.0.0.1:${port}`
  wsBase = `ws://127.0.0.1:${port}/v1/rooms`
})

afterAll(async () => {
  for (const p of providers) p.destroy()
  await app.close()
})

async function api(path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const r = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: 'Bearer ' + opts.token } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })
  const j = await r.json()
  if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status })
  return j
}

const login = async (name: string) => (await api('/v1/dev/login', { body: { name } })).token as string

async function waitFor(cond: () => boolean, ms = 3000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 15))
  }
}

async function connect(token: string, docId: string) {
  const s = await api(`/v1/docs/${docId}/sessions`, { token, body: {} })
  const doc = new Y.Doc()
  doc.clientID = s.client_id
  const provider = new WebsocketProvider(wsBase, docId, doc, {
    WebSocketPolyfill: WebSocket as any,
    params: { session: s.session_id, token },
    disableBc: true,
  })
  providers.push(provider)
  await waitFor(() => provider.synced)
  return { doc, provider, session: s as { session_id: string; client_id: number } }
}

const serverDoc = (docId: string) => app.rooms.loaded(docId)!.doc
const textOf = (doc: Y.Doc, idx = 0) => listBlocks(doc)[idx]?.text
const xtOf = (doc: Y.Doc, id: string) => findBlock(doc, id)!.el.toArray()[0] as Y.XmlText

async function newDoc(token: string, paragraphs: string[]) {
  return (await api('/v1/docs', { token, body: { title: 't', paragraphs } })).doc.id as string
}

async function startTask(token: string, docId: string, find: string, replace: string) {
  const { task } = await api(`/v1/docs/${docId}/tasks`, { token, body: { kind: 'replace_term', find, replace } })
  const claimed = await api('/v1/worker/claim', { token: WORKER, body: {} })
  expect(claimed.task.id).toBe(task.id)
  return claimed.task as { id: string; epoch: number; actor_client: number }
}

async function op(docId: string, task: { id: string; epoch: number }, opId: string, find: string, replace: string, hash?: string) {
  const { blocks } = await api(`/v1/docs/${docId}/blocks`, { token: WORKER })
  const b = blocks.find((x: { text: string }) => x.text.includes(find)) ?? blocks[0]
  const index = b.text.indexOf(find)
  const { receipt } = await api(`/v1/docs/${docId}/ops`, {
    token: WORKER,
    body: {
      op_id: opId,
      task_id: task.id,
      task_epoch: task.epoch,
      op: { kind: 'replace_text', block_id: b.id, expected_block_hash: hash ?? b.hash, index, length: find.length, expected_text: find, text: replace },
    },
  })
  return receipt
}

describe('collaboration room', () => {
  it('syncs two people and attributes each character to its session', async () => {
    const ta = await login('alice')
    const tb = await login('bob')
    const docId = await newDoc(ta, ['你好世界'])
    const a = await connect(ta, docId)
    const b = await connect(tb, docId)
    const id = listBlocks(a.doc)[0].id
    xtOf(a.doc, id).insert(2, '甲')
    xtOf(b.doc, id).insert(0, '乙')
    await waitFor(() => textOf(a.doc) === textOf(b.doc) && textOf(a.doc)!.length === 6)
    await waitFor(() => textOf(serverDoc(docId)) === textOf(a.doc))
    const runs = blockRuns(findBlock(serverDoc(docId), id)!.el)
    const by = (c: number) => runs.filter((r) => r.client === c).map((r) => r.text).join('')
    expect(by(a.session.client_id)).toBe('甲')
    expect(by(b.session.client_id)).toBe('乙')
  })

  it('rejects an update that uses a client id the server did not assign', async () => {
    const t = await login('mallory')
    const docId = await newDoc(t, ['原文'])
    const s = await api(`/v1/docs/${docId}/sessions`, { token: t, body: {} })
    await app.rooms.get(docId)
    const before = textOf(serverDoc(docId))
    const forged = new Y.Doc()
    forged.clientID = 999
    Y.applyUpdate(forged, Y.encodeStateAsUpdate(serverDoc(docId)))
    let update!: Uint8Array
    forged.on('update', (u: Uint8Array) => (update = u))
    xtOf(forged, listBlocks(forged)[0].id).insert(0, '伪造')
    const ws = new WebSocket(`${wsBase}/${docId}?session=${s.session_id}&token=${t}`)
    const code = await new Promise<number>((resolve) => {
      ws.on('open', () => {
        const e = encoding.createEncoder()
        encoding.writeVarUint(e, 0)
        encoding.writeVarUint(e, 2)
        encoding.writeVarUint8Array(e, update)
        ws.send(encoding.toUint8Array(e))
      })
      ws.on('close', (c) => resolve(c))
    })
    expect(code).toBe(4403)
    expect(textOf(serverDoc(docId))).toBe(before)
  })

  it('reloads a room from the update log with identical content', async () => {
    const t = await login('carol')
    const docId = await newDoc(t, ['第一段', '第二段'])
    const a = await connect(t, docId)
    xtOf(a.doc, listBlocks(a.doc)[1].id).insert(3, '（已改）')
    await waitFor(() => textOf(serverDoc(docId), 1) === '第二段（已改）')
    await app.rooms.loaded(docId)!.flush()
    const other = createApp(store, { secret: 'x', workerToken: 'y', log: () => {} })
    const room = await other.rooms.get(docId)
    expect(listBlocks(room.doc).map((b) => b.text)).toEqual(['第一段', '第二段（已改）'])
    await other.rooms.closeAll()
  })
})

describe('agent operations', () => {
  it('applies once per op_id, refuses stale preconditions, steps around typing, and honours stop', async () => {
    const t = await login('dana')
    const docId = await newDoc(t, ['术语A出现在这里，术语A又出现。'])
    const task = await startTask(t, docId, '术语A', '概念B')

    const r1 = await op(docId, task, 'op-1', '术语A', '概念B')
    expect(r1.status).toBe('applied')
    expect(r1.inserted[0][0]).toBe(task.actor_client)
    const again = await op(docId, task, 'op-1', '术语A', '概念B')
    expect(again).toEqual(r1)
    expect(textOf(serverDoc(docId))).toBe('概念B出现在这里，术语A又出现。')

    const stale = await op(docId, task, 'op-2', '术语A', '概念B', 'not-the-hash')
    expect(stale).toMatchObject({ status: 'conflict', reason: 'stale_block' })

    // someone types in the block: the agent must wait
    const a = await connect(t, docId)
    xtOf(a.doc, listBlocks(a.doc)[0].id).insert(0, '注：')
    await waitFor(() => textOf(serverDoc(docId))!.startsWith('注：'))
    const busy = await op(docId, task, 'op-3', '术语A', '概念B')
    expect(busy).toMatchObject({ status: 'conflict', reason: 'active_editing' })
    await new Promise((r) => setTimeout(r, 350))
    const later = await op(docId, task, 'op-3', '术语A', '概念B')
    expect(later.status).toBe('applied')

    // stop: the epoch moves, so further writes with the old epoch are refused
    const stopped = await api(`/v1/tasks/${task.id}/stop`, { token: t, body: {} })
    expect(stopped.task).toMatchObject({ status: 'cancelled', epoch: task.epoch + 1 })
    xtOf(a.doc, listBlocks(a.doc)[0].id).insert(0, '再')
    await waitFor(() => textOf(serverDoc(docId))!.startsWith('再'))
    const denied = await op(docId, task, 'op-4', '再', 'X')
    expect(denied).toMatchObject({ status: 'denied', reason: 'stale_epoch' })
  })

  it('reverts a task but keeps text a collaborator typed inside the agent text', async () => {
    const t = await login('erin')
    const docId = await newDoc(t, ['结论：方法有效。'])
    const task = await startTask(t, docId, '方法有效', '该方法显著有效')
    expect((await op(docId, task, 'rv-1', '方法有效', '该方法显著有效')).status).toBe('applied')
    await api(`/v1/tasks/${task.id}/progress`, { token: WORKER, body: { status: 'completed', report: { applied: 1 } } })

    const a = await connect(t, docId)
    await waitFor(() => textOf(a.doc) === '结论：该方法显著有效。')
    const id = listBlocks(a.doc)[0].id
    xtOf(a.doc, id).insert(textOf(a.doc)!.indexOf('显著'), '在小样本上')
    await waitFor(() => textOf(serverDoc(docId)) === '结论：该方法在小样本上显著有效。')

    const { report, task: after } = await api(`/v1/tasks/${task.id}/revert`, { token: t, body: {} })
    expect(textOf(serverDoc(docId))).toBe('结论：方法有效在小样本上。')
    expect(report.interleaved).toEqual([id])
    expect(after.reverted_at).toBeTruthy()
    await waitFor(() => textOf(a.doc) === textOf(serverDoc(docId)))

    const twice = await api(`/v1/tasks/${task.id}/revert`, { token: t, body: {} })
    expect(twice.already).toBe(true)
    expect(textOf(serverDoc(docId))).toBe('结论：方法有效在小样本上。')
  })

  it('reverts a single operation and leaves the rest of the task', async () => {
    const t = await login('finn')
    const docId = await newDoc(t, ['甲方法与乙方法'])
    const task = await startTask(t, docId, '方法', '框架')
    await op(docId, task, 'so-1', '甲方法', '甲框架')
    await op(docId, task, 'so-2', '乙方法', '乙框架')
    await api(`/v1/ops/so-2/revert`, { token: t, body: {} })
    expect(textOf(serverDoc(docId))).toBe('甲框架与乙方法')
  })
})
