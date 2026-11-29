import http from 'node:http'
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { WebSocketServer } from 'ws'
import {
  docLocale,
  engineFor,
  pickMain,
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
  locateText,
  wordHunks,
} from '@inktrace/document-core'
import * as Y from 'yjs'
import { effortsOf, type ModelSources } from '@inktrace/models'
import { BlobStore, mimeOf } from './blobs'
import { Rooms, type Room } from './room'
import { TexToolchain, type CompileResult } from './tex'
import { texLang } from './texlang'
import { type Intent, asksForHelp, parseIntent } from './intent'
import { L, LocalMsg, MsgError, render, requestLang } from './i18n'
import { MATCH_THRESHOLD, checkPhoto, cosine, type FaceVerifier } from './face'
import { ROLES, type NewProposal, type Proposal, type SignatureRow, type DocumentRow, type ProjectRow, type Role, type SessionKind, type SessionRow, type Store, type Task, type TaskStatus } from './store/types'

export interface AppConfig {
  secret: string
  workerToken: string
  dataDir: string
  assetsDir: string
  webRoot?: string | null
  snapshotEvery?: number
  commitTimeoutMs?: number
  tex?: TexToolchain
  /** per-compile limit; LuaLaTeX papers with PDF tagging need a few minutes */
  compileTimeoutMs?: number
  texBin?: string | null
  pandoc?: string
  sandbox?: 'bwrap' | 'none'
  /** name-only login for tests and local demos; off in production */
  devLogin?: boolean
  /** face analysis for signing; without it nobody can sign or seal */
  face?: FaceVerifier | null
  /** where the agent's model comes from; without it the agent only finds and replaces */
  models?: ModelSources | null
  /** behind a reverse proxy on this machine (Caddy, nginx): take the client's address from X-Forwarded-For */
  trustProxy?: boolean
  /** who may create an account: anyone (default), only people holding an invite link, or nobody; the first account always may */
  registration?: 'open' | 'invite' | 'closed'
  log?: (msg: string, extra?: Record<string, unknown>) => void
}

type Need = 'view' | 'sign' | 'edit' | 'own'
interface UserCtx {
  uid: string
  name: string
  sid: string | null
}
const NEED: Record<Need, Role[]> = {
  view: ['viewer', 'signer', 'editor', 'owner'],
  sign: ['signer', 'editor', 'owner'],
  edit: ['editor', 'owner'],
  own: ['owner'],
}
const DENY: Record<Need, LocalMsg> = {
  view: L('没有权限'),
  sign: L('你在这个项目里没有签署权限'),
  edit: L('你在这个项目里只能查看，不能修改'),
  own: L('只有项目所有者可以这样做'),
}
const LOGIN_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/

class HttpError extends Error {
  readonly msg: LocalMsg | null
  constructor(
    readonly status: number,
    message: string | LocalMsg,
  ) {
    super(String(message))
    this.msg = message instanceof LocalMsg ? message : null
  }
}

interface Ctx {
  req: http.IncomingMessage
  /** the reader's interface language */
  lang: string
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
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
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
const TEMPLATES: Record<Template, { project: LocalMsg; doc: LocalMsg | null }> = {
  sample: { project: L('示例：协作写作中的修改追踪'), doc: L('协作写作中的修改追踪') },
  blank: { project: L('未命名项目'), doc: null },
  contract: { project: L('示例：技术服务合同'), doc: L('技术服务合同') },
  bid: { project: L('示例：投标文件（投标函）'), doc: L('投标文件') },
}
const DOC_ID = /^[A-Za-z0-9]+$/
const MAX_UPLOAD = 100 * 1024 * 1024
const MAX_FILES = 2000

interface ProjectFiles {
  texts: Array<{ path: string; text: string }>
  blobs: Array<{ path: string; bytes: Buffer }>
  main: string | null
  compiler: Compiler
  warnings: Array<string | LocalMsg>
}

/** Escape text for use inside a LaTeX argument. */
export function latexEscape(s: string): string {
  return s.replace(/[\\{}#$%&_^~]/g, (c) => ({ '\\': '\\textbackslash{}', '^': '\\^{}', '~': '\\~{}' })[c] ?? '\\' + c)
}

/** Which engine a project wants: magic comment first, then package hints. */
export function guessCompiler(main: string): Compiler {
  return engineFor(main, 'pdflatex').compiler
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
      if (count > MAX_FILES) throw new HttpError(413, L('文件太多（超过 {0} 个）', MAX_FILES))
      if (total > 300 * 1024 * 1024) throw new HttpError(413, L('解压后超过 300 MB'))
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
      out.warnings.push(L('跳过不安全的路径：{0}', n))
      continue
    }
    const data = parts[n]
    const text = isTextPath(p) ? asText(data) : null
    if (text !== null) out.texts.push({ path: p, text })
    else out.blobs.push({ path: p, bytes: Buffer.from(data) })
  }
  const main = pickMain(out.texts)
  out.main = main?.path ?? null
  if (main) out.compiler = guessCompiler(main.text)
  if (!out.texts.length) throw new HttpError(400, L('压缩包里没有 LaTeX 源文件'))
  return out
}

export function createApp(store: Store, cfg: AppConfig) {
  const log = cfg.log ?? ((msg: string, extra?: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra })))
  const rooms = new Rooms({ store, log, snapshotEvery: cfg.snapshotEvery ?? 200 })
  const busy = new Set<string>()
  const taskChains = new Map<string, Promise<unknown>>()
  const sourcesDir = path.join(cfg.dataDir, 'sources')
  const blobs = new BlobStore(path.join(cfg.dataDir, 'blobs'))
  const models = cfg.models ?? null
  const tex =
    cfg.tex ??
    new TexToolchain({
      texBin: cfg.texBin ?? null,
      pandoc: cfg.pandoc ?? 'pandoc',
      sandbox: cfg.sandbox ?? (existsSync('/usr/bin/bwrap') ? 'bwrap' : 'none'),
      dataDir: cfg.dataDir,
      assetsDir: cfg.assetsDir,
      compileTimeoutMs: cfg.compileTimeoutMs,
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
  // ---------------------------------------------------------------- accounts and login sessions
  const scryptKey = (pw: string, salt: Buffer, n: number) =>
    new Promise<Buffer>((ok, bad) => scrypt(pw.normalize('NFKC'), salt, 32, { N: n, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? bad(e) : ok(k))))
  async function hashPassword(pw: string) {
    const salt = randomBytes(16)
    return `scrypt$16384$${salt.toString('base64')}$${(await scryptKey(pw, salt, 16384)).toString('base64')}`
  }
  async function checkPassword(pw: string, stored: string | null) {
    const [alg, n, salt, hash] = (stored ?? '').split('$')
    if (alg !== 'scrypt' || !salt || !hash) return false
    const got = await scryptKey(pw, Buffer.from(salt, 'base64'), Number(n))
    const want = Buffer.from(hash, 'base64')
    return got.length === want.length && timingSafeEqual(got, want)
  }
  const SESSION_DAYS = 14
  const authCache = new Map<string, { ok: boolean; until: number }>()
  async function startSession(uid: string, name: string) {
    const sid = rid('a')
    const exp = Date.now() + SESSION_DAYS * 86400_000
    await store.createAuthSession({ id: sid, user_id: uid, expires_at: new Date(exp).toISOString() })
    return sign({ typ: 'user', uid, sid, name, exp })
  }
  // 5 failed logins per account, 30 per address (offices share one address), within 15 minutes
  const failures = new Map<string, { n: number; until: number }>()
  const throttled = (keys: string[]) => keys.some((k) => {
    const f = failures.get(k)
    return !!f && f.until > Date.now() && f.n >= (k.startsWith('ip:') ? 30 : 5)
  })
  const noteFailure = (keys: string[]) => {
    const now = Date.now()
    for (const k of keys) {
      const f = failures.get(k)
      if (!f || f.until < now) failures.set(k, { n: 1, until: now + 15 * 60_000 })
      else f.n++
    }
  }
  /**
   * The client's address: the socket's, or, behind a trusted proxy on this
   * machine, the one that proxy added last to X-Forwarded-For (earlier
   * entries come from the client and can be forged).
   */
  const clientIp = (req: http.IncomingMessage) => {
    const peer = String(req.socket.remoteAddress ?? '')
    if (!cfg.trustProxy || !/^(127\.|::1$|::ffff:127\.)/.test(peer)) return peer
    const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    return hops.length ? hops[hops.length - 1] : peer
  }

  const user = async (ctx: Ctx, allowQuery = false): Promise<UserCtx> => {
    const p = verify(bearer(ctx.req) ?? (allowQuery ? ctx.query.get('token') : null))
    if (!p || p.typ !== 'user') throw new HttpError(401, L('请先登录'))
    if (p.sid) {
      const c = authCache.get(p.sid)
      let ok = c && c.until > Date.now() ? c.ok : null
      if (ok === null) {
        const s = await store.getAuthSession(p.sid)
        ok = !!s && !s.revoked_at && Date.parse(s.expires_at) > Date.now() && s.user_id === p.uid
        authCache.set(p.sid, { ok, until: Date.now() + 30_000 })
      }
      if (!ok) throw new HttpError(401, L('登录已失效，请重新登录'))
    } else {
      // name-only tokens exist only while dev login is enabled
      if (!cfg.devLogin || !(await store.getUser(p.uid))) throw new HttpError(401, L('登录已失效，请重新登录'))
    }
    return { uid: p.uid as string, name: p.name as string, sid: (p.sid as string | undefined) ?? null }
  }
  const worker = (ctx: Ctx) => {
    if (!isWorker(ctx.req)) throw new HttpError(401, 'worker token required')
  }

  // ---------------------------------------------------------------- helpers
  async function docOr404(id: string) {
    if (!DOC_ID.test(id)) throw new HttpError(404, L('文档不存在'))
    const d = await store.getDocument(id)
    if (!d) throw new HttpError(404, L('文档不存在'))
    return d
  }
  async function projectAccess(u: UserCtx, projectId: string, need: Need): Promise<Role> {
    const role = await store.getRole(projectId, u.uid)
    if (!role) throw new HttpError(404, L('项目不存在，或你不是这个项目的成员'))
    if ((await store.getProject(projectId))?.deleted_at) throw new HttpError(410, role === 'owner' ? L('这个项目在回收站里，可以在项目列表的“回收站”中恢复') : L('这个项目已被所有者删除'))
    if (!NEED[need].includes(role)) throw new HttpError(403, DENY[need])
    return role
  }
  /** The caller's access to a document; the agent worker (worker token) passes where `worker` is set. */
  async function onDoc(ctx: Ctx, docId: string, need: Need, opts: { query?: boolean; worker?: boolean } = {}): Promise<{ u: UserCtx | null; role: Role; doc: DocumentRow }> {
    if (opts.worker && isWorker(ctx.req)) return { u: null, role: 'owner', doc: await docOr404(docId) }
    const u = await user(ctx, opts.query)
    const doc = await docOr404(docId)
    return { u, role: await projectAccess(u, doc.project_id, need), doc }
  }
  async function readyRoom(id: string): Promise<{ doc: DocumentRow; room: Room }> {
    const doc = await docOr404(id)
    if (doc.state !== 'ready') throw new HttpError(409, doc.state === 'failed' ? L('这个项目导入失败') : L('项目正在导入'))
    return { doc, room: await rooms.get(id) }
  }
  async function projectOr404(id: string) {
    const p = await store.getProject(id)
    if (!p) throw new HttpError(404, L('项目不存在'))
    return p
  }
  async function taskOr404(id: string) {
    const t = await store.getTask(id)
    if (!t) throw new HttpError(404, L('任务不存在'))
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
    if (busy.has(key)) throw new HttpError(409, L('正在处理，请稍候'))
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
      const stopped = (await store.updateTask(cur.id, { status: 'cancelled', epoch: cur.epoch + 1 }))!
      await discardPending(stopped)
      return stopped
    })
  }
  const cleanName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 120)
  const titleFrom = (filename: string, lang: string) => cleanName(filename.replace(/\.(docx|zip|tex)$/i, '')) || render(L('未命名项目'), lang)
  const looksLikeZip = (b: Buffer) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04

  /** A template in the reader's language: Chinese ones for Chinese, English ones (`<name>-en`) otherwise; a blank project in any language. */
  async function readTemplate(name: Template, title: string, lang = 'zh-CN'): Promise<ProjectFiles> {
    const zh = lang.startsWith('zh')
    if (name === 'blank' && !zh) {
      const t = texLang(lang)
      const main = [
        `% !TEX program = ${t.compiler}`,
        `\\documentclass[${t.classOptions}]{${t.docclass}}`,
        t.preamble,
        '\\usepackage[margin=2.5cm]{geometry}',
        '\\usepackage{amsmath,amssymb}',
        '\\usepackage{graphicx}',
        '\\usepackage[hidelinks]{hyperref}',
        '',
        `\\title{${latexEscape(title)}}`,
        '\\author{}',
        '\\date{\\today}',
        '',
        '\\begin{document}',
        '\\maketitle',
        '',
        `\\section{${latexEscape(render(L('引言'), lang))}}`,
        '',
        latexEscape(render(L('在这里开始写作。'), lang)),
        '',
        '\\end{document}',
        '',
      ].filter((l) => l !== null).join('\n')
      return { texts: [{ path: 'main.tex', text: main }], blobs: [], main: 'main.tex', compiler: t.compiler, warnings: [] }
    }
    const localized = !zh && name !== 'blank' && existsSync(path.join(cfg.assetsDir, 'templates', name + '-en'))
    const root = path.join(cfg.assetsDir, 'templates', localized ? name + '-en' : name)
    const out: ProjectFiles = { texts: [], blobs: [], main: 'main.tex', compiler: localized ? 'pdflatex' : 'xelatex', warnings: [] }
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
      if (text === null) throw new HttpError(400, L('.tex 文件不是 UTF-8 编码'))
      return { texts: [{ path: 'main.tex', text }], blobs: [], main: 'main.tex', compiler: guessCompiler(text), warnings: [] }
    }
    if (!looksLikeZip(bytes)) throw new HttpError(400, L('请上传 .docx、.zip（LaTeX 项目）或 .tex 文件'))
    if (lower.endsWith('.zip')) return filesFromZip(bytes)
    try {
      return await tex.docxToLatex(bytes)
    } catch (err: any) {
      throw new HttpError(422, err instanceof MsgError ? err.msg : String(err?.message ?? err).slice(0, 400))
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
      if (!listFiles(room.doc).length) throw new MsgError(L('没有导入任何文件'))
      room.state = 'ready'
      await store.setDocumentState(id, 'ready')
    } catch (err: any) {
      room.state = 'failed'
      await store.setDocumentState(id, 'failed')
      log('workspace import failed', { docId: id, err: String(err?.message ?? err) })
      throw new HttpError(422, L('导入失败：{0}', err instanceof MsgError ? err.msg : String(err?.message ?? err).slice(0, 200)))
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

  // ---------------------------------------------------------------- review
  // In review mode the agent writes nothing: each edit becomes proposals, one
  // per changed word run, anchored with Yjs relative positions so they follow
  // other people's typing. A person accepts (the server then writes it as the
  // agent's operation, with a receipt), rejects, or rejects with a comment
  // (the agent proposes again).
  const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64')
  const anchor = (t: Y.Text, index: number, assoc: number) => b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(t, index, assoc)))
  const unanchor = (doc: Y.Doc, t: Y.Text, rel: string): number | null => {
    try {
      const abs = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Buffer.from(rel, 'base64')), doc)
      return abs && abs.type === t ? abs.index : null
    } catch {
      return null
    }
  }
  /** Where a proposal's original text is now, and whether it still reads the same. */
  function placeOf(doc: Y.Doc, p: Proposal, texts?: Map<string, string>) {
    const t = fileById(doc, p.file_id)?.text ?? null
    if (!t) return { start: null, end: null, stale: true, text: null, line: null }
    const start = unanchor(doc, t, p.start_rel)
    const end = unanchor(doc, t, p.end_rel)
    let s = texts?.get(p.file_id)
    if (s === undefined) {
      s = t.toString()
      texts?.set(p.file_id, s)
    }
    const ok = start !== null && end !== null && end >= start && s.slice(start, end) === p.before
    return { start, end, stale: !ok, text: t, line: start !== null ? s.slice(0, start).split('\n').length : null }
  }
  const proposalView = (doc: Y.Doc, p: Proposal, texts = new Map<string, string>()) => {
    const { start, end, stale, line } = placeOf(doc, p, texts)
    return { ...p, start, end, stale: p.status === 'pending' ? stale : false, line }
  }
  const excerpt = (s: string, n: number) => {
    const t = s.replace(/\s+/g, ' ').trim()
    return t.length > n ? t.slice(0, n - 1) + '…' : t
  }

  /** Turn an agent's edits into proposals. Each edit is one group; each changed word run one proposal. */
  async function addEdits(t: Task, room: Room, edits: any[], revises: string | null) {
    const rows: NewProposal[] = []
    const skipped: Array<{ path: string; reason: string }> = []
    const covered: Array<{ fileId: string; start: number; end: number }> = []
    let groups = 0
    for (const e of edits.slice(0, 300)) {
      const p = String(e?.path ?? '')
      const find = String(e?.find ?? '')
      const replace = String(e?.replace ?? '')
      const f = (p ? fileByPath(room.doc, p) : null) ?? (e?.file_id ? fileById(room.doc, String(e.file_id)) : null)
      if (!f?.text) {
        skipped.push({ path: p, reason: 'file_missing' })
        continue
      }
      if (!find.trim() || find === replace) {
        skipped.push({ path: f.path, reason: 'empty' })
        continue
      }
      // anchors are taken from the live text in this same synchronous step
      const hit = locateText(f.text.toString(), find, typeof e.near === 'number' ? e.near : null)
      if ('error' in hit) {
        skipped.push({ path: f.path, reason: hit.error })
        continue
      }
      const hunks = wordHunks(hit.match, replace)
      if (!hunks.length) continue
      const group = rid('g')
      groups++
      covered.push({ fileId: f.id, start: hit.at, end: hit.at + hit.match.length })
      for (const h of hunks) {
        const s = hit.at + h.start
        const en = hit.at + h.end
        rows.push({
          id: rid('q'), doc_id: t.doc_id, task_id: t.id, group_id: group, file_id: f.id, path: f.path,
          start_rel: anchor(f.text, s, s === en ? -1 : 0), end_rel: anchor(f.text, en, -1),
          before: h.before, after: h.after, why: e.why ? String(e.why).slice(0, 600) : null, revises,
        })
      }
    }
    // a revision takes the place of the pending pieces it covers
    if (revises && covered.length) {
      for (const q of await store.listProposals(t.doc_id, { status: ['pending'] })) {
        const pl = placeOf(room.doc, q)
        if (pl.start === null || pl.end === null) continue
        const hit = covered.some((c) => c.fileId === q.file_id && (pl.start! < c.end && pl.end! > c.start || (pl.start === pl.end && pl.start! >= c.start && pl.start! <= c.end)))
        if (hit) await store.decideProposal(q.id, { status: 'superseded' })
      }
    }
    const created = await store.addProposals(rows)
    return { created: created.length, groups, skipped }
  }

  async function discardPending(t: Task) {
    for (const p of await store.listProposals(t.doc_id, { taskId: t.id, status: ['pending'] })) await store.decideProposal(p.id, { status: 'discarded' })
  }

  /** Accept: write `after` in place of `before`, as the agent's operation, with a receipt; the person who accepted is recorded. */
  async function acceptProposal(uid: string, id: string) {
    const first = await store.getProposal(id)
    if (!first) throw new HttpError(404, L('没有找到这处提议'))
    return onTask('review:' + first.doc_id, async () => {
      const p = (await store.getProposal(id))!
      if (p.status !== 'pending') throw new HttpError(409, L('这一处已经处理过了'))
      const t = await taskOr404(p.task_id)
      if (t.reverted_at) throw new HttpError(409, L('整个任务已经撤回'))
      const { room } = await readyRoom(p.doc_id)
      const opId = 'p:' + p.id
      const sess = await newSession(p.doc_id, 'agent', t.created_by, t.id, opId)
      let at = 0
      try {
        const pl = placeOf(room.doc, p)
        if (pl.stale || !pl.text) throw new HttpError(409, L('原文已经改了，这一处不能直接接受；可以拒绝并写意见，让 agent 按现在的文字重新提议'))
        at = pl.start!
        room.applyAs(sess, () => {
          if (pl.end! > pl.start!) pl.text!.delete(pl.start!, pl.end! - pl.start!)
          if (p.after) pl.text!.insert(pl.start!, p.after)
        })
        await room.flush()
      } finally {
        await revoke(room, [sess.id])
      }
      await store.saveReceipt({ op_id: opId, doc_id: p.doc_id, task_id: t.id, status: 'applied', file_id: p.file_id, path: p.path, before: p.before, after: p.after, start: at, revision: room.seq, session_id: sess.id, at: new Date().toISOString() })
      await store.touchProject((await docOr404(p.doc_id)).project_id)
      return (await store.decideProposal(p.id, { status: 'accepted', decided_by: uid, op_id: opId }))!
    })
  }

  /** Reject; with a comment, the agent proposes this piece again. */
  async function rejectProposal(u: UserCtx, id: string, comment: string | null, lang: string, pick: { choice: string; effort: string | null } | null = null) {
    const first = await store.getProposal(id)
    if (!first) throw new HttpError(404, L('没有找到这处提议'))
    return onTask('review:' + first.doc_id, async () => {
      const p = (await store.getProposal(id))!
      if (p.status !== 'pending') throw new HttpError(409, L('这一处已经处理过了'))
      const proposal = (await store.decideProposal(id, { status: 'rejected', decided_by: u.uid, comment }))!
      if (!comment) return { proposal, task: null }
      const doc = await docOr404(p.doc_id)
      const say = (m: LocalMsg, task_id: string | null) => store.addChat({ id: rid('m'), doc_id: doc.id, role: 'agent', user_id: null, text: String(m), i18n: m.toJSON(), task_id })
      await store.addChat({ id: rid('m'), doc_id: doc.id, role: 'user', user_id: u.uid, text: comment, task_id: null })
      const ex = excerpt(comment, 40)
      const orig = await store.getTask(p.task_id)
      const same = orig?.params.source ? { choice: `${orig.params.source}${orig.params.model ? ':' + orig.params.model : ''}`, effort: (orig.params.effort as string) || null } : null
      const task = await createModelTask(doc, u, 'revise', { proposal_id: p.id, comment, excerpt: ex, lang, mode: 'review' }, String(L('按意见重改：{0}', ex)), pick ?? same)
      if (task) await say(L('收到你对“{0}”的意见，我按意见重新提议这一处。', excerpt(p.before || p.after, 30)), task.id)
      else await say(L('已记下你的意见。服务器上现在没有可用的模型，agent 不能按意见重写；你可以直接改这一处。'), null)
      return { proposal, task }
    })
  }

  /** The model a person picked for their request (`source` or `source:model`, and an effort); refused when it is not available. */
  async function pickOf(body: any): Promise<{ choice: string; effort: string | null } | null> {
    const choice = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : null
    if (!choice || !models) return null
    const i = choice.indexOf(':')
    const [src, model] = i < 0 ? [choice, ''] : [choice.slice(0, i), choice.slice(i + 1)]
    const s = (await models.list()).find((x) => x.id === src)
    if (!s?.available) throw new HttpError(400, L('这个模型来源现在不可用'))
    const m = s.models.find((x) => x.id === model)
    if (m?.available === false) throw new HttpError(400, m.needs ? L('需要更新 Claude Code 到 {0} 或更新的版本', m.needs) : L('这个账户用不了这个模型：{0}', m.detail ?? m.name))
    const effort = typeof body.effort === 'string' && body.effort ? body.effort : null
    if (effort && !effortsOf(s, model).includes(effort)) throw new HttpError(400, L('这个模型没有这个思考强度'))
    return { choice, effort }
  }

  /** A task for the model: the one the person picked, else the document's default, else the server's. Null when there is none. */
  async function createModelTask(doc: DocumentRow, u: UserCtx, kind: 'edit' | 'revise', params: Record<string, unknown>, title: string, pick: { choice: string; effort: string | null } | null = null) {
    const m = models ? await models.resolve(pick?.choice ?? doc.agent_model ?? null).catch(() => null) : null
    if (!m) return null
    const effort = pick ? pick.effort ?? '' : doc.agent_effort ?? ''
    const title_ = m.source.models.find((x) => x.id === m.model)?.name || m.model
    return store.createTask({
      id: rid('t'),
      doc_id: doc.id,
      kind,
      title: excerpt(title, 80),
      params: { ...params, user_name: u.name, source: m.source.id, model: m.model, model_title: title_, effort: effortsOf(m.source, m.model).includes(effort) ? effort : '', model_name: m.source.name, vendor: m.source.vendor },
      status: 'queued',
      epoch: 1,
      created_by: u.uid,
    })
  }
  const modelLabel = (t: Task) => `${String(t.params.model_name ?? '')}${t.params.model ? ' · ' + String(t.params.model_title || t.params.model) : ''}`

  const compileView = (docId: string, r: CompileResult | null, lang: string) =>
    r && {
      ok: r.ok,
      hash: r.hash,
      at: r.at,
      ms: r.ms,
      engine: r.engine ?? null,
      cached: !!r.cached,
      pdf_url: r.pdf ? `/v1/docs/${docId}/pdf/${encodeURIComponent(r.hash)}` : null,
      pdf_bytes: r.pdfBytes,
      issues: r.issues.map((i) => (i.i18n ? { ...i, message: render(i.i18n, lang) } : i)),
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

  const registration = cfg.registration ?? 'open'
  on('GET', '/v1/auth/config', async () => ({ dev_login: !!cfg.devLogin, registration, first: registration !== 'open' && (await store.countAccounts()) === 0 }))

  on('POST', '/v1/auth/register', async (ctx) => {
    const body = (await ctx.body()) ?? {}
    const login = String(body.login ?? '').trim().toLowerCase()
    const name = String(body.name ?? '').trim()
    const email = String(body.email ?? '').trim().toLowerCase() || null
    const password = String(body.password ?? '')
    if (!LOGIN_RE.test(login)) throw new HttpError(400, L('用户名需要 3 到 32 位，以字母或数字开头，只能包含小写字母、数字和 _ . -'))
    if (!name || name.length > 40) throw new HttpError(400, L('请填写真实姓名（1 到 40 个字），签字和盖章记录会用到它'))
    if (email && !EMAIL_RE.test(email)) throw new HttpError(400, L('邮箱格式不对'))
    if (password.length < 8 || password.length > 200 || !/[a-zA-Z]/.test(password) || !/\d/.test(password)) throw new HttpError(400, L('密码至少 8 位，需要同时包含字母和数字'))
    if (password.toLowerCase().includes(login)) throw new HttpError(400, L('密码不能包含用户名'))
    // on a public server: the first account (the person setting it up), then only people someone invited
    if (registration !== 'open' && (await store.countAccounts()) > 0) {
      if (registration === 'closed') throw new HttpError(403, L('这台服务器不开放注册，请联系管理员。'))
      if (!body.invite) throw new HttpError(403, L('这台服务器只接受受邀注册：请打开项目所有者发给你的邀请链接再注册。'))
      await liveInvite(String(body.invite))
    }
    const acct = await store.createAccount({ id: rid('u'), login, name, email, password_hash: await hashPassword(password) })
    if (!acct) throw new HttpError(409, L('这个用户名或邮箱已经注册过了'))
    log('account created', { uid: acct.id })
    return { token: await startSession(acct.id, acct.name), user: { id: acct.id, name: acct.name, login } }
  })

  on('POST', '/v1/auth/login', async (ctx) => {
    const body = (await ctx.body()) ?? {}
    const login = String(body.login ?? '').trim().toLowerCase()
    const password = String(body.password ?? '')
    const keys = ['l:' + login, 'ip:' + clientIp(ctx.req)]
    if (throttled(keys)) throw new HttpError(429, L('尝试次数太多，请 15 分钟后再试'))
    const acct = login ? await store.getAccountByLogin(login) : null
    if (!acct || !(await checkPassword(password, acct.password_hash))) {
      noteFailure(keys)
      throw new HttpError(401, L('用户名或密码不对'))
    }
    failures.delete('l:' + login)
    return { token: await startSession(acct.id, acct.name), user: { id: acct.id, name: acct.name, login: acct.login } }
  })

  on('POST', '/v1/auth/logout', async (ctx) => {
    const u = await user(ctx)
    if (u.sid) {
      await store.revokeAuthSession(u.sid)
      authCache.set(u.sid, { ok: false, until: Date.now() + 3600_000 })
    }
    return { ok: true }
  })

  on('POST', '/v1/me/password', async (ctx) => {
    const u = await user(ctx)
    const body = (await ctx.body()) ?? {}
    const acct = await store.getAccount(u.uid)
    if (!acct?.password_hash || !(await checkPassword(String(body.old ?? ''), acct.password_hash))) throw new HttpError(403, L('原密码不对'))
    const pw = String(body.password ?? '')
    if (pw.length < 8 || !/[a-zA-Z]/.test(pw) || !/\d/.test(pw)) throw new HttpError(400, L('新密码至少 8 位，需要同时包含字母和数字'))
    await store.setPassword(u.uid, await hashPassword(pw))
    return { ok: true }
  })

  on('POST', '/v1/dev/login', async (ctx) => {
    if (!cfg.devLogin) throw new HttpError(404, 'not found')
    const name = String((await ctx.body())?.name ?? '').trim()
    if (!name || name.length > 40) throw new HttpError(400, L('名字需要 1 到 40 个字符'))
    const u = await store.upsertUser(name)
    return { token: sign({ typ: 'user', uid: u.id, name: u.name, exp: Date.now() + 30 * 86400_000 }), user: u }
  })

  on('GET', '/v1/me', async (ctx) => {
    const u = await user(ctx)
    const a = await store.getAccount(u.uid)
    return { id: u.uid, name: a?.name ?? u.name, login: a?.login ?? null, email: a?.email ?? null, face_enrolled: !!a?.face_embedding, face_enrolled_at: a?.face_enrolled_at ?? null }
  })

  // ---- projects
  on('GET', '/v1/projects', async (ctx) => {
    const u = await user(ctx)
    if (ctx.query.get('deleted') === '1') return { projects: (await store.listProjects(u.uid, { deleted: true })).filter((p) => p.role === 'owner') }
    return { projects: await store.listProjects(u.uid) }
  })

  /** Close every open editing session of a project (deleted, or someone lost access). */
  async function closeProjectSessions(projectId: string, uid?: string) {
    for (const d of await store.listDocuments(projectId)) {
      const ids = (await store.listSessions(d.id)).filter((x) => x.kind === 'human' && !x.revoked_at && (!uid || x.user_id === uid)).map((x) => x.id)
      if (ids.length) await revoke(await rooms.get(d.id), ids)
    }
  }

  // ---- trash: deleting hides the project and closes it for everyone; signatures and evidence stay
  on('POST', '/v1/projects/:projectId/delete', async (ctx) => {
    const u = await user(ctx)
    await projectAccess(u, ctx.params.projectId, 'own')
    await store.setProjectDeleted(ctx.params.projectId, u.uid)
    await closeProjectSessions(ctx.params.projectId)
    log('project deleted', { projectId: ctx.params.projectId, by: u.uid })
    return { ok: true }
  })
  on('POST', '/v1/projects/:projectId/restore', async (ctx) => {
    const u = await user(ctx)
    const p = await projectOr404(ctx.params.projectId)
    if ((await store.getRole(p.id, u.uid)) !== 'owner') throw new HttpError(403, DENY.own)
    await store.setProjectDeleted(p.id, null)
    log('project restored', { projectId: p.id, by: u.uid })
    return { project: await store.getProject(p.id) }
  })
  on('POST', '/v1/projects/:projectId/leave', async (ctx) => {
    const u = await user(ctx)
    const role = await projectAccess(u, ctx.params.projectId, 'view')
    if (role === 'owner' && !(await store.listMembers(ctx.params.projectId)).some((m) => m.role === 'owner' && m.user_id !== u.uid))
      throw new HttpError(400, L('你是唯一的所有者，不能退出；可以删除项目，或先把另一位成员设为所有者'))
    await store.removeMember(ctx.params.projectId, u.uid)
    await closeProjectSessions(ctx.params.projectId, u.uid)
    return { ok: true }
  })

  // ---- share links
  const INVITE_ROLES: Role[] = ['editor', 'signer', 'viewer']
  const tokenHash = (t: string) => createHash('sha256').update('invite:' + t).digest('hex')
  on('GET', '/v1/projects/:projectId/invites', async (ctx) => {
    const u = await user(ctx)
    await projectAccess(u, ctx.params.projectId, 'own')
    return { invites: await store.listInvites(ctx.params.projectId) }
  })
  on('POST', '/v1/projects/:projectId/invites', async (ctx) => {
    const u = await user(ctx)
    await projectAccess(u, ctx.params.projectId, 'own')
    const body = (await ctx.body()) ?? {}
    const role = String(body.role ?? 'editor') as Role
    if (!INVITE_ROLES.includes(role)) throw new HttpError(400, L('角色不对'))
    const days = Math.min(90, Math.max(1, Math.round(Number(body.days) || 14)))
    const token = randomBytes(18).toString('base64url')
    const invite = await store.createInvite({ id: rid('i'), project_id: ctx.params.projectId, token_hash: tokenHash(token), role, created_by: u.uid, expires_at: new Date(Date.now() + days * 86400_000).toISOString() })
    return { invite, token, path: `/join/${token}` }
  })
  on('POST', '/v1/projects/:projectId/invites/:inviteId/revoke', async (ctx) => {
    const u = await user(ctx)
    await projectAccess(u, ctx.params.projectId, 'own')
    await store.revokeInvite(ctx.params.projectId, ctx.params.inviteId)
    return { invites: await store.listInvites(ctx.params.projectId) }
  })
  async function liveInvite(token: string) {
    const inv = /^[\w-]{16,64}$/.test(token) ? await store.findInvite(tokenHash(token)) : null
    if (!inv || inv.revoked_at) throw new HttpError(404, L('这个邀请链接无效或已被撤销'))
    if (inv.expires_at < new Date().toISOString()) throw new HttpError(410, L('这个邀请链接已过期，请向项目所有者要一个新的'))
    const project = await store.getProject(inv.project_id)
    if (!project || project.deleted_at) throw new HttpError(410, L('这个项目已被所有者删除'))
    return { inv, project }
  }
  // what a link leads to; readable before logging in, so the login page can say what you are joining
  on('GET', '/v1/invites/:token', async (ctx) => {
    const { inv, project } = await liveInvite(ctx.params.token)
    return { project: { id: project.id, title: project.title }, role: inv.role, invited_by: inv.created_by_name ?? null, expires_at: inv.expires_at }
  })
  const RANK: Record<Role, number> = { viewer: 0, signer: 1, editor: 2, owner: 3 }
  on('POST', '/v1/invites/:token/accept', async (ctx) => {
    const u = await user(ctx)
    const { inv, project } = await liveInvite(ctx.params.token)
    const before = await store.getRole(project.id, u.uid)
    // a link never lowers what you already have
    if (!before || RANK[inv.role] > RANK[before]) {
      await store.addMember({ project_id: project.id, user_id: u.uid, role: inv.role, added_by: inv.created_by })
      await store.countInviteUse(inv.id)
      if (before) await closeProjectSessions(project.id, u.uid)
    }
    return { project_id: project.id, role: (await store.getRole(project.id, u.uid))! }
  })

  on('POST', '/v1/projects', async (ctx) => {
    const u = await user(ctx)
    const body = (await ctx.body()) ?? {}
    const template: Template = TEMPLATES[body.template as Template] ? (body.template as Template) : 'sample'
    const t = TEMPLATES[template]
    const title = cleanName(String(body.title ?? '')) || render(t.project, ctx.lang)
    const project = await store.createProject({ id: rid('p'), title, owner_id: u.uid })
    await store.addMember({ project_id: project.id, user_id: u.uid, role: 'owner', added_by: u.uid })
    const document = await createWorkspace(project, await readTemplate(template, t.doc ? render(t.doc, ctx.lang) : title, ctx.lang), u.uid, null, title)
    return { project: await store.getProject(project.id), document }
  })

  on('POST', '/v1/projects/import', async (ctx) => {
    const u = await user(ctx)
    const filename = cleanName(ctx.query.get('filename') ?? '') || 'upload'
    const bytes = await ctx.raw(MAX_UPLOAD)
    const files = await filesFromUpload(filename, bytes)
    const title = cleanName(ctx.query.get('title') ?? '') || titleFrom(filename, ctx.lang)
    const project = await store.createProject({ id: rid('p'), title, owner_id: u.uid })
    await store.addMember({ project_id: project.id, user_id: u.uid, role: 'owner', added_by: u.uid })
    const document = await createWorkspace(project, files, u.uid, { name: filename, bytes }, title)
    return { project: await store.getProject(project.id), document, warnings: files.warnings.map((w) => render(w instanceof LocalMsg ? w : String(w), ctx.lang)) }
  })

  on('GET', '/v1/projects/:projectId', async (ctx) => {
    const u = await user(ctx)
    const project = await projectOr404(ctx.params.projectId)
    const role = await projectAccess(u, project.id, 'view')
    return { project, role, documents: await store.listDocuments(project.id) }
  })

  on('GET', '/v1/projects/:projectId/members', async (ctx) => {
    const u = await user(ctx)
    await projectAccess(u, ctx.params.projectId, 'view')
    return { members: await store.listMembers(ctx.params.projectId) }
  })

  on('POST', '/v1/projects/:projectId/members', async (ctx) => {
    const u = await user(ctx)
    await projectAccess(u, ctx.params.projectId, 'own')
    const body = (await ctx.body()) ?? {}
    const role = String(body.role ?? 'editor') as Role
    if (!ROLES.includes(role)) throw new HttpError(400, L('角色不对'))
    const who = await store.getAccountByLogin(String(body.login ?? '').trim().toLowerCase())
    if (!who) throw new HttpError(404, L('没有这个用户：请对方先注册，再用用户名或邮箱添加'))
    if (who.id === u.uid && role !== 'owner') throw new HttpError(400, L('不能降低自己的权限'))
    const before = await store.getRole(ctx.params.projectId, who.id)
    await store.addMember({ project_id: ctx.params.projectId, user_id: who.id, role, added_by: u.uid })
    if (before && before !== role) await closeSessionsOf(ctx.params.projectId, who.id)
    return { members: await store.listMembers(ctx.params.projectId) }
  })

  /** Close a member's open editing sessions, so a removed or downgraded member reconnects with the new rights. */
  const closeSessionsOf = (projectId: string, uid: string) => closeProjectSessions(projectId, uid)

  on('POST', '/v1/projects/:projectId/members/remove', async (ctx) => {
    const u = await user(ctx)
    await projectAccess(u, ctx.params.projectId, 'own')
    const uid = String((await ctx.body())?.user_id ?? '')
    if (uid === u.uid) throw new HttpError(400, L('不能把自己移出项目'))
    await store.removeMember(ctx.params.projectId, uid)
    await closeSessionsOf(ctx.params.projectId, uid)
    return { members: await store.listMembers(ctx.params.projectId) }
  })

  // ---- documents (LaTeX workspaces)
  on('GET', '/v1/docs/:docId', async (ctx) => {
    const { doc: document, role } = await onDoc(ctx, ctx.params.docId, 'view', { worker: true })
    const room = await rooms.get(document.id)
    const main = document.state === 'ready' ? mainFile(room.doc) : null
    return { document, role, project: await store.getProject(document.project_id), status: room.status(), main: main && { id: main.id, path: main.path } }
  })

  on('POST', '/v1/docs/:docId/sessions', async (ctx) => {
    const { u, role } = await onDoc(ctx, ctx.params.docId, 'view')
    const { doc } = await readyRoom(ctx.params.docId)
    const readonly = !NEED.edit.includes(role)
    const s = await store.createSession({ id: rid('s'), doc_id: doc.id, kind: 'human', user_id: u!.uid, task_id: null, op_id: null, readonly })
    return { session_id: s.id, auth: roomAuth(s.id), document_id: doc.id, room_path: '/v1/rooms', readonly, role }
  })

  on('GET', '/v1/docs/:docId/files', async (ctx) => {
    await onDoc(ctx, ctx.params.docId, 'view', { worker: true })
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
    await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const { room } = await readyRoom(ctx.params.docId)
    const e = fileById(room.doc, ctx.params.fileId)
    if (!e) throw new HttpError(404, L('文件不存在'))
    const name = e.path.split('/').pop()!
    if (e.text) return { __bytes: { data: Buffer.from(e.text.toString()), name, type: 'text/plain; charset=utf-8', inline: true } }
    if (!e.blob || !blobs.has(e.blob.sha256)) throw new HttpError(404, L('文件内容不存在'))
    return { __file: { path: blobs.file(e.blob.sha256), name, type: e.blob.mime, inline: ctx.query.get('download') !== '1' } }
  })

  /** Upload a file into the workspace (images, .bib, ...). Text files become editable text. */
  on('POST', '/v1/docs/:docId/files', async (ctx) => {
    const u = (await onDoc(ctx, ctx.params.docId, 'edit')).u!
    const { room } = await readyRoom(ctx.params.docId)
    const p = normalizePath(ctx.query.get('path') ?? '')
    if (!p) throw new HttpError(400, L('文件路径不合法'))
    const bytes = await ctx.raw(MAX_UPLOAD)
    const text = isTextPath(p) ? asText(bytes) : null
    const existing = fileByPath(room.doc, p)
    if (existing && ctx.query.get('overwrite') !== '1') throw new HttpError(409, L('已经有 {0}', p))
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
    const { u: who, role, doc: docRow } = await onDoc(ctx, ctx.params.docId, 'edit')
    const u = who!
    const { room } = await readyRoom(ctx.params.docId)
    const body = (await ctx.body()) ?? {}
    if (body.agent_model !== undefined || body.agent_effort !== undefined) {
      if (role !== 'owner') throw new HttpError(403, L('只有项目所有者可以选择 agent 用的模型：它决定文字发到哪里'))
      const choice = body.agent_model === undefined ? docRow.agent_model ?? null : body.agent_model ? String(body.agent_model) : null
      const effort = body.agent_effort === undefined ? docRow.agent_effort ?? null : body.agent_effort ? String(body.agent_effort) : null
      if (choice) await pickOf({ model: choice, effort })
      await store.setDocumentAgent(docRow.id, choice, effort)
      if (body.compiler === undefined && body.main === undefined) return { agent_model: choice, agent_effort: effort }
    }
    const compiler = body.compiler as Compiler | undefined
    if (compiler !== undefined && !COMPILERS.includes(compiler)) throw new HttpError(400, L('不支持的编译器'))
    const main = body.main as string | undefined
    if (main !== undefined && !fileById(room.doc, main)?.text) throw new HttpError(400, L('主文件需要是文本文件'))
    await writeOnce(room, 'human', u.uid, null, (doc) => {
      if (compiler) setCompiler(doc, compiler)
      if (main) {
        setMain(doc, main)
        // a new root file brings its own engine needs, unless the engine was chosen in the same request
        if (!compiler) setCompiler(doc, guessCompiler(fileById(doc, main)!.text!.toString()))
      }
    })
    return { main: mainFile(room.doc)?.id ?? null, compiler: snapshot(room.doc).compiler }
  })

  on('GET', '/v1/docs/:docId/outline', async (ctx) => {
    await onDoc(ctx, ctx.params.docId, 'view', { worker: true })
    const { room } = await readyRoom(ctx.params.docId)
    return { revision: room.seq, outline: outline(room.doc) }
  })

  on('GET', '/v1/docs/:docId/actors', async (ctx) => {
    await onDoc(ctx, ctx.params.docId, 'view', { worker: true })
    const { room, doc } = await readyRoom(ctx.params.docId)
    const chars = charsByClient(room.doc)
    const title = await taskTitles(doc.id, ctx.lang)
    const accepted = await acceptedBy(doc.id)
    const opOf = new Map((await store.listSessions(doc.id)).map((s) => [s.id, s.op_id]))
    const actors = (await store.listActors(doc.id)).map((a) => ({ ...a, task_title: title(a.task_id, a.task_title), chars: chars.get(a.client_id) ?? 0, accepted_by: accepted.get(opOf.get(a.session_id) ?? '') ?? null }))
    return { actors }
  })

  /** Task titles are stored in the source language; render them for the reader from the task's parameters. */
  async function taskTitles(docId: string, lang: string) {
    const tasks = new Map((await store.listTasks(docId)).map((t) => [t.id, t]))
    return (taskId: string | null, stored: string | null) => {
      const t = taskId ? tasks.get(taskId) : undefined
      if (t?.kind === 'replace_term') return render(L('把“{0}”替换为“{1}”', String(t.params.find ?? ''), String(t.params.replace ?? '')), lang)
      if (t?.kind === 'revise') return render(L('按意见重改：{0}', String(t.params.excerpt ?? '')), lang)
      return t?.title ?? stored
    }
  }
  /** accepted proposals: operation id → who accepted */
  async function acceptedBy(docId: string) {
    return new Map((await store.listProposals(docId, { status: ['accepted'] })).map((p) => [p.op_id ?? '', p.decided_by_name ?? '']))
  }

  on('GET', '/v1/docs/:docId/history', async (ctx) => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view')
    const title = await taskTitles(doc.id, ctx.lang)
    const accepted = await acceptedBy(doc.id)
    const rejected = (await store.listProposals(doc.id, { status: ['rejected'] })).map((p) => ({
      id: p.id, by: p.decided_by_name, at: p.decided_at, comment: p.comment, before: p.before, after: p.after, path: p.path, task_id: p.task_id, task_title: title(p.task_id, null),
    }))
    return { history: (await store.history(doc.id)).map((h) => ({ ...h, task_title: title(h.task_id, h.task_title), accepted_by: h.op_id ? accepted.get(h.op_id) ?? null : null })), rejected }
  })

  on('GET', '/v1/docs/:docId/activity', async (ctx) => {
    await onDoc(ctx, ctx.params.docId, 'view', { worker: true })
    const { room } = await readyRoom(ctx.params.docId)
    return { files: room.activity() }
  })

  // ---- compile and exports
  on('POST', '/v1/docs/:docId/compile', async (ctx) => {
    await onDoc(ctx, ctx.params.docId, 'view')
    const { doc, room } = await readyRoom(ctx.params.docId)
    const res = await tex.compile(doc.id, snapshot(room.doc), blobs)
    return { compile: compileView(doc.id, res, ctx.lang), revision: room.seq }
  })

  on('GET', '/v1/docs/:docId/compile', async (ctx) => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view')
    return { compile: compileView(doc.id, tex.lastResult(doc.id), ctx.lang) }
  })

  /** SyncTeX: a point on the PDF → the file and line it came from */
  on('GET', '/v1/docs/:docId/synctex', async (ctx) => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view')
    const num = (k: string) => Number(ctx.query.get(k))
    const page = Math.floor(num('page'))
    const x = num('x')
    const y = num('y')
    const hash = ctx.query.get('hash') || tex.lastResult(doc.id)?.hash || ''
    if (!(page >= 1) || !Number.isFinite(x) || !Number.isFinite(y) || !hash) throw new HttpError(400, L('需要页码和位置'))
    const hit = await tex.sourceAt(doc.id, hash, page, x, y)
    return hit ? { found: true, ...hit } : { found: false }
  })

  on('GET', '/v1/docs/:docId/compile/log', async (ctx): Promise<BytesReply> => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const r = tex.lastResult(doc.id)
    return { __bytes: { data: Buffer.from(r?.log ?? ''), name: 'output.log', type: 'text/plain; charset=utf-8', inline: true } }
  })

  on('GET', '/v1/docs/:docId/pdf/:hash', async (ctx): Promise<FileReply> => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const r = tex.lastResult(doc.id)
    const want = path.join(cfg.dataDir, 'pdf', doc.id, ctx.params.hash.replace(/[^0-9a-z]/gi, '') + '.pdf')
    const file = r?.pdf === want || existsSync(want) ? want : null
    if (!file) throw new HttpError(404, L('这个版本的 PDF 已经不在了，请重新编译'))
    return { __file: { path: file, name: `${doc.title}.pdf`, type: 'application/pdf', inline: ctx.query.get('download') !== '1' } }
  })

  on('GET', '/v1/docs/:docId/export/pdf', async (ctx): Promise<FileReply> => {
    await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const { doc, room } = await readyRoom(ctx.params.docId)
    const r = await tex.compile(doc.id, snapshot(room.doc), blobs)
    if (!r.pdf) throw new HttpError(422, L('编译没有生成 PDF：') + (r.issues.find((i) => i.level === 'error')?.message ?? ''))
    return { __file: { path: r.pdf, name: `${doc.title}.pdf`, type: 'application/pdf' } }
  })

  on('GET', '/v1/docs/:docId/export/docx', async (ctx): Promise<FileReply> => {
    await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const { doc, room } = await readyRoom(ctx.params.docId)
    return withLock('docx:' + doc.id, async () => {
      const ref = await sourceFile(doc)
      try {
        const out = await tex.latexToDocx(doc.id, snapshot(room.doc), blobs, ref && ref.endsWith('.docx') ? ref : null)
        return { __file: { path: out, name: `${doc.title}.docx`, type: DOCX, cleanup: true } }
      } catch (err: any) {
        throw new HttpError(422, err instanceof MsgError ? err.msg : String(err?.message ?? err).slice(0, 400))
      }
    })
  })

  on('GET', '/v1/docs/:docId/export/zip', async (ctx): Promise<BytesReply> => {
    await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const { doc, room } = await readyRoom(ctx.params.docId)
    const snap = snapshot(room.doc)
    const files: Record<string, Uint8Array> = {}
    for (const t of snap.texts) if (normalizePath(t.path) === t.path) files[t.path] = strToU8(t.text)
    for (const b of snap.blobs) if (normalizePath(b.path) === b.path && blobs.has(b.sha256)) files[b.path] = new Uint8Array(await blobs.get(b.sha256))
    return { __bytes: { data: Buffer.from(zipSync(files, { level: 6 })), name: `${doc.title}.zip`, type: 'application/zip' } }
  })

  on('GET', '/v1/docs/:docId/source', async (ctx): Promise<FileReply> => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const f = await sourceFile(doc)
    if (!f || !doc.source_name) throw new HttpError(404, L('这个项目没有导入原件'))
    const ext = path.extname(doc.source_name)
    return { __file: { path: f, name: render(L('{0}（原件）{1}', doc.title, ext), ctx.lang), type: mimeOf(doc.source_name) } }
  })

  // ---- tasks
  on('GET', '/v1/docs/:docId/tasks', async (ctx) => {
    await onDoc(ctx, ctx.params.docId, 'view')
    const counts = new Map<string, Record<string, number>>()
    for (const p of await store.listProposals(ctx.params.docId)) {
      const c = counts.get(p.task_id) ?? { pending: 0, accepted: 0, rejected: 0, superseded: 0, discarded: 0 }
      c[p.status]++
      counts.set(p.task_id, c)
    }
    return { tasks: (await store.listTasks(ctx.params.docId)).map((t) => ({ ...t, review: counts.get(t.id) ?? null })) }
  })

  async function createReplaceTask(docId: string, uid: string, find: string, replace: string, mode: 'review' | 'direct' = 'direct') {
    if (!find || find.length > 200 || replace.length > 200) throw new HttpError(400, L('查找内容需要 1 到 200 个字符'))
    if (find === replace) throw new HttpError(400, L('查找和替换的内容相同'))
    return store.createTask({
      id: rid('t'),
      doc_id: docId,
      kind: 'replace_term',
      title: String(L('把“{0}”替换为“{1}”', find, replace)),
      params: { find, replace, mode },
      status: 'queued',
      epoch: 1,
      created_by: uid,
    })
  }

  on('POST', '/v1/docs/:docId/tasks', async (ctx) => {
    const u = (await onDoc(ctx, ctx.params.docId, 'edit')).u!
    const { doc } = await readyRoom(ctx.params.docId)
    const body = (await ctx.body()) ?? {}
    const kind = String(body.kind ?? 'replace_term')
    if (kind !== 'replace_term') throw new HttpError(400, L('暂不支持这种任务'))
    return { task: await createReplaceTask(doc.id, u.uid, String(body.find ?? ''), String(body.replace ?? ''), body.mode === 'review' ? 'review' : 'direct') }
  })

  // ---- faces: enrol once, then every signature, seal and withdrawal needs a fresh match
  const evidenceDir = path.join(cfg.dataDir, 'evidence')
  const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
  function photoBytes(dataUrl: unknown): { img: Buffer; ext: string } {
    const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ''))
    if (!m) throw new HttpError(400, L('需要一张摄像头拍的照片（JPEG 或 PNG）'))
    const img = Buffer.from(m[2], 'base64')
    const jpeg = img[0] === 0xff && img[1] === 0xd8
    const png = img.length > 8 && img.readUInt32BE(0) === 0x89504e47
    if (img.length < 1000 || img.length > 6 * 1024 * 1024 || !(jpeg || png)) throw new HttpError(400, L('照片无效或太大（最大 6 MB）'))
    return { img, ext: jpeg ? '.jpg' : '.png' }
  }
  async function verifyFace(uid: string, photo: unknown) {
    if (!cfg.face) throw new HttpError(503, L('人脸核验服务没有配置，暂时不能签字盖章'))
    const acct = await store.getAccount(uid)
    if (!acct?.face_embedding?.length) throw new HttpError(412, L('请先登记本人人脸（右上角头像 → 人脸登记）：签字、盖章都需要刷脸确认本人'))
    const { img, ext } = photoBytes(photo)
    const c = checkPhoto(await cfg.face.analyze(img))
    if (!c.ok) throw new HttpError(422, c.reason!)
    const score = Math.round(cosine(c.analysis.embedding!, acct.face_embedding) * 1000) / 1000
    if (score < MATCH_THRESHOLD) {
      log('face mismatch', { uid, score })
      throw new HttpError(403, L('人脸与登记的本人不一致（相似度 {0}，需要 {1} 以上），不能签署', score.toFixed(2), MATCH_THRESHOLD))
    }
    return { acct, score, img, ext, sha: sha256(img) }
  }

  on('POST', '/v1/me/face', async (ctx) => {
    const u = await user(ctx)
    const body = (await ctx.body()) ?? {}
    if (body.consent !== true) throw new HttpError(400, L('登记人脸需要你明确同意'))
    if (!cfg.face) throw new HttpError(503, L('人脸核验服务没有配置'))
    const { img, ext } = photoBytes(body.photo)
    const c = checkPhoto(await cfg.face.analyze(img))
    if (!c.ok) throw new HttpError(422, c.reason!)
    const dir = path.join(evidenceDir, 'faces', u.uid)
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, rid('f') + ext)
    await writeFile(file, img)
    await store.setFace(u.uid, { embedding: c.analysis.embedding!, photo: file })
    log('face enrolled', { uid: u.uid })
    const a = await store.getAccount(u.uid)
    return { face_enrolled: true, face_enrolled_at: a?.face_enrolled_at ?? new Date().toISOString() }
  })

  on('GET', '/v1/me/face/photo', async (ctx): Promise<FileReply> => {
    const u = await user(ctx, true)
    const a = await store.getAccount(u.uid)
    if (!a?.face_photo) throw new HttpError(404, L('还没有登记人脸'))
    return { __file: { path: a.face_photo, name: 'face' + path.extname(a.face_photo), type: a.face_photo.endsWith('.png') ? 'image/png' : 'image/jpeg', inline: true } }
  })

  // ---- signing evidence: an append-only, hash-chained log per document
  const EVIDENCE_FIELDS = ['id', 'doc_id', 'event', 'ref_id', 'user_id', 'user_name', 'user_login', 'spot_id', 'label', 'kind', 'path', 'sha256', 'photo_sha256', 'face_score', 'doc_sha256', 'revision', 'signed_at', 'ip', 'user_agent', 'prev_hash'] as const
  const recordHash = (r: Record<string, unknown>) => sha256(JSON.stringify(EVIDENCE_FIELDS.map((k) => r[k] ?? null)))
  const genesis = (docId: string) => 'genesis:' + docId
  function verifyChain(docId: string, rows: SignatureRow[]) {
    let prev = genesis(docId)
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].prev_hash !== prev || recordHash(rows[i] as any) !== rows[i].record_hash) return { ok: false, length: rows.length, broken_at: i, broken_id: rows[i].id }
      prev = rows[i].record_hash
    }
    return { ok: true, length: rows.length, head: prev }
  }
  const chainLocks = new Map<string, Promise<unknown>>()
  function appendEvidence(docId: string, ev: Omit<SignatureRow, 'prev_hash' | 'record_hash' | 'created_at' | 'removed_at'>) {
    const run = async () => {
      const rows = await store.listSignatures(docId)
      const prev_hash = rows.length ? rows[rows.length - 1].record_hash : genesis(docId)
      const full = { ...ev, prev_hash }
      return store.addSignature({ ...full, record_hash: recordHash(full as any) })
    }
    const next = (chainLocks.get(docId) ?? Promise.resolve()).then(run, run)
    chainLocks.set(docId, next.catch(() => {}))
    return next
  }
  const docSha = (room: Room) => sha256(JSON.stringify(snapshot(room.doc)))
  const TZ = process.env.INKTRACE_TZ || 'Asia/Shanghai'
  function stamp(d: Date) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'shortOffset' })
        .formatToParts(d)
        .map((p) => [p.type, p.value]),
    )
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}:${parts.second} ${parts.timeZoneName.replace('GMT', 'UTC')}`
  }
  const publicRecord = ({ photo_path: _p, ...r }: SignatureRow) => ({ ...r, has_photo: !!_p, signed_at_local: stamp(new Date(r.signed_at || r.created_at)) })

  async function signatureView(docId: string, room: Room) {
    const records = await store.listSignatures(docId)
    const active = records.filter((r) => r.event === 'sign' && !r.removed_at)
    const spots = findSignSpots(room.doc).map((s) => {
      const rec = s.image ? [...active].reverse().find((r) => r.path === s.image) : null
      return {
        ...s,
        signer: rec ? { name: rec.user_name, login: rec.user_login, user_id: rec.user_id, at: rec.signed_at, at_local: stamp(new Date(rec.signed_at)), id: rec.id, face_score: rec.face_score } : null,
      }
    })
    return { spots, records: records.map(publicRecord), chain: verifyChain(docId, records), tz: TZ }
  }

  on('GET', '/v1/docs/:docId/signatures', async (ctx) => {
    await onDoc(ctx, ctx.params.docId, 'view')
    const { doc, room } = await readyRoom(ctx.params.docId)
    return await signatureView(doc.id, room)
  })

  on('POST', '/v1/docs/:docId/sign', async (ctx) => {
    const u = (await onDoc(ctx, ctx.params.docId, 'sign')).u!
    const { doc, room } = await readyRoom(ctx.params.docId)
    const body = (await ctx.body()) ?? {}
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image ?? ''))
    if (!m) throw new HttpError(400, L('签名需要是 PNG 图片'))
    const png = Buffer.from(m[1], 'base64')
    if (png.length < 40 || png.length > 3 * 1024 * 1024 || png.readUInt32BE(0) !== 0x89504e47) throw new HttpError(400, L('签名图片无效或太大（最大 3 MB）'))
    const spotId = String(body.spot_id ?? '')
    const spot = findSignSpots(room.doc).find((s) => s.id === spotId)
    if (!spot) throw new HttpError(404, L('没有找到这个签字位置，文档可能刚被修改，请刷新后再试'))
    if (spot.signed) throw new HttpError(409, L('这里已经签过了'))
    if (spot.kind === 'date') throw new HttpError(400, L('日期会在签字时自动填写'))
    // the person, not the session, signs: a fresh face match against the enrolled face
    const face = await verifyFace(u.uid, body.photo)
    const blob = await blobs.put(png)
    const sigId = rid('g')
    const path_ = `signatures/${sigId}.png`
    const signedAt = new Date()
    const caption = latexEscape(`${face.acct.name} ${stamp(signedAt)} #${sigId.slice(1, 9)}`)
    let dated = false
    await writeOnce(room, 'human', u.uid, null, (d) => {
      const spots = findSignSpots(d)
      const cur = spots.find((s) => s.id === spotId)
      if (!cur || cur.signed) throw new HttpError(409, L('这个位置刚被修改或已经签过，请刷新后再试'))
      const text = fileById(d, cur.fileId)!.text!
      // edits from the end of the file backwards keep earlier offsets valid
      const date = spots.find((s) => s.fileId === cur.fileId && s.kind === 'date' && s.labelStart > cur.labelStart && s.line - cur.line <= 3)
      if (date) {
        text.delete(date.blankStart, date.blankEnd - date.blankStart)
        text.insert(date.blankStart, `\\InkDate{${signDate(signedAt, docLocale(text.toString()), TZ)}}`)
        dated = true
      }
      text.delete(cur.blankStart, cur.blankEnd - cur.blankStart)
      text.insert(cur.blankStart, cur.kind === 'seal' ? `\\InkStamp{${path_}}{${caption}}` : `\\InkSign{${path_}}{${caption}}`)
      createBlobFile(d, path_, { sha256: blob.sha256, bytes: blob.bytes, mime: 'image/png' })
      const main = mainFile(d)?.text
      if (main) {
        const src = main.toString()
        const missing = SIGN_PREAMBLE.filter((p) => !p.test.test(src)).map((p) => p.line)
        const at = src.indexOf('\\begin{document}')
        if (missing.length && at >= 0) main.insert(at, missing.join('\n') + '\n')
      }
    })
    const dir = path.join(evidenceDir, 'signings', doc.id)
    await mkdir(dir, { recursive: true })
    const photoPath = path.join(dir, sigId + face.ext)
    await writeFile(photoPath, face.img)
    await appendEvidence(doc.id, {
      id: sigId, doc_id: doc.id, event: 'sign', ref_id: null, user_id: u.uid, user_name: face.acct.name, user_login: face.acct.login,
      spot_id: spotId, label: spot.label, kind: spot.kind, path: path_, sha256: blob.sha256, photo_sha256: face.sha, photo_path: photoPath,
      face_score: face.score, doc_sha256: docSha(room), revision: room.seq, signed_at: signedAt.toISOString(),
      ip: clientIp(ctx.req), user_agent: String(ctx.req.headers['user-agent'] ?? '').slice(0, 300),
    })
    log('signed', { docId: doc.id, sigId, uid: u.uid, kind: spot.kind, score: face.score })
    await store.touchProject(doc.project_id)
    return { ...(await signatureView(doc.id, room)), signed: spotId, dated }
  })

  on('POST', '/v1/docs/:docId/unsign', async (ctx) => {
    const { u: who, role } = await onDoc(ctx, ctx.params.docId, 'sign')
    const u = who!
    const { doc, room } = await readyRoom(ctx.params.docId)
    const body = (await ctx.body()) ?? {}
    const spotId = String(body.spot_id ?? '')
    const spot = findSignSpots(room.doc).find((s) => s.id === spotId)
    if (!spot?.signed) throw new HttpError(404, L('这个位置没有签名'))
    const rec = [...(await store.listSignatures(doc.id))].reverse().find((r) => r.event === 'sign' && !r.removed_at && r.path === spot.image)
    if (rec && rec.user_id !== u.uid && role !== 'owner') throw new HttpError(403, L('只能撤销自己的签名；这是 {0} 签的，需要本人或项目所有者撤销', rec.user_name ?? L('别人')))
    const face = await verifyFace(u.uid, body.photo)
    await writeOnce(room, 'human', u.uid, null, (d) => {
      const cur = findSignSpots(d).find((s) => s.id === spotId)
      if (!cur?.signed) throw new HttpError(409, L('这个位置刚被修改，请刷新后再试'))
      const text = fileById(d, cur.fileId)!.text!
      // the date this signature filled in goes back to a blank as well (the next date line within 3 lines)
      const src = text.toString()
      const lineEnd = (from: number, n: number) => {
        let i = from
        for (let k = 0; k < n && i >= 0; k++) i = src.indexOf('\n', i + 1)
        return i < 0 ? src.length : i
      }
      const after = src.slice(cur.blankEnd, lineEnd(cur.blankEnd, 4))
      // dates are written as \InkDate{…}; older documents have the bare date after a date label
      const dm = /()(\\InkDate\{[^{}]*\})/.exec(after) ?? /(?:日期|date)[^：:\n]{0,8}[：:][ \t]*()(\d{4}年\d{1,2}月\d{1,2}日|\d{4}-\d{2}-\d{2})/i.exec(after)
      if (dm) {
        const at = cur.blankEnd + dm.index + dm[0].length - dm[2].length
        text.delete(at, dm[2].length)
        text.insert(at, '\\underline{\\hspace{4cm}}')
      }
      text.delete(cur.blankStart, cur.blankEnd - cur.blankStart)
      text.insert(cur.blankStart, '\\underline{\\hspace{4cm}}')
    })
    const evId = rid('g')
    const dir = path.join(evidenceDir, 'signings', doc.id)
    await mkdir(dir, { recursive: true })
    const photoPath = path.join(dir, evId + face.ext)
    await writeFile(photoPath, face.img)
    await appendEvidence(doc.id, {
      id: evId, doc_id: doc.id, event: 'revoke', ref_id: rec?.id ?? null, user_id: u.uid, user_name: face.acct.name, user_login: face.acct.login,
      spot_id: spotId, label: spot.label, kind: spot.kind, path: spot.image ?? '', sha256: rec?.sha256 ?? '', photo_sha256: face.sha, photo_path: photoPath,
      face_score: face.score, doc_sha256: docSha(room), revision: room.seq, signed_at: new Date().toISOString(),
      ip: clientIp(ctx.req), user_agent: String(ctx.req.headers['user-agent'] ?? '').slice(0, 300),
    })
    if (rec) await store.markSignatureRemoved(rec.id)
    return await signatureView(doc.id, room)
  })

  on('GET', '/v1/docs/:docId/evidence', async (ctx) => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const records = await store.listSignatures(doc.id)
    const project = await store.getProject(doc.project_id)
    return { document: { id: doc.id, title: doc.title, project: project?.title ?? null }, generated_at: new Date().toISOString(), tz: TZ, chain: verifyChain(doc.id, records), records: records.map(publicRecord), hash_fields: EVIDENCE_FIELDS }
  })

  on('GET', '/v1/docs/:docId/evidence/:sigId/photo', async (ctx): Promise<FileReply> => {
    const { u, role } = await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const rec = (await store.listSignatures(ctx.params.docId)).find((r) => r.id === ctx.params.sigId)
    if (!rec?.photo_path) throw new HttpError(404, L('没有这张核验照片'))
    // biometric evidence: only the person in it and the project owner
    if (rec.user_id !== u!.uid && role !== 'owner') throw new HttpError(403, L('核验照片只有本人和项目所有者可以查看'))
    return { __file: { path: rec.photo_path, name: rec.id + path.extname(rec.photo_path), type: rec.photo_path.endsWith('.png') ? 'image/png' : 'image/jpeg', inline: true } }
  })

  // ---- agent conversation (shared by everyone in the project)
  on('GET', '/v1/docs/:docId/chat', async (ctx) => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view')
    return { messages: await store.listChat(doc.id) }
  })

  /** The text a person selected when they wrote to the agent: the agent changes only that. */
  function scopeOf(room: Room, s: any) {
    const f = s?.file_id ? fileById(room.doc, String(s.file_id)) : null
    if (!f?.text || typeof s.start !== 'number' || typeof s.end !== 'number') return null
    const text = f.text.toString()
    const start = Math.max(0, Math.min(text.length, Math.floor(s.start)))
    const end = Math.max(start, Math.min(text.length, Math.floor(s.end)))
    if (end === start || end - start > 30_000) return null
    return { file_id: f.id, path: f.path, start, end, text: text.slice(start, end) }
  }
  /** A compile error or warning someone handed to the agent. */
  const issueOf = (i: any) =>
    i && typeof i.message === 'string'
      ? { file: typeof i.file === 'string' ? i.file : null, line: Number.isFinite(i.line) ? Number(i.line) : null, level: i.level === 'error' ? 'error' : 'warning', message: i.message.slice(0, 2000), count: Number(i.count) || 1 }
      : null

  on('POST', '/v1/docs/:docId/chat', async (ctx) => {
    const u = (await onDoc(ctx, ctx.params.docId, 'edit')).u!
    const { doc, room } = await readyRoom(ctx.params.docId)
    const body = (await ctx.body()) ?? {}
    const text = String(body.text ?? '').trim()
    if (!text || text.length > 2000) throw new HttpError(400, L('消息需要 1 到 2000 个字符'))
    const mode: 'review' | 'direct' = body.mode === 'direct' ? 'direct' : 'review'
    const mine = await store.addChat({ id: rid('m'), doc_id: doc.id, role: 'user', user_id: u.uid, text, task_id: null })
    const say = (reply: LocalMsg, task_id: string | null = null) => store.addChat({ id: rid('m'), doc_id: doc.id, role: 'agent', user_id: null, text: String(reply), i18n: reply.toJSON(), task_id })
    const titleOf = (t: { params: Record<string, unknown> }) => L('把“{0}”替换为“{1}”', String(t.params.find ?? ''), String(t.params.replace ?? ''))
    // the chat buttons say what they mean; typed text is read in any interface language
    const intent: Intent = body.command === 'stop' || body.command === 'revert' ? { kind: body.command } : parseIntent(text)
    let reply
    try {
      if (intent.kind === 'replace_term') {
        const t = await createReplaceTask(doc.id, u.uid, intent.find, intent.replace, mode)
        reply = await say(
          mode === 'review'
            ? L('好的，我把源稿里每一处“{0}”标成改为“{1}”的提议，等你逐处审阅：接受、拒绝，或拒绝并写意见。命令、注释和 \\label、\\cite 这类参数不动。', intent.find, intent.replace)
            : L('好的，我把源稿里的“{0}”逐处改成“{1}”。命令、注释和 \\label、\\cite 这类参数不动；有人正在输入的段落先跳过，等他们停下再改。', intent.find, intent.replace),
          t.id,
        )
      } else if (intent.kind === 'stop') {
        const running = (await store.listTasks(doc.id)).find((t) => t.status === 'running' || t.status === 'queued')
        if (!running) reply = await say(L('现在没有正在进行的任务。'))
        else {
          const t = await stopTask(running)
          const n = Number((t.progress as any)?.applied ?? 0)
          reply = await say(L('已停止这个任务（{0}）。停止前完成的 {1} 处保留在源稿里，之后的写入都会被服务端拒绝。要连这些也撤掉，跟我说“撤回”。', titleOf(t), n), t.id)
        }
      } else if (intent.kind === 'revert') {
        const t = (await store.listTasks(doc.id)).find((x) => !x.reverted_at && (Number((x.report as any)?.applied ?? (x.progress as any)?.applied ?? 0) > 0 || x.status === 'running'))
        if (!t) reply = await say(L('没有可以撤回的任务。'))
        else {
          const r = await withLock('task:' + t.id, async () => {
            const stopped = await stopTask(t)
            const report = await revertSessions(stopped.doc_id, await agentSessions(stopped), u.uid, stopped.id)
            for (const rc of await store.listReceipts(stopped.doc_id, stopped.id)) if (rc.status === 'applied') await store.markReceiptReverted(rc.op_id)
            await discardPending(stopped)
            await store.updateTask(stopped.id, { reverted_at: new Date().toISOString(), revert_report: report })
            return report
          })
          const done = L('已撤回这个任务（{0}）：移除我写的 {1} 个字，恢复原文 {2} 个字。', titleOf(t), r.removedChars, r.restoredChars)
          reply = await say(r.interleaved.length ? L('{0}{1}', done, L('{0} 里有人在我写的文字中间补充了内容，已原样保留，请对照一下。', r.interleaved.join(', '))) : done, t.id)
        }
      } else if (intent.kind === 'sign') {
        reply = await say(L('签字和盖章不能由 agent 代办：必须由本人在“签署”里刷脸确认后亲自签。我做的每一处修改也都记在指派我的人名下。'))
      } else if (models && !asksForHelp(text)) {
        const t = await createModelTask(doc, u, 'edit', { instruction: text, mode, lang: ctx.lang, scope: scopeOf(room, body.scope), issue: issueOf(body.issue) }, text, await pickOf(body))
        if (!t) reply = await say(L('这台服务器上现在没有可用的模型（Claude Code、Codex 或 Ollama），我只能查找替换。管理员在服务器上登录其中一个之后就能用。'))
        else {
          const how = mode === 'review' ? L('改动会先作为提议标在源稿里，等你逐处审阅。') : L('改动会直接写进源稿，你可以随时停止或撤回。')
          const where = t.params.vendor ? L('相关的文字会发给 {0}。', String(t.params.vendor)) : L('模型在这台服务器上运行，文字不出服务器。')
          reply = await say(L('好的，我请 {0} 来做。{1}{2}', modelLabel(t), how, where), t.id)
        }
      } else if (models) {
        reply = await say(
          L('你可以直接用自己的话让我改，比如：\n· 把摘要压缩到 150 词\n· 修复日志里的这条警告\n· 方法 → 分析框架（查找替换）\n先选中一段文字，就只改那一段。输入框上方的开关决定改动先给你审阅，还是直接写进源稿。随时可以说“停止”或“撤回”。'),
        )
      } else {
        reply = await say(
          L('我现在还没有接入语言模型，能做的是：在整个项目里查找替换（逐处修改，可以随时停止或撤回）。可以这样说：\n· 把“方法”替换为“分析框架”\n· agent → 智能体\n· 停止\n· 撤回'),
        )
      }
    } catch (err) {
      reply = await say(L('没有执行：{0}', err instanceof HttpError && err.msg ? err.msg : String((err as Error)?.message ?? err)))
    }
    return { messages: [mine, reply] }
  })

  on('POST', '/v1/tasks/:taskId/stop', async (ctx) => {
    const t = await taskOr404(ctx.params.taskId)
    await onDoc(ctx, t.doc_id, 'edit')
    return { task: await stopTask(t) }
  })

  on('POST', '/v1/tasks/:taskId/revert', async (ctx) => {
    const id = ctx.params.taskId
    const u = (await onDoc(ctx, (await taskOr404(id)).doc_id, 'edit')).u!
    return withLock('task:' + id, async () => {
      let t = await taskOr404(id)
      if (t.reverted_at) return { task: t, report: t.revert_report, already: true }
      t = await stopTask(t)
      const report = await revertSessions(t.doc_id, await agentSessions(t), u.uid, t.id)
      for (const r of await store.listReceipts(t.doc_id, t.id)) if (r.status === 'applied') await store.markReceiptReverted(r.op_id)
      await discardPending(t)
      const task = await store.updateTask(t.id, { reverted_at: new Date().toISOString(), revert_report: report })
      return { task, report }
    })
  })

  on('GET', '/v1/docs/:docId/receipts', async (ctx) => {
    await onDoc(ctx, ctx.params.docId, 'view', { worker: true })
    return { receipts: await store.listReceipts(ctx.params.docId, ctx.query.get('task') ?? undefined) }
  })

  on('POST', '/v1/ops/:opId/revert', async (ctx) => {
    const opId = decodeURIComponent(ctx.params.opId)
    const rc = await store.getReceipt(opId)
    if (!rc) throw new HttpError(404, L('没有找到这项已应用的修改'))
    const u = (await onDoc(ctx, rc.doc_id, 'edit')).u!
    return withLock('op:' + opId, async () => {
      const r = await store.getReceipt(opId)
      if (!r || r.status !== 'applied' || !r.session_id) throw new HttpError(404, L('没有找到这项已应用的修改'))
      if (r.reverted_at) throw new HttpError(409, L('这一项已经撤回'))
      const t = await taskOr404(r.task_id)
      if (t.reverted_at) throw new HttpError(409, L('整个任务已经撤回'))
      const report = await revertSessions(r.doc_id, [r.session_id], u.uid, r.task_id)
      await store.markReceiptReverted(opId)
      return { report }
    })
  })

  // ---- review
  on('GET', '/v1/docs/:docId/proposals', async (ctx) => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view', { worker: true })
    const { room } = await readyRoom(doc.id)
    const since = Date.now() - 24 * 3600_000
    const list = (await store.listProposals(doc.id)).filter((p) => p.status === 'pending' || (p.decided_at && Date.parse(p.decided_at) > since)).slice(-600)
    const texts = new Map<string, string>()
    return { proposals: list.map((p) => proposalView(room.doc, p, texts)) }
  })

  on('GET', '/v1/proposals/:id', async (ctx) => {
    const p = await store.getProposal(ctx.params.id)
    if (!p) throw new HttpError(404, L('没有找到这处提议'))
    await onDoc(ctx, p.doc_id, 'view', { worker: true })
    const { room } = await readyRoom(p.doc_id)
    return { proposal: proposalView(room.doc, p) }
  })

  on('POST', '/v1/proposals/:id/accept', async (ctx) => {
    const p = await store.getProposal(ctx.params.id)
    if (!p) throw new HttpError(404, L('没有找到这处提议'))
    const u = (await onDoc(ctx, p.doc_id, 'edit')).u!
    const { room } = await readyRoom(p.doc_id)
    return { proposal: proposalView(room.doc, await acceptProposal(u.uid, p.id)) }
  })

  on('POST', '/v1/proposals/:id/reject', async (ctx) => {
    const p = await store.getProposal(ctx.params.id)
    if (!p) throw new HttpError(404, L('没有找到这处提议'))
    const u = (await onDoc(ctx, p.doc_id, 'edit')).u!
    const body = (await ctx.body()) ?? {}
    const comment = String(body.comment ?? '').trim().slice(0, 2000) || null
    return rejectProposal(u, p.id, comment, ctx.lang, comment ? await pickOf(body) : null)
  })

  /** Accept or reject several at once: a sentence, a task, everything. */
  on('POST', '/v1/docs/:docId/proposals/decide', async (ctx) => {
    const u = (await onDoc(ctx, ctx.params.docId, 'edit')).u!
    const body = (await ctx.body()) ?? {}
    const action = body.action === 'accept' || body.action === 'reject' ? body.action : null
    if (!action) throw new HttpError(400, L('不支持的操作'))
    const ids: string[] = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 1000) : []
    const results: Array<{ id: string; ok: boolean; error?: string }> = []
    for (const id of ids) {
      const p = await store.getProposal(id)
      if (!p || p.doc_id !== ctx.params.docId) {
        results.push({ id, ok: false, error: render(L('没有找到这处提议'), ctx.lang) })
        continue
      }
      try {
        if (action === 'accept') await acceptProposal(u.uid, id)
        else await rejectProposal(u, id, null, ctx.lang)
        results.push({ id, ok: true })
      } catch (err) {
        results.push({ id, ok: false, error: err instanceof HttpError && err.msg ? render(err.msg, ctx.lang) : String((err as Error)?.message ?? err) })
      }
    }
    return { results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length }
  })

  /** The model sources this server has, and the one this document uses. */
  on('GET', '/v1/docs/:docId/agent', async (ctx) => {
    const { doc, role } = await onDoc(ctx, ctx.params.docId, 'view')
    const list = models ? await models.list(ctx.query.get('fresh') === '1') : []
    const cur = models ? await models.resolve(doc.agent_model ?? null).catch(() => null) : null
    return {
      sources: list.map(({ id, kind, name, vendor, available, detail, models: ms, efforts }) => ({ id, kind, name, vendor, available, detail, models: ms, efforts })),
      chosen: doc.agent_model ?? null,
      effort: doc.agent_effort ?? '',
      current: cur ? { source: cur.source.id, name: cur.source.name, vendor: cur.source.vendor, model: cur.model } : null,
      can_change: role === 'owner',
    }
  })

  // ---- worker
  on('POST', '/v1/tasks/:taskId/proposals', async (ctx) => {
    worker(ctx)
    const body = (await ctx.body()) ?? {}
    return onTask(ctx.params.taskId, async () => {
      const t = await taskOr404(ctx.params.taskId)
      if (t.status !== 'running' || t.epoch !== Number(body.task_epoch)) {
        return { denied: t.epoch !== Number(body.task_epoch) ? 'stale_epoch' : 'task_not_running' }
      }
      const { room } = await readyRoom(t.doc_id)
      return addEdits(t, room, Array.isArray(body.edits) ? body.edits : [], body.revises ? String(body.revises) : null)
    })
  })

  /** The agent's own words in the project chat (a model's reply, in the language it was asked in). */
  on('POST', '/v1/tasks/:taskId/say', async (ctx) => {
    worker(ctx)
    const t = await taskOr404(ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    const text = String(body.text ?? '').trim().slice(0, 6000)
    if (!text) throw new HttpError(400, L('消息需要 1 到 2000 个字符'))
    return { message: await store.addChat({ id: rid('m'), doc_id: t.doc_id, role: 'agent', user_id: null, text, task_id: t.id }) }
  })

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
      if (size > limit) throw new HttpError(413, L('文件太大'))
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
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: L('文件不存在') }))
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
    const lang = requestLang(req, url.searchParams)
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
          lang,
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
        if (err instanceof HttpError) sendJson(err.status, { error: err.msg ? render(err.msg, lang) : err.message, code: err.msg?.key ?? null })
        else {
          log('request failed', { method, path: url.pathname, err: String((err as Error)?.stack ?? err) })
          sendJson(500, { error: L('服务器内部错误') })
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
    setFace(f: FaceVerifier | null) {
      cfg.face = f
    },
    hasFace: () => !!cfg.face,
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>((r) => server.close(() => r()))
      await rooms.closeAll()
    },
  }
}
