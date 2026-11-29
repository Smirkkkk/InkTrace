import http from 'node:http'
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import {
  changeSetFromUpdates,
  listBlocks,
  newBlockId,
  seedBlocks,
  type OpRequest,
  type SeedBlock,
} from '@inktrace/document-core'
import { Rooms, type Room } from './room'
import { sampleBlocks } from './sample'
import type { ActorKind, Store, Task, TaskStatus } from './store/types'

export interface AppConfig {
  secret: string
  workerToken: string
  webRoot?: string | null
  activeEditMs?: number
  snapshotEvery?: number
  log?: (msg: string, extra?: Record<string, unknown>) => void
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

interface Ctx {
  req: http.IncomingMessage
  params: Record<string, string>
  query: URLSearchParams
  body: any
}

type Handler = (ctx: Ctx) => Promise<unknown>

const TERMINAL: TaskStatus[] = ['completed', 'partial', 'cancelled', 'failed']

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

const rid = (prefix: string) => prefix + randomBytes(9).toString('base64url')

export function createApp(store: Store, cfg: AppConfig) {
  const log = cfg.log ?? ((msg: string, extra?: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra })))
  const rooms = new Rooms({ store, log, activeEditMs: cfg.activeEditMs ?? 2500, snapshotEvery: cfg.snapshotEvery ?? 200 })
  const busy = new Set<string>()

  // ---------------------------------------------------------------- auth (dev login, M0)
  const sign = (payload: object) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
    return body + '.' + createHmac('sha256', cfg.secret).update(body).digest('base64url')
  }
  const verify = (token: string | null | undefined): { uid: string; name: string } | null => {
    if (!token) return null
    const [body, sig] = token.split('.')
    if (!body || !sig) return null
    const want = createHmac('sha256', cfg.secret).update(body).digest()
    const got = Buffer.from(sig, 'base64url')
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null
    try {
      const p = JSON.parse(Buffer.from(body, 'base64url').toString())
      if (typeof p.exp !== 'number' || p.exp < Date.now()) return null
      return { uid: p.uid, name: p.name }
    } catch {
      return null
    }
  }
  const bearer = (req: http.IncomingMessage) => {
    const h = req.headers.authorization
    return h && h.startsWith('Bearer ') ? h.slice(7) : null
  }
  const isWorker = (req: http.IncomingMessage) => {
    const t = bearer(req)
    if (!t) return false
    const a = Buffer.from(t)
    const b = Buffer.from(cfg.workerToken)
    return a.length === b.length && timingSafeEqual(a, b)
  }
  const user = (ctx: Ctx) => {
    const u = verify(bearer(ctx.req))
    if (!u) throw new HttpError(401, 'login required')
    return u
  }
  const worker = (ctx: Ctx) => {
    if (!isWorker(ctx.req)) throw new HttpError(401, 'worker token required')
  }
  const userOrWorker = (ctx: Ctx) => {
    if (!isWorker(ctx.req)) user(ctx)
  }

  // ---------------------------------------------------------------- helpers
  async function allocateActor(doc_id: string, kind: ActorKind, user_id: string | null, session_id: string | null, task_id: string | null) {
    for (let i = 0; i < 8; i++) {
      const client_id = randomInt(1, 4294967295)
      if (await store.createActor({ client_id, doc_id, kind, user_id, session_id, task_id })) return client_id
    }
    throw new HttpError(500, 'could not allocate client id')
  }
  async function docOr404(id: string) {
    const d = await store.getDoc(id)
    if (!d) throw new HttpError(404, 'document not found')
    return d
  }
  async function taskOr404(id: string) {
    const t = await store.getTask(id)
    if (!t) throw new HttpError(404, 'task not found')
    return t
  }
  function syncRoomTask(room: Room | undefined, t: Task) {
    if (!room) return
    const cur = room.tasks.get(t.id)
    if (!cur || cur.epoch <= t.epoch) room.tasks.set(t.id, { epoch: t.epoch, status: t.status, actor: t.actor_client })
  }
  async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (busy.has(key)) throw new HttpError(409, 'already in progress')
    busy.add(key)
    try {
      return await fn()
    } finally {
      busy.delete(key)
    }
  }
  async function stopTask(t: Task): Promise<Task> {
    if (TERMINAL.includes(t.status)) return t
    const room = await rooms.get(t.doc_id)
    const rt = room.stopTask(t.id, { epoch: t.epoch, status: t.status, actor: t.actor_client })
    return (await store.updateTask(t.id, { status: 'cancelled', epoch: rt.epoch }))!
  }

  // ---------------------------------------------------------------- routes
  const routes: Array<[string, RegExp, string[], Handler]> = []
  const on = (method: string, pattern: string, h: Handler) => {
    const keys: string[] = []
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$')
    routes.push([method, re, keys, h])
  }

  on('GET', '/healthz', async () => ({ ok: true }))

  on('POST', '/v1/dev/login', async ({ body }) => {
    const name = String(body?.name ?? '').trim()
    if (!name || name.length > 40) throw new HttpError(400, 'name must be 1-40 characters')
    const u = await store.upsertUser(name)
    return { token: sign({ uid: u.id, name: u.name, exp: Date.now() + 30 * 86400_000 }), user: u }
  })

  on('GET', '/v1/me', async (ctx) => user(ctx))

  on('GET', '/v1/docs', async (ctx) => {
    user(ctx)
    return { docs: await store.listDocs() }
  })

  on('POST', '/v1/docs', async (ctx) => {
    const u = user(ctx)
    const title = String(ctx.body?.title ?? '').trim().slice(0, 120) || '未命名文档'
    let blocks: SeedBlock[]
    if (ctx.body?.sample) blocks = sampleBlocks(newBlockId)
    else {
      const paras: unknown[] = Array.isArray(ctx.body?.paragraphs) ? ctx.body.paragraphs : ['']
      blocks = paras.slice(0, 2000).map((p) => ({ id: newBlockId(), text: String(p).slice(0, 20000) }))
      if (!blocks.length) blocks = [{ id: newBlockId(), text: '' }]
    }
    const doc = await store.createDoc({ id: rid('d_'), title, created_by: u.uid })
    const room = await rooms.get(doc.id)
    const sys = await allocateActor(doc.id, 'system', u.uid, null, null)
    room.transactAs(sys, { kind: 'actor', actor: sys }, () => seedBlocks(room.doc, blocks))
    await room.flush()
    return { doc }
  })

  on('GET', '/v1/docs/:docId', async (ctx) => {
    userOrWorker(ctx)
    const doc = await docOr404(ctx.params.docId)
    const room = await rooms.get(doc.id)
    return { doc, status: room.status() }
  })

  on('POST', '/v1/docs/:docId/sessions', async (ctx) => {
    const u = user(ctx)
    const doc = await docOr404(ctx.params.docId)
    const session_id = rid('s_')
    const client_id = await allocateActor(doc.id, 'human', u.uid, session_id, null)
    await store.createSession({ id: session_id, doc_id: doc.id, user_id: u.uid, client_id })
    return { session_id, client_id }
  })

  on('GET', '/v1/docs/:docId/blocks', async (ctx) => {
    userOrWorker(ctx)
    const doc = await docOr404(ctx.params.docId)
    const room = await rooms.get(doc.id)
    return { revision: room.seq, blocks: listBlocks(room.doc) }
  })

  on('GET', '/v1/docs/:docId/actors', async (ctx) => {
    userOrWorker(ctx)
    return { actors: await store.listActors(ctx.params.docId) }
  })

  on('GET', '/v1/docs/:docId/tasks', async (ctx) => {
    user(ctx)
    return { tasks: await store.listTasks(ctx.params.docId) }
  })

  on('POST', '/v1/docs/:docId/tasks', async (ctx) => {
    const u = user(ctx)
    const doc = await docOr404(ctx.params.docId)
    const kind = String(ctx.body?.kind ?? 'replace_term')
    if (kind !== 'replace_term') throw new HttpError(400, 'unsupported task kind')
    const find = String(ctx.body?.find ?? '')
    const replace = String(ctx.body?.replace ?? '')
    if (!find || find.length > 200 || replace.length > 200) throw new HttpError(400, 'find must be 1-200 characters, replace at most 200')
    if (find === replace) throw new HttpError(400, 'find and replace are the same')
    const id = rid('t_')
    const actor = await allocateActor(doc.id, 'agent', u.uid, null, id)
    const task = await store.createTask({
      id,
      doc_id: doc.id,
      kind,
      title: `把“${find}”替换为“${replace}”`,
      params: { find, replace },
      status: 'queued',
      epoch: 1,
      actor_client: actor,
      created_by: u.uid,
    })
    return { task }
  })

  on('POST', '/v1/tasks/:taskId/stop', async (ctx) => {
    user(ctx)
    return { task: await stopTask(await taskOr404(ctx.params.taskId)) }
  })

  on('POST', '/v1/tasks/:taskId/revert', async (ctx) => {
    const u = user(ctx)
    const id = ctx.params.taskId
    return withLock('task:' + id, async () => {
      let t = await taskOr404(id)
      if (t.reverted_at) return { task: t, report: t.revert_report, already: true }
      t = await stopTask(t)
      const room = await rooms.get(t.doc_id)
      await room.flush()
      const cs = changeSetFromUpdates(await store.updatesByActor(t.doc_id, t.actor_client))
      const actor = await allocateActor(t.doc_id, 'revert', u.uid, null, t.id)
      const report = room.revert(cs, actor, t.id)
      await room.flush()
      const task = await store.updateTask(t.id, { reverted_at: new Date().toISOString(), revert_report: { ...report } })
      return { task, report }
    })
  })

  on('GET', '/v1/docs/:docId/receipts', async (ctx) => {
    userOrWorker(ctx)
    return { receipts: await store.listReceipts(ctx.params.docId, ctx.query.get('task') ?? undefined) }
  })

  on('POST', '/v1/ops/:opId/revert', async (ctx) => {
    const u = user(ctx)
    const opId = decodeURIComponent(ctx.params.opId)
    return withLock('op:' + opId, async () => {
      const r = await store.getReceipt(opId)
      if (!r || r.status !== 'applied') throw new HttpError(404, 'no applied operation with this id')
      if (r.reverted_at) throw new HttpError(409, 'operation already reverted')
      const t = await taskOr404(r.task_id)
      if (t.reverted_at) throw new HttpError(409, 'the whole task was already reverted')
      const room = await rooms.get(r.doc_id)
      await room.flush()
      const cs = changeSetFromUpdates(await store.updatesByOp(opId))
      const actor = await allocateActor(r.doc_id, 'revert', u.uid, null, r.task_id)
      const report = room.revert(cs, actor, r.task_id)
      await room.flush()
      await store.markReceiptReverted(opId)
      return { report }
    })
  })

  // ---- worker endpoints
  on('POST', '/v1/worker/claim', async (ctx) => {
    worker(ctx)
    const task = await store.claimTask()
    if (task) syncRoomTask(rooms.loaded(task.doc_id), task)
    return { task }
  })

  on('POST', '/v1/docs/:docId/ops', async (ctx) => {
    worker(ctx)
    const req = ctx.body as OpRequest
    if (!req || typeof req.op_id !== 'string' || typeof req.task_id !== 'string' || typeof req.task_epoch !== 'number' || !req.op) {
      throw new HttpError(400, 'op_id, task_id, task_epoch and op are required')
    }
    const room = await rooms.get(ctx.params.docId)
    if (!room.receipts.has(req.op_id)) {
      const stored = await store.getReceipt(req.op_id)
      if (stored) return { receipt: stored }
    }
    if (!room.tasks.has(req.task_id)) {
      const t = await store.getTask(req.task_id)
      if (t && t.doc_id === room.docId) syncRoomTask(room, t)
    }
    const receipt = room.applyOp(req)
    if (receipt.reason !== 'active_editing' && receipt.reason !== 'persistence_unhealthy') {
      await room.flush()
      await store.saveReceipt(receipt)
    }
    return { receipt }
  })

  on('POST', '/v1/tasks/:taskId/progress', async (ctx) => {
    worker(ctx)
    const t = await taskOr404(ctx.params.taskId)
    const patch: Parameters<Store['updateTask']>[1] = {}
    if (ctx.body?.progress) patch.progress = ctx.body.progress
    if (ctx.body?.report) patch.report = ctx.body.report
    const status = ctx.body?.status as TaskStatus | undefined
    if (status && t.status !== 'cancelled' && TERMINAL.includes(status)) patch.status = status
    const task = (await store.updateTask(t.id, patch))!
    syncRoomTask(rooms.loaded(task.doc_id), task)
    return { task }
  })

  // ---------------------------------------------------------------- http plumbing
  async function readBody(req: http.IncomingMessage): Promise<any> {
    if (req.method === 'GET' || req.method === 'HEAD') return null
    const chunks: Buffer[] = []
    let size = 0
    for await (const c of req) {
      size += (c as Buffer).length
      if (size > 4 * 1024 * 1024) throw new HttpError(413, 'body too large')
      chunks.push(c as Buffer)
    }
    if (!size) return null
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw new HttpError(400, 'invalid JSON')
    }
  }

  async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, root: string) {
    const url = new URL(req.url ?? '/', 'http://local')
    let rel = decodeURIComponent(url.pathname)
    if (rel.endsWith('/')) rel += 'index.html'
    let file = path.resolve(root, '.' + path.posix.normalize(rel))
    if (!file.startsWith(path.resolve(root))) {
      res.writeHead(403).end()
      return
    }
    try {
      if (!(await stat(file)).isFile()) throw new Error('not a file')
    } catch {
      file = path.join(root, 'index.html')
    }
    try {
      const data = await readFile(file)
      const ext = path.extname(file)
      res.writeHead(200, {
        'content-type': MIME[ext] ?? 'application/octet-stream',
        'x-content-type-options': 'nosniff',
        'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      })
      res.end(data)
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('web app not built: run npm run build:web')
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local')
    const method = req.method ?? 'GET'
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    for (const [m, re, keys, h] of routes) {
      if (m !== method) continue
      const match = re.exec(url.pathname)
      if (!match) continue
      try {
        const params: Record<string, string> = {}
        keys.forEach((k, i) => (params[k] = match[i + 1]))
        const body = await readBody(req)
        send(200, await h({ req, params, query: url.searchParams, body }))
      } catch (err) {
        if (err instanceof HttpError) send(err.status, { error: err.message })
        else {
          log('request failed', { method, path: url.pathname, err: String((err as Error)?.stack ?? err) })
          send(500, { error: 'internal error' })
        }
      }
      return
    }
    if (url.pathname.startsWith('/v1/')) return send(404, { error: 'not found' })
    if (cfg.webRoot && (method === 'GET' || method === 'HEAD')) return serveStatic(req, res, cfg.webRoot)
    send(404, { error: 'not found' })
  })

  // ---------------------------------------------------------------- websocket rooms
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 })
  const reject = (socket: Duplex, code: number, msg: string) => {
    socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`)
    socket.destroy()
  }
  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local')
      const m = /^\/v1\/rooms\/([^/]+)$/.exec(url.pathname)
      if (!m) return reject(socket, 404, 'Not Found')
      const docId = decodeURIComponent(m[1])
      const u = verify(url.searchParams.get('token'))
      if (!u) return reject(socket, 401, 'Unauthorized')
      const session = await store.getSession(url.searchParams.get('session') ?? '')
      if (!session || session.user_id !== u.uid || session.doc_id !== docId) return reject(socket, 403, 'Forbidden')
      const room = await rooms.get(docId)
      wss.handleUpgrade(req, socket, head, (ws) => {
        room.addConn({ ws, sessionId: session.id, userId: u.uid, clientId: session.client_id, awarenessIds: new Set() })
      })
    } catch (err) {
      log('upgrade failed', { err: String(err) })
      reject(socket, 500, 'Internal Server Error')
    }
  })

  return {
    server,
    rooms,
    sign,
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>((r) => server.close(() => r()))
      await rooms.closeAll()
    },
  }
}
