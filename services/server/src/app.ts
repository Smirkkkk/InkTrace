import http from 'node:http'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { WebSocketServer } from 'ws'
import {
  COMPILERS,
  SIGN_PREAMBLE,
  applyEditsToYText,
  attributeFiles,
  changeSetFromUpdates,
  charsByClient,
  createBlobFile,
  createTextFile,
  fileById,
  fileByPath,
  findSignSpots,
  hasCJK,
  isTextPath,
  listFiles,
  mainFile,
  normalizePath,
  outline,
  planRevert,
  setCompiler,
  setMain,
  signDate,
  snapshot,
  type Compiler,
  type Receipt,
  type RevertPlan,
} from '@inktrace/document-core'
import { BlobStore, mimeOf } from './blobs'
import { Rooms, type Room } from './room'
import { TexToolchain, type CompileResult } from './tex'
import { parseIntent } from './intent'
import type { DocumentRow, ProjectRow, SessionKind, SessionRow, Store, Task, TaskStatus } from './store/types'

export interface AppConfig {
  secret: string
  workerToken: string
  dataDir: string
  assetsDir: string
  webRoot?: string | null
  snapshotEvery?: number
  commitTimeoutMs?: number
  tex?: TexToolchain
  texBin?: string | null
  pandoc?: string
  sandbox?: 'bwrap' | 'none'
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
  __file: { path: string; name: string; type: string; cleanup?: boolean; inline?: boolean }
}
interface BytesReply {
  __bytes: { data: Buffer; name: string; type: string; inline?: boolean }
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
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
}

const rid = (prefix: string) => prefix + randomBytes(9).toString('base64url').replace(/[-_]/g, 'x')

type Template = 'sample' | 'blank' | 'contract' | 'bid'
const TEMPLATES: Record<Template, { project: string; doc: string | null }> = {
  sample: { project: '示例：协作写作中的修改追踪', doc: '协作写作中的修改追踪' },
  blank: { project: '未命名项目', doc: null },
  contract: { project: '示例：技术服务合同', doc: '技术服务合同' },
  bid: { project: '示例：投标文件（投标函）', doc: '投标文件' },
}
const DOC_ID = /^[A-Za-z0-9]+$/
const MAX_UPLOAD = 100 * 1024 * 1024
const MAX_FILES = 2000

interface ProjectFiles {
  texts: Array<{ path: string; text: string }>
  blobs: Array<{ path: string; bytes: Buffer }>
  main: string | null
  compiler: Compiler
  warnings: string[]
}

/** Escape text for use inside a LaTeX argument. */
export function latexEscape(s: string): string {
  return s.replace(/[\\{}#$%&_^~]/g, (c) => ({ '\\': '\\textbackslash{}', '^': '\\^{}', '~': '\\~{}' })[c] ?? '\\' + c)
}

/** Which engine a project wants: magic comment first, then package hints. */
export function guessCompiler(main: string): Compiler {
  const magic = /^%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*(\w+)/im.exec(main)
  if (magic) {
    const p = magic[1].toLowerCase()
    if (p === 'xelatex' || p === 'lualatex' || p === 'pdflatex') return p
  }
  if (/\\usepackage(?:\[[^\]]*\])?\{[^}]*luatexja/.test(main)) return 'lualatex'
  if (/\\documentclass(?:\[[^\]]*\])?\{ctex|\\usepackage(?:\[[^\]]*\])?\{[^}]*(?:ctex|xeCJK|fontspec)/.test(main)) return 'xelatex'
  return 'pdflatex'
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
function asText(b: Uint8Array): string | null {
  try {
    return utf8.decode(b).replace(/^﻿/, '')
  } catch {
    return null
  }
}

/** Files of a LaTeX project from a .zip, with size and path checks. */
export function filesFromZip(bytes: Buffer): ProjectFiles {
  let total = 0
  let count = 0
  const parts = unzipSync(new Uint8Array(bytes), {
    filter: (f) => {
      if (f.name.endsWith('/') || /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)(\/|$)/.test(f.name)) return false
      count++
      total += f.originalSize
      if (count > MAX_FILES) throw new HttpError(413, `文件太多（超过 ${MAX_FILES} 个）`)
      if (total > 300 * 1024 * 1024) throw new HttpError(413, '解压后超过 300 MB')
      return true
    },
  })
  const names = Object.keys(parts)
  // one top-level folder around everything: strip it
  const tops = new Set(names.map((n) => n.split('/')[0]))
  const strip = tops.size === 1 && names.every((n) => n.includes('/')) ? [...tops][0] + '/' : ''
  const out: ProjectFiles = { texts: [], blobs: [], main: null, compiler: 'pdflatex', warnings: [] }
  for (const n of names) {
    const p = normalizePath(n.slice(strip.length))
    if (!p) {
      out.warnings.push(`跳过不安全的路径：${n}`)
      continue
    }
    const data = parts[n]
    const text = isTextPath(p) ? asText(data) : null
    if (text !== null) out.texts.push({ path: p, text })
    else out.blobs.push({ path: p, bytes: Buffer.from(data) })
  }
  const tex = out.texts.filter((t) => t.path.endsWith('.tex') && /\\documentclass\b/.test(t.text))
  const main = tex.find((t) => t.path === 'main.tex') ?? tex.sort((a, b) => a.path.split('/').length - b.path.split('/').length)[0]
  out.main = main?.path ?? null
  if (main) out.compiler = guessCompiler(main.text)
  if (!out.texts.length) throw new HttpError(400, '压缩包里没有 LaTeX 源文件')
  return out
}

export function createApp(store: Store, cfg: AppConfig) {
  const log = cfg.log ?? ((msg: string, extra?: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra })))
  const rooms = new Rooms({ store, log, snapshotEvery: cfg.snapshotEvery ?? 200 })
  const busy = new Set<string>()
  const taskChains = new Map<string, Promise<unknown>>()
  const sourcesDir = path.join(cfg.dataDir, 'sources')
  const blobs = new BlobStore(path.join(cfg.dataDir, 'blobs'))
  const tex =
    cfg.tex ??
    new TexToolchain({
      texBin: cfg.texBin ?? null,
      pandoc: cfg.pandoc ?? 'pandoc',
      sandbox: cfg.sandbox ?? (existsSync('/usr/bin/bwrap') ? 'bwrap' : 'none'),
      dataDir: cfg.dataDir,
      assetsDir: cfg.assetsDir,
      log,
    })
  let server!: http.Server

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
    if (doc.state !== 'ready') throw new HttpError(409, doc.state === 'failed' ? '这个项目导入失败' : '项目正在导入')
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
  /** Write once as a short-lived session of `kind` for `userId`. */
  async function writeOnce(room: Room, kind: SessionKind, userId: string | null, taskId: string | null, mutate: Parameters<Room['applyAs']>[1]) {
    const sess = await newSession(room.docId, kind, userId, taskId)
    try {
      room.applyAs(sess, mutate)
      await room.flush()
    } finally {
      await revoke(room, [sess.id])
    }
    return sess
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
  const cleanName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 120)
  const titleFrom = (filename: string) => cleanName(filename.replace(/\.(docx|zip|tex)$/i, '')) || '未命名项目'
  const looksLikeZip = (b: Buffer) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04

  async function readTemplate(name: Template, title: string): Promise<ProjectFiles> {
    const root = path.join(cfg.assetsDir, 'templates', name)
    const out: ProjectFiles = { texts: [], blobs: [], main: 'main.tex', compiler: 'xelatex', warnings: [] }
    const walk = async (rel: string) => {
      for (const ent of await readdir(path.join(root, rel), { withFileTypes: true })) {
        const p = rel ? rel + '/' + ent.name : ent.name
        if (ent.isDirectory()) await walk(p)
        else if (isTextPath(p)) out.texts.push({ path: p, text: (await readFile(path.join(root, p), 'utf8')).replaceAll('{{title}}', latexEscape(title)) })
        else out.blobs.push({ path: p, bytes: await readFile(path.join(root, p)) })
      }
    }
    await walk('')
    return out
  }

  /** Turn an upload (.docx, .zip, .tex) into project files. */
  async function filesFromUpload(filename: string, bytes: Buffer): Promise<ProjectFiles> {
    const lower = filename.toLowerCase()
    if (lower.endsWith('.tex')) {
      const text = asText(bytes)
      if (text === null) throw new HttpError(400, '.tex 文件不是 UTF-8 编码')
      return { texts: [{ path: 'main.tex', text }], blobs: [], main: 'main.tex', compiler: guessCompiler(text), warnings: [] }
    }
    if (!looksLikeZip(bytes)) throw new HttpError(400, '请上传 .docx、.zip（LaTeX 项目）或 .tex 文件')
    if (lower.endsWith('.zip')) return filesFromZip(bytes)
    try {
      return await tex.docxToLatex(bytes)
    } catch (err: any) {
      throw new HttpError(422, String(err?.message ?? err).slice(0, 400))
    }
  }

  /** Create a document (LaTeX workspace room) and fill it as one system write. */
  async function createWorkspace(project: ProjectRow, files: ProjectFiles, userId: string, source: { name: string; bytes: Buffer } | null, title: string): Promise<DocumentRow> {
    const id = rid('d')
    if (source) {
      await mkdir(sourcesDir, { recursive: true })
      await writeFile(path.join(sourcesDir, id + path.extname(source.name).toLowerCase()), source.bytes)
    }
    await store.createDocument({
      id,
      project_id: project.id,
      title,
      state: 'initializing',
      source_name: source ? cleanName(source.name) : null,
      source_sha256: source ? createHash('sha256').update(source.bytes).digest('hex') : null,
      source_bytes: source ? source.bytes.length : null,
      created_by: userId,
    })
    const room = await rooms.get(id)
    room.state = 'initializing'
    try {
      const stored = await Promise.all(files.blobs.map(async (b) => ({ path: b.path, ...(await blobs.put(b.bytes)) })))
      await writeOnce(room, 'system', userId, null, (doc) => {
        let mainId: string | null = null
        for (const t of files.texts) {
          const fid = createTextFile(doc, t.path, t.text)
          if (t.path === files.main) mainId = fid
        }
        for (const b of stored) createBlobFile(doc, b.path, { sha256: b.sha256, bytes: b.bytes, mime: mimeOf(b.path) })
        if (mainId) setMain(doc, mainId)
        setCompiler(doc, files.compiler)
      })
      if (!listFiles(room.doc).length) throw new Error('没有导入任何文件')
      room.state = 'ready'
      await store.setDocumentState(id, 'ready')
    } catch (err: any) {
      room.state = 'failed'
      await store.setDocumentState(id, 'failed')
      log('workspace import failed', { docId: id, err: String(err?.message ?? err) })
      throw new HttpError(422, `导入失败：${String(err?.message ?? err).slice(0, 200)}`)
    }
    await store.touchProject(project.id)
    return (await store.getDocument(id))!
  }

  async function sourceFile(doc: DocumentRow): Promise<string | null> {
    if (!doc.source_name) return null
    const f = path.join(sourcesDir, doc.id + path.extname(doc.source_name).toLowerCase())
    return existsSync(f) ? f : null
  }

  /**
   * Revert the writes of some sessions. The plan is computed from Yjs items
   * and applied in the same synchronous step, under a revert session.
   */
  async function revertSessions(docId: string, sessionIds: string[], userId: string, taskId: string | null) {
    const room = await rooms.get(docId)
    await room.flush()
    const cs = changeSetFromUpdates(await store.updatesBySessions(docId, sessionIds))
    let plan!: RevertPlan
    const sess = await newSession(docId, 'revert', userId, taskId)
    try {
      room.applyAs(sess, (doc) => {
        plan = planRevert(doc, cs)
        for (const f of plan.files) {
          const e = fileById(doc, f.fileId)
          if (e?.text) applyEditsToYText(e.text, f.edits)
        }
      })
      await room.flush()
    } finally {
      await revoke(room, [sess.id])
    }
    return {
      removedChars: plan.removedChars,
      restoredChars: plan.restoredChars,
      files: plan.files.length,
      paths: plan.files.map((f) => f.path),
      interleaved: plan.interleaved,
      unsupported: plan.unsupported,
    }
  }

  const compileView = (docId: string, r: CompileResult | null) =>
    r && {
      ok: r.ok,
      hash: r.hash,
      at: r.at,
      ms: r.ms,
      cached: !!r.cached,
      pdf_url: r.pdf ? `/v1/docs/${docId}/pdf/${encodeURIComponent(r.hash)}` : null,
      pdf_bytes: r.pdfBytes,
      issues: r.issues,
      errors: r.issues.filter((i) => i.level === 'error').length,
      warnings: r.issues.filter((i) => i.level === 'warning').length,
    }

  // ---------------------------------------------------------------- routes
  const routes: Array<[string, RegExp, string[], Handler]> = []
  const on = (method: string, pattern: string, h: Handler) => {
    const keys: string[] = []
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$')
    routes.push([method, re, keys, h])
  }

  on('GET', '/healthz', async () => ({ ok: true }))
  on('GET', '/v1/toolchain', async () => await tex.version())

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
    const template: Template = TEMPLATES[body.template as Template] ? (body.template as Template) : 'sample'
    const t = TEMPLATES[template]
    const title = cleanName(String(body.title ?? '')) || t.project
    const project = await store.createProject({ id: rid('p'), title, owner_id: u.uid })
    const document = await createWorkspace(project, await readTemplate(template, t.doc ?? title), u.uid, null, title)
    return { project: await store.getProject(project.id), document }
  })

  on('POST', '/v1/projects/import', async (ctx) => {
    const u = await user(ctx)
    const filename = cleanName(ctx.query.get('filename') ?? '') || 'upload'
    const bytes = await ctx.raw(MAX_UPLOAD)
    const files = await filesFromUpload(filename, bytes)
    const title = cleanName(ctx.query.get('title') ?? '') || titleFrom(filename)
    const project = await store.createProject({ id: rid('p'), title, owner_id: u.uid })
    const document = await createWorkspace(project, files, u.uid, { name: filename, bytes }, title)
    return { project: await store.getProject(project.id), document, warnings: files.warnings }
  })

  on('GET', '/v1/projects/:projectId', async (ctx) => {
    await user(ctx)
    const project = await projectOr404(ctx.params.projectId)
    return { project, documents: await store.listDocuments(project.id) }
  })

  // ---- documents (LaTeX workspaces)
  on('GET', '/v1/docs/:docId', async (ctx) => {
    await userOrWorker(ctx)
    const document = await docOr404(ctx.params.docId)
    const room = await rooms.get(document.id)
    const main = document.state === 'ready' ? mainFile(room.doc) : null
    return { document, project: await store.getProject(document.project_id), status: room.status(), main: main && { id: main.id, path: main.path } }
  })

  on('POST', '/v1/docs/:docId/sessions', async (ctx) => {
    const u = await user(ctx)
    const { doc } = await readyRoom(ctx.params.docId)
    const s = await newSession(doc.id, 'human', u.uid)
    return { session_id: s.id, auth: roomAuth(s.id), document_id: doc.id, room_path: '/v1/rooms' }
  })

  on('GET', '/v1/docs/:docId/files', async (ctx) => {
    await userOrWorker(ctx)
    const { room } = await readyRoom(ctx.params.docId)
    const withContent = ctx.query.get('content') === '1'
    const withRuns = ctx.query.get('runs') === '1'
    const runs = withRuns ? new Map(attributeFiles(room.doc).map((f) => [f.id, f.runs])) : null
    const main = mainFile(room.doc)
    return {
      revision: room.seq,
      main: main?.id ?? null,
      compiler: snapshot(room.doc).compiler,
      files: listFiles(room.doc).map((f) => ({
        ...f,
        ...(withContent && f.kind === 'text' ? { text: fileById(room.doc, f.id)!.text!.toString() } : {}),
        ...(runs && f.kind === 'text' ? { runs: runs.get(f.id) ?? [] } : {}),
      })),
    }
  })

  on('GET', '/v1/docs/:docId/files/:fileId/raw', async (ctx): Promise<BytesReply | FileReply> => {
    await user(ctx, true)
    const { room } = await readyRoom(ctx.params.docId)
    const e = fileById(room.doc, ctx.params.fileId)
    if (!e) throw new HttpError(404, '文件不存在')
    const name = e.path.split('/').pop()!
    if (e.text) return { __bytes: { data: Buffer.from(e.text.toString()), name, type: 'text/plain; charset=utf-8', inline: true } }
    if (!e.blob || !blobs.has(e.blob.sha256)) throw new HttpError(404, '文件内容不存在')
    return { __file: { path: blobs.file(e.blob.sha256), name, type: e.blob.mime, inline: ctx.query.get('download') !== '1' } }
  })

  /** Upload a file into the workspace (images, .bib, ...). Text files become editable text. */
  on('POST', '/v1/docs/:docId/files', async (ctx) => {
    const u = await user(ctx)
    const { room } = await readyRoom(ctx.params.docId)
    const p = normalizePath(ctx.query.get('path') ?? '')
    if (!p) throw new HttpError(400, '文件路径不合法')
    const bytes = await ctx.raw(MAX_UPLOAD)
    const text = isTextPath(p) ? asText(bytes) : null
    const existing = fileByPath(room.doc, p)
    if (existing && ctx.query.get('overwrite') !== '1') throw new HttpError(409, `已经有 ${p}`)
    const blob = text === null ? await blobs.put(bytes) : null
    let id = existing?.id ?? null
    await writeOnce(room, 'human', u.uid, null, (doc) => {
      const cur = id ? fileById(doc, id) : null
      if (cur && text !== null && cur.text) {
        cur.text.delete(0, cur.text.length)
        cur.text.insert(0, text)
      } else if (cur && blob && cur.blob) {
        cur.map.set('blob', { sha256: blob.sha256, bytes: blob.bytes, mime: mimeOf(p) })
      } else {
        if (cur) doc.getMap('files').delete(cur.id)
        id = text !== null ? createTextFile(doc, p, text) : createBlobFile(doc, p, { sha256: blob!.sha256, bytes: blob!.bytes, mime: mimeOf(p) })
      }
    })
    return { file: listFiles(room.doc).find((f) => f.id === id) ?? null }
  })

  on('POST', '/v1/docs/:docId/settings', async (ctx) => {
    const u = await user(ctx)
    const { room } = await readyRoom(ctx.params.docId)
    const body = (await ctx.body()) ?? {}
    const compiler = body.compiler as Compiler | undefined
    if (compiler !== undefined && !COMPILERS.includes(compiler)) throw new HttpError(400, '不支持的编译器')
    const main = body.main as string | undefined
    if (main !== undefined && !fileById(room.doc, main)?.text) throw new HttpError(400, '主文件需要是文本文件')
    await writeOnce(room, 'human', u.uid, null, (doc) => {
      if (compiler) setCompiler(doc, compiler)
      if (main) setMain(doc, main)
    })
    return { main: mainFile(room.doc)?.id ?? null, compiler: snapshot(room.doc).compiler }
  })

  on('GET', '/v1/docs/:docId/outline', async (ctx) => {
    await userOrWorker(ctx)
    const { room } = await readyRoom(ctx.params.docId)
    return { revision: room.seq, outline: outline(room.doc) }
  })

  on('GET', '/v1/docs/:docId/actors', async (ctx) => {
    await userOrWorker(ctx)
    const { room, doc } = await readyRoom(ctx.params.docId)
    const chars = charsByClient(room.doc)
    const actors = (await store.listActors(doc.id)).map((a) => ({ ...a, chars: chars.get(a.client_id) ?? 0 }))
    return { actors }
  })

  on('GET', '/v1/docs/:docId/history', async (ctx) => {
    await user(ctx)
    const doc = await docOr404(ctx.params.docId)
    return { history: await store.history(doc.id) }
  })

  on('GET', '/v1/docs/:docId/activity', async (ctx) => {
    await userOrWorker(ctx)
    const { room } = await readyRoom(ctx.params.docId)
    return { files: room.activity() }
  })

  // ---- compile and exports
  on('POST', '/v1/docs/:docId/compile', async (ctx) => {
    await user(ctx)
    const { doc, room } = await readyRoom(ctx.params.docId)
    const res = await tex.compile(doc.id, snapshot(room.doc), blobs)
    return { compile: compileView(doc.id, res), revision: room.seq }
  })

  on('GET', '/v1/docs/:docId/compile', async (ctx) => {
    await user(ctx)
    const doc = await docOr404(ctx.params.docId)
    return { compile: compileView(doc.id, tex.lastResult(doc.id)) }
  })

  on('GET', '/v1/docs/:docId/compile/log', async (ctx): Promise<BytesReply> => {
    await user(ctx, true)
    const doc = await docOr404(ctx.params.docId)
    const r = tex.lastResult(doc.id)
    return { __bytes: { data: Buffer.from(r?.log ?? ''), name: 'output.log', type: 'text/plain; charset=utf-8', inline: true } }
  })

  on('GET', '/v1/docs/:docId/pdf/:hash', async (ctx): Promise<FileReply> => {
    await user(ctx, true)
    const doc = await docOr404(ctx.params.docId)
    const r = tex.lastResult(doc.id)
    const want = path.join(cfg.dataDir, 'pdf', doc.id, ctx.params.hash.replace(/[^0-9a-z]/gi, '') + '.pdf')
    const file = r?.pdf === want || existsSync(want) ? want : null
    if (!file) throw new HttpError(404, '这个版本的 PDF 已经不在了，请重新编译')
    return { __file: { path: file, name: `${doc.title}.pdf`, type: 'application/pdf', inline: ctx.query.get('download') !== '1' } }
  })

  on('GET', '/v1/docs/:docId/export/pdf', async (ctx): Promise<FileReply> => {
    await user(ctx, true)
    const { doc, room } = await readyRoom(ctx.params.docId)
    const r = await tex.compile(doc.id, snapshot(room.doc), blobs)
    if (!r.pdf) throw new HttpError(422, '编译没有生成 PDF：' + (r.issues.find((i) => i.level === 'error')?.message ?? ''))
    return { __file: { path: r.pdf, name: `${doc.title}.pdf`, type: 'application/pdf' } }
  })

  on('GET', '/v1/docs/:docId/export/docx', async (ctx): Promise<FileReply> => {
    await user(ctx, true)
    const { doc, room } = await readyRoom(ctx.params.docId)
    return withLock('docx:' + doc.id, async () => {
      const ref = await sourceFile(doc)
      try {
        const out = await tex.latexToDocx(doc.id, snapshot(room.doc), blobs, ref && ref.endsWith('.docx') ? ref : null)
        return { __file: { path: out, name: `${doc.title}.docx`, type: DOCX, cleanup: true } }
      } catch (err: any) {
        throw new HttpError(422, String(err?.message ?? err).slice(0, 400))
      }
    })
  })

  on('GET', '/v1/docs/:docId/export/zip', async (ctx): Promise<BytesReply> => {
    await user(ctx, true)
    const { doc, room } = await readyRoom(ctx.params.docId)
    const snap = snapshot(room.doc)
    const files: Record<string, Uint8Array> = {}
    for (const t of snap.texts) if (normalizePath(t.path) === t.path) files[t.path] = strToU8(t.text)
    for (const b of snap.blobs) if (normalizePath(b.path) === b.path && blobs.has(b.sha256)) files[b.path] = new Uint8Array(await blobs.get(b.sha256))
    return { __bytes: { data: Buffer.from(zipSync(files, { level: 6 })), name: `${doc.title}.zip`, type: 'application/zip' } }
  })

  on('GET', '/v1/docs/:docId/source', async (ctx): Promise<FileReply> => {
    await user(ctx, true)
    const doc = await docOr404(ctx.params.docId)
    const f = await sourceFile(doc)
    if (!f || !doc.source_name) throw new HttpError(404, '这个项目没有导入原件')
    const ext = path.extname(doc.source_name)
    return { __file: { path: f, name: `${doc.title}（原件）${ext}`, type: mimeOf(doc.source_name) } }
  })

  // ---- tasks
  on('GET', '/v1/docs/:docId/tasks', async (ctx) => {
    await user(ctx)
    return { tasks: await store.listTasks(ctx.params.docId) }
  })

  async function createReplaceTask(docId: string, uid: string, find: string, replace: string) {
    if (!find || find.length > 200 || replace.length > 200) throw new HttpError(400, '查找内容需要 1 到 200 个字符')
    if (find === replace) throw new HttpError(400, '查找和替换的内容相同')
    return store.createTask({
      id: rid('t'),
      doc_id: docId,
      kind: 'replace_term',
      title: `把“${find}”替换为“${replace}”`,
      params: { find, replace },
      status: 'queued',
      epoch: 1,
      created_by: uid,
    })
  }

  on('POST', '/v1/docs/:docId/tasks', async (ctx) => {
    const u = await user(ctx)
    const { doc } = await readyRoom(ctx.params.docId)
    const body = (await ctx.body()) ?? {}
    const kind = String(body.kind ?? 'replace_term')
    if (kind !== 'replace_term') throw new HttpError(400, '暂不支持这种任务')
    return { task: await createReplaceTask(doc.id, u.uid, String(body.find ?? ''), String(body.replace ?? '')) }
  })

  // ---- signatures: spots found in the source, signing writes the image in as the signer
  async function signatureView(docId: string, room: Room) {
    const records = await store.listSignatures(docId)
    const spots = findSignSpots(room.doc).map((s) => {
      const rec = s.image ? [...records].reverse().find((r) => r.path === s.image && !r.removed_at) : null
      return { ...s, signer: rec ? { name: rec.user_name, user_id: rec.user_id, at: rec.created_at, id: rec.id } : null }
    })
    return { spots, records }
  }

  on('GET', '/v1/docs/:docId/signatures', async (ctx) => {
    await user(ctx)
    const { doc, room } = await readyRoom(ctx.params.docId)
    return await signatureView(doc.id, room)
  })

  on('POST', '/v1/docs/:docId/sign', async (ctx) => {
    const u = await user(ctx)
    const { doc, room } = await readyRoom(ctx.params.docId)
    const body = (await ctx.body()) ?? {}
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image ?? ''))
    if (!m) throw new HttpError(400, '签名需要是 PNG 图片')
    const png = Buffer.from(m[1], 'base64')
    if (png.length < 40 || png.length > 3 * 1024 * 1024 || png.readUInt32BE(0) !== 0x89504e47) throw new HttpError(400, '签名图片无效或太大（最大 3 MB）')
    const spotId = String(body.spot_id ?? '')
    const spot = findSignSpots(room.doc).find((s) => s.id === spotId)
    if (!spot) throw new HttpError(404, '没有找到这个签字位置，文档可能刚被修改，请刷新后再试')
    if (spot.signed) throw new HttpError(409, '这里已经签过了')
    if (spot.kind === 'date') throw new HttpError(400, '日期会在签字时自动填写')
    const blob = await blobs.put(png)
    const sigId = rid('g')
    const path = `signatures/${sigId}.png`
    let dated = false
    await writeOnce(room, 'human', u.uid, null, (d) => {
      const spots = findSignSpots(d)
      const cur = spots.find((s) => s.id === spotId)
      if (!cur || cur.signed) throw new HttpError(409, '这个位置刚被修改或已经签过，请刷新后再试')
      const text = fileById(d, cur.fileId)!.text!
      // edits from the end of the file backwards keep earlier offsets valid
      const date = spots.find((s) => s.fileId === cur.fileId && s.kind === 'date' && s.labelStart > cur.labelStart && s.line - cur.line <= 3)
      if (date) {
        text.delete(date.blankStart, date.blankEnd - date.blankStart)
        text.insert(date.blankStart, signDate(new Date(), hasCJK(text.toString())))
        dated = true
      }
      text.delete(cur.blankStart, cur.blankEnd - cur.blankStart)
      text.insert(cur.blankStart, cur.kind === 'seal' ? `\\InkSeal{${path}}` : `\\InkSigned{${path}}`)
      createBlobFile(d, path, { sha256: blob.sha256, bytes: blob.bytes, mime: 'image/png' })
      const main = mainFile(d)?.text
      if (main) {
        const src = main.toString()
        const missing = SIGN_PREAMBLE.filter((p) => !p.test.test(src)).map((p) => p.line)
        const at = src.indexOf('\\begin{document}')
        if (missing.length && at >= 0) main.insert(at, missing.join('\n') + '\n')
      }
    })
    await store.addSignature({ id: sigId, doc_id: doc.id, user_id: u.uid, spot_id: spotId, label: spot.label, kind: spot.kind, path, sha256: blob.sha256, revision: room.seq })
    await store.touchProject(doc.project_id)
    return { ...(await signatureView(doc.id, room)), signed: spotId, dated }
  })

  on('POST', '/v1/docs/:docId/unsign', async (ctx) => {
    const u = await user(ctx)
    const { doc, room } = await readyRoom(ctx.params.docId)
    const spotId = String((await ctx.body())?.spot_id ?? '')
    const spot = findSignSpots(room.doc).find((s) => s.id === spotId)
    if (!spot?.signed) throw new HttpError(404, '这个位置没有签名')
    await writeOnce(room, 'human', u.uid, null, (d) => {
      const cur = findSignSpots(d).find((s) => s.id === spotId)
      if (!cur?.signed) throw new HttpError(409, '这个位置刚被修改，请刷新后再试')
      const text = fileById(d, cur.fileId)!.text!
      text.delete(cur.blankStart, cur.blankEnd - cur.blankStart)
      text.insert(cur.blankStart, '\\underline{\\hspace{4cm}}')
    })
    for (const r of await store.listSignatures(doc.id)) if (r.path === spot.image && !r.removed_at) await store.markSignatureRemoved(r.id)
    return await signatureView(doc.id, room)
  })

  // ---- agent conversation (shared by everyone in the project)
  on('GET', '/v1/docs/:docId/chat', async (ctx) => {
    await user(ctx)
    const doc = await docOr404(ctx.params.docId)
    return { messages: await store.listChat(doc.id) }
  })

  on('POST', '/v1/docs/:docId/chat', async (ctx) => {
    const u = await user(ctx)
    const { doc } = await readyRoom(ctx.params.docId)
    const text = String((await ctx.body())?.text ?? '').trim()
    if (!text || text.length > 2000) throw new HttpError(400, '消息需要 1 到 2000 个字符')
    const mine = await store.addChat({ id: rid('m'), doc_id: doc.id, role: 'user', user_id: u.uid, text, task_id: null })
    const say = (reply: string, task_id: string | null = null) => store.addChat({ id: rid('m'), doc_id: doc.id, role: 'agent', user_id: null, text: reply, task_id })
    const intent = parseIntent(text)
    let reply
    try {
      if (intent.kind === 'replace_term') {
        const t = await createReplaceTask(doc.id, u.uid, intent.find, intent.replace)
        reply = await say(`好的，我把源稿里的“${intent.find}”逐处改成“${intent.replace}”。命令、注释和 \\label、\\cite 这类参数不动；有人正在输入的段落先跳过，等他们停下再改。`, t.id)
      } else if (intent.kind === 'stop') {
        const running = (await store.listTasks(doc.id)).find((t) => t.status === 'running' || t.status === 'queued')
        if (!running) reply = await say('现在没有正在进行的任务。')
        else {
          const t = await stopTask(running)
          const n = Number((t.progress as any)?.applied ?? 0)
          reply = await say(`已停止这个任务（${t.title}）。停止前完成的 ${n} 处保留在源稿里，之后的写入都会被服务端拒绝。要连这些也撤掉，跟我说“撤回”。`, t.id)
        }
      } else if (intent.kind === 'revert') {
        const t = (await store.listTasks(doc.id)).find((x) => !x.reverted_at && (Number((x.report as any)?.applied ?? (x.progress as any)?.applied ?? 0) > 0 || x.status === 'running'))
        if (!t) reply = await say('没有可以撤回的任务。')
        else {
          const r = await withLock('task:' + t.id, async () => {
            const stopped = await stopTask(t)
            const report = await revertSessions(stopped.doc_id, await agentSessions(stopped), u.uid, stopped.id)
            for (const rc of await store.listReceipts(stopped.doc_id, stopped.id)) if (rc.status === 'applied') await store.markReceiptReverted(rc.op_id)
            await store.updateTask(stopped.id, { reverted_at: new Date().toISOString(), revert_report: report })
            return report
          })
          reply = await say(
            `已撤回这个任务（${t.title}）：移除我写的 ${r.removedChars} 个字，恢复原文 ${r.restoredChars} 个字。` +
              (r.interleaved.length ? `${r.interleaved.join('、')} 里有人在我写的文字中间补充了内容，已原样保留，请对照一下。` : ''),
            t.id,
          )
        }
      } else {
        reply = await say(
          '我现在还没有接入语言模型，能做的是：在整个项目里查找替换（逐处修改，可以随时停止或撤回）。可以这样说：\n· 把“方法”替换为“分析框架”\n· agent → 智能体\n· 停止\n· 撤回',
        )
      }
    } catch (err) {
      reply = await say(`没有执行：${err instanceof HttpError ? err.message : String((err as Error)?.message ?? err)}`)
    }
    return { messages: [mine, reply] }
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
    }
    await room.flush()
    if (!room.revoked.has(sid)) await revoke(room, [sid]) // single-use session
    const receipt: Receipt = {
      op_id: ctx.params.opId,
      doc_id: t.doc_id,
      task_id: t.id,
      status,
      ...(reason ? { reason } : {}),
      ...(body.file_id ? { file_id: String(body.file_id) } : {}),
      ...(body.path ? { path: String(body.path) } : {}),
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

  const disposition = (name: string, inline?: boolean) => {
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')
    return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
  }

  async function serveFile(res: http.ServerResponse, f: FileReply['__file']) {
    let size: number
    try {
      size = (await stat(f.path)).size
    } catch {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '文件不存在' }))
      return
    }
    res.writeHead(200, {
      'content-type': f.type,
      'content-length': size,
      'content-disposition': disposition(f.name, f.inline),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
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
        if (out && typeof out === 'object' && '__bytes' in out) {
          const b = (out as BytesReply).__bytes
          res.writeHead(200, { 'content-type': b.type, 'content-length': b.data.length, 'content-disposition': disposition(b.name, b.inline), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
          return res.end(b.data)
        }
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
      const m = /^\/v1\/rooms\/([^/]+)$/.exec(url.pathname)
      if (!m || !DOC_ID.test(m[1])) return rejectUpgrade(socket, 404, 'Not Found')
      const docId = m[1]
      const sid = url.searchParams.get('session') ?? ''
      const p = verify(url.searchParams.get('auth'))
      if (!p || p.typ !== 'room' || p.sid !== sid) return rejectUpgrade(socket, 401, 'Unauthorized')
      const session: SessionRow | null = await store.getSession(sid)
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
    tex,
    blobs,
    sign,
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>((r) => server.close(() => r()))
      await rooms.closeAll()
    },
  }
}
