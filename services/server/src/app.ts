import http from 'node:http'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { WebSocketServer } from 'ws'
import {
  attributeBlocks,
  changeSetFromUpdates,
  charsByClient,
  headingLevel,
  isMaintenanceClient,
  listBlocks,
  outline,
  planRevert,
  styleNames,
  type Receipt,
} from '@inktrace/document-core'
import { Rooms, type Room } from './room'
import { SuperDocRuntime, type RoomCreds } from './superdoc'
import type { DocumentRow, ProjectRow, SessionKind, Store, Task, TaskStatus } from './store/types'

export interface AppConfig {
  secret: string
  workerToken: string
  dataDir: string
  assetsDir: string
  webRoot?: string | null
  snapshotEvery?: number
  commitTimeoutMs?: number
  superdoc?: SuperDocRuntime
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
  body: () => Promise<any>
  raw: (limit: number) => Promise<Buffer>
}

interface FileReply {
  __file: { path: string; name: string; type: string; cleanup?: boolean }
}

type Handler = (ctx: Ctx) => Promise<unknown>

const TERMINAL: TaskStatus[] = ['completed', 'partial', 'cancelled', 'failed']
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
}

const rid = (prefix: string) => prefix + randomBytes(9).toString('base64url').replace(/[-_]/g, 'x')
const DOC_ID = /^[A-Za-z0-9]+$/

export function createApp(store: Store, cfg: AppConfig) {
  const log = cfg.log ?? ((msg: string, extra?: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra })))
  const rooms = new Rooms({ store, log, snapshotEvery: cfg.snapshotEvery ?? 200 })
  const busy = new Set<string>()
  const taskChains = new Map<string, Promise<unknown>>()
  const sourcesDir = path.join(cfg.dataDir, 'sources')
  const exportsDir = path.join(cfg.dataDir, 'exports')
  let server!: http.Server
  const wsUrl = () => {
    const a = server.address()
    if (!a || typeof a === 'string') throw new Error('server is not listening')
    return `ws://127.0.0.1:${a.port}/v1/rooms`
  }
  const superdoc = cfg.superdoc ?? new SuperDocRuntime({ wsUrl, log })

  // ---------------------------------------------------------------- tokens
  const sign = (payload: object) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
    return body + '.' + createHmac('sha256', cfg.secret).update(body).digest('base64url')
  }
  const verify = (token: string | null | undefined): Record<string, any> | null => {
    if (!token) return null
    const [body, sig] = token.split('.')
    if (!body || !sig) return null
    const want = createHmac('sha256', cfg.secret).update(body).digest()
    const got = Buffer.from(sig, 'base64url')
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null
    try {
      const p = JSON.parse(Buffer.from(body, 'base64url').toString())
      if (typeof p.exp !== 'number' || p.exp < Date.now()) return null
      return p
    } catch {
      return null
    }
  }
  const roomAuth = (sid: string) => sign({ typ: 'room', sid, exp: Date.now() + 12 * 3600_000 })
  const creds = (sid: string): RoomCreds => ({ session: sid, auth: roomAuth(sid) })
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
  const knownUsers = new Set<string>()
  const user = async (ctx: Ctx, allowQuery = false) => {
    const p = verify(bearer(ctx.req) ?? (allowQuery ? ctx.query.get('token') : null))
    if (!p || p.typ !== 'user') throw new HttpError(401, '请先登录')
    if (!knownUsers.has(p.uid)) {
      // a token can outlive its user (e.g. a reset dev database): ask to log in again
      if (!(await store.getUser(p.uid))) throw new HttpError(401, '登录已失效，请重新登录')
      knownUsers.add(p.uid)
    }
    return { uid: p.uid as string, name: p.name as string }
  }
  const worker = (ctx: Ctx) => {
    if (!isWorker(ctx.req)) throw new HttpError(401, 'worker token required')
  }
  const userOrWorker = async (ctx: Ctx) => {
    if (!isWorker(ctx.req)) await user(ctx)
  }

  // ---------------------------------------------------------------- helpers
  async function docOr404(id: string) {
    if (!DOC_ID.test(id)) throw new HttpError(404, '文档不存在')
    const d = await store.getDocument(id)
    if (!d) throw new HttpError(404, '文档不存在')
    return d
  }
  async function readyRoom(id: string): Promise<{ doc: DocumentRow; room: Room }> {
    const doc = await docOr404(id)
    if (doc.state !== 'ready') throw new HttpError(409, doc.state === 'failed' ? '这份文档导入失败' : '文档正在导入')
    return { doc, room: await rooms.get(id) }
  }
  async function projectOr404(id: string) {
    const p = await store.getProject(id)
    if (!p) throw new HttpError(404, '项目不存在')
    return p
  }
  async function taskOr404(id: string) {
    const t = await store.getTask(id)
    if (!t) throw new HttpError(404, '任务不存在')
    return t
  }
  async function newSession(doc_id: string, kind: SessionKind, user_id: string | null, task_id: string | null = null, op_id: string | null = null) {
    return store.createSession({ id: rid('s'), doc_id, kind, user_id, task_id, op_id })
  }
  async function revoke(room: Room, ids: string[]) {
    if (!ids.length) return
    room.revokeSessions(ids)
    await store.revokeSessions(ids)
  }
  async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (busy.has(key)) throw new HttpError(409, '正在处理，请稍候')
    busy.add(key)
    try {
      return await fn()
    } finally {
      busy.delete(key)
    }
  }
  /** Serialize operations on one task (session issuance vs. stop). */
  function onTask<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = taskChains.get(taskId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    taskChains.set(taskId, next.catch(() => {}))
    return next
  }
  async function agentSessions(t: Task) {
    return (await store.listSessions(t.doc_id)).filter((s) => s.kind === 'agent' && s.task_id === t.id).map((s) => s.id)
  }
  function stopTask(t: Task): Promise<Task> {
    return onTask(t.id, async () => {
      const cur = (await store.getTask(t.id))!
      if (TERMINAL.includes(cur.status)) return cur
      const room = await rooms.get(cur.doc_id)
      await revoke(room, await agentSessions(cur))
      return (await store.updateTask(cur.id, { status: 'cancelled', epoch: cur.epoch + 1 }))!
    })
  }
  function looksLikeZip(b: Buffer) {
    return b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04
  }
  const cleanName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 120)
  const titleFrom = (filename: string) => cleanName(filename.replace(/\.docx$/i, '')) || '未命名文档'

  /** Create a document and its room from DOCX bytes, through the SuperDoc runtime. */
  async function importDocx(project: ProjectRow, filename: string, bytes: Buffer, userId: string, title?: string): Promise<DocumentRow> {
    if (!looksLikeZip(bytes)) throw new HttpError(400, '这不是有效的 DOCX 文件')
    const id = rid('d')
    await mkdir(sourcesDir, { recursive: true })
    const file = path.join(sourcesDir, id + '.docx')
    await writeFile(file, bytes)
    await store.createDocument({
      id,
      project_id: project.id,
      title: cleanName(title ?? '') || titleFrom(filename),
      state: 'initializing',
      source_name: cleanName(filename) || 'document.docx',
      source_sha256: createHash('sha256').update(bytes).digest('hex'),
      source_bytes: bytes.length,
      created_by: userId,
    })
    const room = await rooms.get(id)
    room.state = 'initializing'
    const sess = await newSession(id, 'system', userId)
    try {
      await superdoc.importDocx(id, file, creds(sess.id))
      const t0 = Date.now()
      while (!listBlocks(room.doc).length && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 50))
      await room.flush()
      if (!listBlocks(room.doc).length) throw new Error('import produced no paragraphs')
      room.state = 'ready'
      await store.setDocumentState(id, 'ready')
    } catch (err: any) {
      room.state = 'failed'
      await store.setDocumentState(id, 'failed')
      log('docx import failed', { docId: id, err: String(err?.message ?? err), code: err?.code })
      throw new HttpError(422, `DOCX 导入失败：${err?.code ?? ''} ${String(err?.message ?? err).slice(0, 200)}`.trim())
    } finally {
      await revoke(room, [sess.id])
    }
    await store.touchProject(project.id)
    return (await store.getDocument(id))!
  }

  /** Revert the writes of some sessions; plan at item level, apply atomically via SuperDoc. */
  async function revertSessions(docId: string, sessionIds: string[], userId: string, taskId: string | null) {
    const room = await rooms.get(docId)
    for (let attempt = 1; attempt <= 4; attempt++) {
      await room.flush()
      const cs = changeSetFromUpdates(await store.updatesBySessions(docId, sessionIds))
      const plan = planRevert(room.doc, cs)
      const summary = {
        removedChars: plan.removedChars,
        restoredChars: plan.restoredChars,
        blocks: plan.blocks.length,
        interleaved: plan.interleaved,
        unsupported: plan.unsupported,
      }
      if (!plan.blocks.length) return summary
      const sess = await newSession(docId, 'revert', userId, taskId)
      const res = await superdoc.applyPlan(docId, creds(sess.id), plan.blocks)
      if (res.ok) {
        await room.waitForSessionWrite(sess.id, cfg.commitTimeoutMs ?? 5000)
        await new Promise((r) => setTimeout(r, 120))
        await room.flush()
        await revoke(room, [sess.id])
        return { ...summary, attempts: attempt }
      }
      await revoke(room, [sess.id])
      log('revert attempt failed', { docId, attempt, code: res.code, message: res.message })
      if (!['REVISION_MISMATCH', 'STALE_PLAN', 'STALE_REVISION'].includes(res.code ?? '')) {
        throw new HttpError(409, `撤回没有执行：${res.code ?? ''} ${res.message ?? ''}`.trim())
      }
      await new Promise((r) => setTimeout(r, 300 * attempt))
    }
    throw new HttpError(409, '文档正在被频繁编辑，撤回没有执行，请稍后再试')
  }

  // ---------------------------------------------------------------- routes
  const routes: Array<[string, RegExp, string[], Handler]> = []
  const on = (method: string, pattern: string, h: Handler) => {
    const keys: string[] = []
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$')
    routes.push([method, re, keys, h])
  }

  on('GET', '/healthz', async () => ({ ok: true }))

  on('POST', '/v1/dev/login', async (ctx) => {
    const name = String((await ctx.body())?.name ?? '').trim()
    if (!name || name.length > 40) throw new HttpError(400, '名字需要 1 到 40 个字符')
    const u = await store.upsertUser(name)
    return { token: sign({ typ: 'user', uid: u.id, name: u.name, exp: Date.now() + 30 * 86400_000 }), user: u }
  })

  on('GET', '/v1/me', async (ctx) => await user(ctx))

  // ---- projects
  on('GET', '/v1/projects', async (ctx) => {
    await user(ctx)
    return { projects: await store.listProjects() }
  })

  on('POST', '/v1/projects', async (ctx) => {
    const u = await user(ctx)
    const body = (await ctx.body()) ?? {}
    const template = body.template === 'blank' ? 'blank' : 'sample'
    const title = cleanName(String(body.title ?? '')) || (template === 'sample' ? '示例：协作写作中的修改追踪' : '未命名项目')
    const bytes = await readFile(path.join(cfg.assetsDir, template === 'sample' ? 'sample.docx' : 'blank.docx'))
    const project = await store.createProject({ id: rid('p'), title, owner_id: u.uid })
    const document = await importDocx(project, template === 'sample' ? '协作写作中的修改追踪.docx' : `${title}.docx`, bytes, u.uid, title)
    return { project: await store.getProject(project.id), document }
  })

  on('POST', '/v1/projects/import', async (ctx) => {
    const u = await user(ctx)
    const filename = ctx.query.get('filename') ?? 'document.docx'
    const bytes = await ctx.raw(50 * 1024 * 1024)
    const project = await store.createProject({ id: rid('p'), title: cleanName(ctx.query.get('title') ?? '') || titleFrom(filename), owner_id: u.uid })
    const document = await importDocx(project, filename, bytes, u.uid)
    return { project: await store.getProject(project.id), document }
  })

  on('GET', '/v1/projects/:projectId', async (ctx) => {
    await user(ctx)
    const project = await projectOr404(ctx.params.projectId)
    return { project, documents: await store.listDocuments(project.id) }
  })

  on('POST', '/v1/projects/:projectId/documents', async (ctx) => {
    const u = await user(ctx)
    const project = await projectOr404(ctx.params.projectId)
    const filename = ctx.query.get('filename') ?? 'document.docx'
    const document = await importDocx(project, filename, await ctx.raw(50 * 1024 * 1024), u.uid)
    return { document }
  })

  // ---- documents
  on('GET', '/v1/docs/:docId', async (ctx) => {
    await userOrWorker(ctx)
    const document = await docOr404(ctx.params.docId)
    const room = await rooms.get(document.id)
    return { document, project: await store.getProject(document.project_id), status: room.status() }
  })

  on('POST', '/v1/docs/:docId/sessions', async (ctx) => {
    const u = await user(ctx)
    const { doc } = await readyRoom(ctx.params.docId)
    const s = await newSession(doc.id, 'human', u.uid)
    return { session_id: s.id, auth: roomAuth(s.id), document_id: doc.id, room_path: '/v1/rooms' }
  })

  on('GET', '/v1/docs/:docId/blocks', async (ctx) => {
    await userOrWorker(ctx)
    const { room } = await readyRoom(ctx.params.docId)
    const blocks = listBlocks(room.doc)
    const names = styleNames(room.doc)
    const withRuns = ctx.query.get('runs') === '1'
    const runs = withRuns ? new Map(attributeBlocks(room.doc).map((b) => [b.id, b.runs])) : null
    return {
      revision: room.seq,
      blocks: blocks.map((b) => ({ ...b, level: headingLevel(b.style, names), ...(runs ? { runs: runs.get(b.id) ?? [] } : {}) })),
    }
  })

  on('GET', '/v1/docs/:docId/outline', async (ctx) => {
    await user(ctx)
    const { room } = await readyRoom(ctx.params.docId)
    return { revision: room.seq, outline: outline(room.doc) }
  })

  on('GET', '/v1/docs/:docId/actors', async (ctx) => {
    await userOrWorker(ctx)
    const { room, doc } = await readyRoom(ctx.params.docId)
    const chars = charsByClient(room.doc)
    const actors = (await store.listActors(doc.id)).map((a) => ({ ...a, chars: chars.get(a.client_id) ?? 0 }))
    let upkeep = 0
    for (const [c, n] of chars) if (isMaintenanceClient(c)) upkeep += n
    return { actors, upkeep_chars: upkeep }
  })

  on('GET', '/v1/docs/:docId/history', async (ctx) => {
    await user(ctx)
    const doc = await docOr404(ctx.params.docId)
    return { history: await store.history(doc.id) }
  })

  on('GET', '/v1/docs/:docId/activity', async (ctx) => {
    await userOrWorker(ctx)
    const { room } = await readyRoom(ctx.params.docId)
    return { blocks: room.activity() }
  })

  on('GET', '/v1/docs/:docId/export', async (ctx): Promise<FileReply> => {
    const u = await user(ctx, true)
    const { doc, room } = await readyRoom(ctx.params.docId)
    return withLock('export:' + doc.id, async () => {
      await mkdir(exportsDir, { recursive: true })
      const out = path.join(exportsDir, `${doc.id}-${room.seq}-${randomBytes(4).toString('hex')}.docx`)
      const sess = await newSession(doc.id, 'system', u.uid)
      try {
        await superdoc.exportDocx(doc.id, creds(sess.id), out)
      } catch (err: any) {
        throw new HttpError(500, `导出失败：${err?.code ?? ''} ${String(err?.message ?? err).slice(0, 200)}`.trim())
      } finally {
        await revoke(room, [sess.id])
      }
      return { __file: { path: out, name: `${doc.title}.docx`, type: DOCX, cleanup: true } }
    })
  })

  on('GET', '/v1/docs/:docId/source', async (ctx): Promise<FileReply> => {
    await user(ctx, true)
    const doc = await docOr404(ctx.params.docId)
    return { __file: { path: path.join(sourcesDir, doc.id + '.docx'), name: `${doc.title}（原稿）.docx`, type: DOCX } }
  })

  // ---- tasks
  on('GET', '/v1/docs/:docId/tasks', async (ctx) => {
    await user(ctx)
    return { tasks: await store.listTasks(ctx.params.docId) }
  })

  on('POST', '/v1/docs/:docId/tasks', async (ctx) => {
    const u = await user(ctx)
    const { doc } = await readyRoom(ctx.params.docId)
    const body = (await ctx.body()) ?? {}
    const kind = String(body.kind ?? 'replace_term')
    if (kind !== 'replace_term') throw new HttpError(400, '暂不支持这种任务')
    const find = String(body.find ?? '')
    const replace = String(body.replace ?? '')
    if (!find || find.length > 200 || replace.length > 200) throw new HttpError(400, '查找内容需要 1 到 200 个字符')
    if (find === replace) throw new HttpError(400, '查找和替换的内容相同')
    const task = await store.createTask({
      id: rid('t'),
      doc_id: doc.id,
      kind,
      title: `把“${find}”替换为“${replace}”`,
      params: { find, replace },
      status: 'queued',
      epoch: 1,
      created_by: u.uid,
    })
    return { task }
  })

  on('POST', '/v1/tasks/:taskId/stop', async (ctx) => {
    await user(ctx)
    return { task: await stopTask(await taskOr404(ctx.params.taskId)) }
  })

  on('POST', '/v1/tasks/:taskId/revert', async (ctx) => {
    const u = await user(ctx)
    const id = ctx.params.taskId
    return withLock('task:' + id, async () => {
      let t = await taskOr404(id)
      if (t.reverted_at) return { task: t, report: t.revert_report, already: true }
      t = await stopTask(t)
      const report = await revertSessions(t.doc_id, await agentSessions(t), u.uid, t.id)
      for (const r of await store.listReceipts(t.doc_id, t.id)) if (r.status === 'applied') await store.markReceiptReverted(r.op_id)
      const task = await store.updateTask(t.id, { reverted_at: new Date().toISOString(), revert_report: report })
      return { task, report }
    })
  })

  on('GET', '/v1/docs/:docId/receipts', async (ctx) => {
    await userOrWorker(ctx)
    return { receipts: await store.listReceipts(ctx.params.docId, ctx.query.get('task') ?? undefined) }
  })

  on('POST', '/v1/ops/:opId/revert', async (ctx) => {
    const u = await user(ctx)
    const opId = decodeURIComponent(ctx.params.opId)
    return withLock('op:' + opId, async () => {
      const r = await store.getReceipt(opId)
      if (!r || r.status !== 'applied' || !r.session_id) throw new HttpError(404, '没有找到这项已应用的修改')
      if (r.reverted_at) throw new HttpError(409, '这一项已经撤回')
      const t = await taskOr404(r.task_id)
      if (t.reverted_at) throw new HttpError(409, '整个任务已经撤回')
      const report = await revertSessions(r.doc_id, [r.session_id], u.uid, r.task_id)
      await store.markReceiptReverted(opId)
      return { report }
    })
  })

  // ---- worker
  on('POST', '/v1/worker/claim', async (ctx) => {
    worker(ctx)
    return { task: await store.claimTask() }
  })

  on('POST', '/v1/tasks/:taskId/ops', async (ctx) => {
    worker(ctx)
    const body = (await ctx.body()) ?? {}
    const opId = String(body.op_id ?? '')
    if (!opId) throw new HttpError(400, 'op_id required')
    return onTask(ctx.params.taskId, async () => {
      const t = await taskOr404(ctx.params.taskId)
      if (t.status !== 'running' || t.epoch !== Number(body.task_epoch)) {
        return { denied: t.epoch !== Number(body.task_epoch) ? 'stale_epoch' : 'task_not_running' }
      }
      const prior = await store.getReceipt(opId)
      if (prior) return { receipt: prior }
      const s = await newSession(t.doc_id, 'agent', t.created_by, t.id, opId)
      return { session_id: s.id, auth: roomAuth(s.id) }
    })
  })

  on('POST', '/v1/tasks/:taskId/ops/:opId/commit', async (ctx) => {
    worker(ctx)
    const t = await taskOr404(ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    const sid = String(body.session_id ?? '')
    const s = await store.getSession(sid)
    if (!s || s.task_id !== t.id || s.op_id !== ctx.params.opId) throw new HttpError(400, 'unknown operation session')
    const room = await rooms.get(t.doc_id)
    let status = String(body.status ?? 'failed') as Receipt['status']
    let reason: string | undefined = body.reason ? String(body.reason) : undefined
    if (status === 'applied') {
      const wrote = await room.waitForSessionWrite(sid, cfg.commitTimeoutMs ?? 5000)
      if (!wrote) {
        status = 'denied'
        reason = room.revoked.has(sid) ? 'stopped' : 'not_received'
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    await room.flush()
    if (!room.revoked.has(sid)) await revoke(room, [sid]) // single-use session
    const receipt: Receipt = {
      op_id: ctx.params.opId,
      doc_id: t.doc_id,
      task_id: t.id,
      status,
      ...(reason ? { reason } : {}),
      ...(body.block_id ? { block_id: String(body.block_id) } : {}),
      ...(typeof body.before === 'string' ? { before: body.before } : {}),
      ...(typeof body.after === 'string' ? { after: body.after } : {}),
      ...(typeof body.start === 'number' ? { start: body.start } : {}),
      revision: room.seq,
      session_id: sid,
      at: new Date().toISOString(),
    }
    await store.saveReceipt(receipt)
    return { receipt: (await store.getReceipt(receipt.op_id)) ?? receipt }
  })

  on('POST', '/v1/tasks/:taskId/progress', async (ctx) => {
    worker(ctx)
    const t = await taskOr404(ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    const patch: Parameters<Store['updateTask']>[1] = {}
    if (body.progress) patch.progress = body.progress
    if (body.report) patch.report = body.report
    const status = body.status as TaskStatus | undefined
    if (status && t.status !== 'cancelled' && TERMINAL.includes(status)) patch.status = status
    return { task: await store.updateTask(t.id, patch) }
  })

  // ---------------------------------------------------------------- http plumbing
  async function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const c of req) {
      size += (c as Buffer).length
      if (size > limit) throw new HttpError(413, '文件太大')
      chunks.push(c as Buffer)
    }
    return Buffer.concat(chunks)
  }

  async function serveFile(res: http.ServerResponse, f: FileReply['__file']) {
    let size: number
    try {
      size = (await stat(f.path)).size
    } catch {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '文件不存在' }))
      return
    }
    const ascii = f.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')
    res.writeHead(200, {
      'content-type': f.type,
      'content-length': size,
      'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'cache-control': 'no-store',
    })
    const stream = createReadStream(f.path)
    stream.pipe(res)
    stream.on('close', () => {
      if (f.cleanup) unlink(f.path).catch(() => {})
    })
  }

  const gzCache = new Map<string, { mtime: number; data: Buffer }>()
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
      const ext = path.extname(file)
      const headers: Record<string, string> = {
        'content-type': MIME[ext] ?? 'application/octet-stream',
        'x-content-type-options': 'nosniff',
        'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
        vary: 'accept-encoding',
      }
      const st = await stat(file)
      const compressible = ['.js', '.mjs', '.css', '.html', '.json', '.svg', '.wasm', '.map'].includes(ext)
      if (compressible && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
        let hit = gzCache.get(file)
        if (!hit || hit.mtime !== st.mtimeMs) {
          hit = { mtime: st.mtimeMs, data: gzipSync(await readFile(file), { level: 6 }) }
          gzCache.set(file, hit)
        }
        res.writeHead(200, { ...headers, 'content-encoding': 'gzip', 'content-length': String(hit.data.length) })
        res.end(hit.data)
        return
      }
      res.writeHead(200, headers)
      res.end(await readFile(file))
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('web app not built: run npm run build:web')
    }
  }

  server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local')
    const method = req.method ?? 'GET'
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    for (const [m, re, keys, h] of routes) {
      if (m !== method) continue
      const match = re.exec(url.pathname)
      if (!match) continue
      try {
        const params: Record<string, string> = {}
        keys.forEach((k, i) => (params[k] = decodeURIComponent(match[i + 1])))
        let bodyP: Promise<any> | null = null
        const ctx: Ctx = {
          req,
          params,
          query: url.searchParams,
          raw: (limit) => readRaw(req, limit),
          body: () =>
            (bodyP ??= readRaw(req, 4 * 1024 * 1024).then((b) => {
              if (!b.length) return null
              try {
                return JSON.parse(b.toString('utf8'))
              } catch {
                throw new HttpError(400, 'invalid JSON')
              }
            })),
        }
        const out = await h(ctx)
        if (out && typeof out === 'object' && '__file' in out) return serveFile(res, (out as FileReply).__file)
        sendJson(200, out)
      } catch (err) {
        if (err instanceof HttpError) sendJson(err.status, { error: err.message })
        else {
          log('request failed', { method, path: url.pathname, err: String((err as Error)?.stack ?? err) })
          sendJson(500, { error: '服务器内部错误' })
        }
      }
      return
    }
    if (url.pathname.startsWith('/v1/')) return sendJson(404, { error: 'not found' })
    if (cfg.webRoot && (method === 'GET' || method === 'HEAD')) return serveStatic(req, res, cfg.webRoot)
    sendJson(404, { error: 'not found' })
  })

  // ---------------------------------------------------------------- websocket rooms
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 })
  const rejectUpgrade = (socket: Duplex, code: number, msg: string) => {
    socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`)
    socket.destroy()
  }
  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local')
      // SuperDoc names rooms "sd2/v2.1/<documentId>"
      const m = /^\/v1\/rooms\/(?:sd2\/[^/]+\/)?([^/]+)$/.exec(url.pathname)
      if (!m || !DOC_ID.test(m[1])) return rejectUpgrade(socket, 404, 'Not Found')
      const docId = m[1]
      const sid = url.searchParams.get('session') ?? ''
      const p = verify(url.searchParams.get('auth'))
      if (!p || p.typ !== 'room' || p.sid !== sid) return rejectUpgrade(socket, 401, 'Unauthorized')
      const session = await store.getSession(sid)
      if (!session || session.doc_id !== docId || session.revoked_at) return rejectUpgrade(socket, 403, 'Forbidden')
      const room = await rooms.get(docId)
      if (room.revoked.has(sid)) return rejectUpgrade(socket, 403, 'Forbidden')
      if (room.state !== 'ready' && session.kind !== 'system') return rejectUpgrade(socket, 423, 'Locked')
      if (session.kind === 'agent') {
        const t = session.task_id ? await store.getTask(session.task_id) : null
        if (!t || t.status !== 'running') return rejectUpgrade(socket, 403, 'Forbidden')
      }
      wss.handleUpgrade(req, socket, head, (ws) => room.addConn({ ws, session, awarenessIds: new Set() }))
    } catch (err) {
      log('upgrade failed', { err: String(err) })
      rejectUpgrade(socket, 500, 'Internal Server Error')
    }
  })

  return {
    server,
    rooms,
    superdoc,
    sign,
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>((r) => server.close(() => r()))
      await rooms.closeAll()
      await superdoc.dispose()
    },
  }
}
