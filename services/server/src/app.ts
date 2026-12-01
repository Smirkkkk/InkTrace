import http from 'node:http'
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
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
  entries,
  deleteFile,
  merge3,
  lineEdits,
  diffLines,
  splitLines,
  FIGURE_DIR,
  figureNameOk,
  figureNames,
  figurePaths,
  normalizePath,
  outline,
  planRevert,
  setCompiler,
  setMain,
  signDate,
  snapshot,
  snapshotHash,
  type Compiler,
  type Receipt,
  type RevertPlan,
  locateText,
  wordHunks,
} from '@inktrace/document-core'
import * as Y from 'yjs'
import { PROVIDERS, effortsOf, keyVendor, listKeyModels, type KeyProvider, type ModelSources } from '@inktrace/models'
import { BlobStore, mimeOf } from './blobs'
import { GitHubError, authorizeUrl, deviceStart, devicePoll, gitBlobSha, github, repoName, webExchange, type GitHub, type RepoInfo } from './github'
import { Rooms, type Room } from './room'
import { TexToolchain, type CompileResult, type FigureBuild, type PreviewResult } from './tex'
import { texLang } from './texlang'
import { type Intent, asksForHelp, parseIntent } from './intent'
import { L, LocalMsg, MsgError, render, requestLang } from './i18n'
import { MATCH_THRESHOLD, checkPhoto, cosine, type FaceVerifier } from './face'
import { ROLES, type ChatMessage, type DecisionPlan, type NewProposal, type Proposal, type SignatureRow, type DocumentRow, type GithubLink, type ProjectRow, type Role, type SessionKind, type SessionRow, type Store, type Task, type TaskStatus } from './store/types'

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
  /** fast preview of LuaTeX documents from page snapshots (default: on with the bwrap sandbox) */
  fastPreview?: boolean
  texBin?: string | null
  pandoc?: string
  /** Python with matplotlib, for figures (scripts/setup-figures.sh) */
  figurePython?: string | null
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
  /** logins that may manage sign-up codes, besides the first account */
  admins?: string[]
  /** let people's keys point at plain-HTTP or private addresses (a lab's own model server); off on a public server */
  allowPrivateModels?: boolean
  /** GitHub's API for a person's token; tests pass a stand-in */
  github?: (token: string) => GitHub
  /** an OAuth app's client id (device flow on): people sign in to GitHub instead of pasting a token */
  githubClientId?: string | null
  /** with it, the OAuth app's client secret: people sign in on GitHub's website and come back here (callback /v1/github/callback) */
  githubClientSecret?: string | null
  /** for GitHub's sign-in endpoints (tests) */
  githubFetch?: typeof fetch
  log?: (msg: string, extra?: Record<string, unknown>) => void
  /** a running task with no word from its worker for this long is taken over by another (default 3 minutes) */
  taskStaleMs?: number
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
/** a reply with its own status and headers: a redirect, or JSON that also sets a cookie */
interface RawReply {
  __raw: { status: number; headers: Record<string, string>; body?: unknown }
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

/**
 * The request's URL, whatever a client sent. Never throws: new URL(req.url, base) reads a
 * path starting with "//" as a host, and a bad one ("//%2e%2e%2f%2eenv") throws.
 */
export function requestUrl(req: { url?: string }): URL {
  const raw = req.url ?? '/'
  try {
    return new URL('http://local' + (raw.startsWith('/') ? raw : '/' + raw))
  } catch {
    return new URL('http://local/')
  }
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
      figurePython: cfg.figurePython ?? null,
      fastPreview: cfg.fastPreview,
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
  /**
   * Who is working as the agent: the server's own worker (the server's tasks),
   * or a person's agent on their own computer, signed in with their personal
   * agent token (only that person's tasks for "my computer").
   */
  type AgentCtx = { global: true } | { global: false; uid: string; tokenId: string }
  const agentHash = (t: string) => createHash('sha256').update('agent:' + t).digest('hex')
  async function agentOf(ctx: Ctx): Promise<AgentCtx> {
    if (isWorker(ctx.req)) return { global: true }
    const t = bearer(ctx.req)
    if (t && t.startsWith('itk_')) {
      const row = await store.findAgentToken(agentHash(t))
      if (row && !row.revoked_at) return { global: false, uid: row.user_id, tokenId: row.id }
    }
    throw new HttpError(401, 'worker token required')
  }
  async function agentTask(ctx: Ctx, taskId: string) {
    const a = await agentOf(ctx)
    const t = await taskOr404(taskId)
    const local = t.params.source === 'local'
    if (a.global ? local : !(local && t.created_by === a.uid)) throw new HttpError(403, 'not a task for this agent')
    return { a, t }
  }
  const LOCAL_ONLINE_MS = 90_000
  /**
   * "Detect again" for the agent on a person's computer: asked from the model menu, handed to that
   * agent with its next claim or check-in, done when it reports back with the same id.
   */
  const RESCAN_MS = 180_000
  const rescans = new Map<string, { id: string; at: number; sent: boolean }>()
  const canRescan = new Set<string>()
  const rescanOf = (tokenId: string) => {
    const r = rescans.get(tokenId)
    if (r && Date.now() - r.at > RESCAN_MS) rescans.delete(tokenId)
    return rescans.get(tokenId) ?? null
  }
  const takeRescan = (tokenId: string) => {
    const r = rescanOf(tokenId)
    if (!r || r.sent) return {}
    r.sent = true
    return { rescan: r.id }
  }

  // a person's own API keys, sealed with a key derived from the server's secret
  const keyBox = Buffer.from(hkdfSync('sha256', cfg.secret, 'inktrace', 'user-keys', 32))
  const seal = (plain: string) => {
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', keyBox, iv)
    const body = Buffer.concat([c.update(plain, 'utf8'), c.final()])
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
  }
  const unseal = (box: string) => {
    const b = Buffer.from(box, 'base64')
    const d = createDecipheriv('aes-256-gcm', keyBox, b.subarray(0, 12))
    d.setAuthTag(b.subarray(12, 28))
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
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
    // a person's own agent reads what that person may read
    if (opts.worker && bearer(ctx.req)?.startsWith('itk_')) {
      const a = await agentOf(ctx)
      if (!a.global) {
        const doc = await docOr404(docId)
        const u = { uid: a.uid, name: '', sid: null }
        return { u, role: await projectAccess(u, doc.project_id, need), doc }
      }
    }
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
  /** a task in one paper (not a person's own agent's, which works across them) */
  type PaperTask = Task & { doc_id: string }
  const paper = (t: Task): PaperTask => {
    if (!t.doc_id) throw new HttpError(404, L('任务不存在'))
    return t as PaperTask
  }
  /** tasks a worker takes over after this long without a word from the one that had it */
  const staleMs = cfg.taskStaleMs ?? 180_000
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
    if (!t.doc_id) return []
    return (await store.listSessions(t.doc_id)).filter((s) => s.kind === 'agent' && s.task_id === t.id).map((s) => s.id)
  }
  function stopTask(t: Task): Promise<Task> {
    return onTask(t.id, async () => {
      const cur = (await store.getTask(t.id))!
      if (TERMINAL.includes(cur.status)) return cur
      if (cur.doc_id) await revoke(await rooms.get(cur.doc_id), await agentSessions(cur))
      const stopped = (await store.updateTask(cur.id, { status: 'cancelled', epoch: cur.epoch + 1 }))!
      await discardPending(stopped)
      return stopped
    })
  }
  const cleanName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 120)
  /** A title none of this person's projects has yet: "Paper", then "Paper (2)", "Paper (3)"… */
  const freeTitle = async (uid: string, want: string) => {
    const taken = new Set((await store.listProjects(uid)).map((p) => p.title))
    if (!taken.has(want)) return want
    for (let n = 2; ; n++) if (!taken.has(`${want} (${n})`)) return `${want} (${n})`
  }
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
        for (const f of plan.removeFiles) deleteFile(doc, f.fileId)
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
      removed_files: plan.removeFiles.map((f) => f.path),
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
  async function addEdits(t: PaperTask, room: Room, edits: any[], revises: string | null) {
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
    if (!t.doc_id) return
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

  /** Reject; with a comment, the agent proposes this piece again (unless `redo` is false: the comment is kept as a note). */
  async function rejectProposal(u: UserCtx, id: string, comment: string | null, lang: string, pick: { choice: string; effort: string | null } | null = null, redo = true) {
    const first = await store.getProposal(id)
    if (!first) throw new HttpError(404, L('没有找到这处提议'))
    return onTask('review:' + first.doc_id, async () => {
      const p = (await store.getProposal(id))!
      if (p.status !== 'pending') throw new HttpError(409, L('这一处已经处理过了'))
      const proposal = (await store.decideProposal(id, { status: 'rejected', decided_by: u.uid, comment }))!
      if (!comment || !redo) return { proposal, task: null }
      const doc = await docOr404(p.doc_id)
      const say = (m: LocalMsg, task_id: string | null) => store.addChat({ id: rid('m'), doc_id: doc.id, owner: u.uid, role: 'agent', user_id: null, text: String(m), i18n: m.toJSON(), task_id })
      await store.addChat({ id: rid('m'), doc_id: doc.id, owner: u.uid, role: 'user', user_id: u.uid, text: comment, task_id: null })
      const ex = excerpt(comment, 40)
      const orig = await store.getTask(p.task_id)
      const same = orig?.params.source ? { choice: choiceOf(orig.params), effort: (orig.params.effort as string) || null } : null
      const task = await createModelTask(doc, u, 'revise', { proposal_id: p.id, comment, excerpt: ex, lang, mode: 'review' }, String(L('按意见重改：{0}', ex)), pick ?? same)
      if (task) await say(L('收到你对“{0}”的意见，我按意见重新提议这一处。', excerpt(p.before || p.after, 30)), task.id)
      else await say(L('已记下你的意见。服务器上现在没有可用的模型，agent 不能按意见重写；你可以直接改这一处。'), null)
      return { proposal, task }
    })
  }

  /** The model a person picked for their request (`source` or `source:model`, and an effort); refused when it is not available. */
  /** A server model a person or owner chose (`source` or `source:model`); refused when it is not available. */
  async function checkServerChoice(choice: string, effort: string | null) {
    if (!models) throw new HttpError(400, L('这台服务器不提供模型：在头像菜单「我的连接」里加一把自己的 key，或者在你的电脑上启动 agent。'))
    const i = choice.indexOf(':')
    const [src, model] = i < 0 ? [choice, ''] : [choice.slice(0, i), choice.slice(i + 1)]
    const s = (await models.list()).find((x) => x.id === src)
    if (!s?.available) throw new HttpError(400, L('这个模型来源现在不可用'))
    const m = s.models.find((x) => x.id === model)
    if (m?.available === false) throw new HttpError(400, m.needs ? L('需要更新 Claude Code 到 {0} 或更新的版本', m.needs) : L('这个账户用不了这个模型：{0}', m.detail ?? m.name))
    if (effort && !effortsOf(s, model).includes(effort)) throw new HttpError(400, L('这个模型没有这个思考强度'))
    return { s, model, title: m?.name || model }
  }
  /** what a request asked for: `local:<source>:<model>`, `key:<id>:<model>`, or a server model */
  const pickOf = (body: any): { choice: string; effort: string | null } | null => {
    const choice = typeof body?.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 200) : null
    return choice ? { choice, effort: typeof body.effort === 'string' && body.effort ? body.effort.slice(0, 20) : null } : null
  }

  interface Resolved {
    where: 'server' | 'key' | 'local'
    source: string
    model: string
    model_title: string
    model_name: string
    vendor: string
    effort: string
    key_id?: string
    local_source?: string
    host?: string | null
  }
  const localOnline = (t: { last_seen_at: string | null } | null) => !!t?.last_seen_at && Date.now() - Date.parse(t.last_seen_at) < LOCAL_ONLINE_MS
  const splitChoice = (choice: string, prefix: string) => {
    const rest = choice.slice(prefix.length)
    const i = rest.indexOf(':')
    return i < 0 ? [rest, ''] : [rest.slice(0, i), rest.slice(i + 1)]
  }

  /** A choice, checked against what this person has: their computer's agent, their keys, the server's models. */
  async function resolveChoice(u: UserCtx, choice: string, effort: string | null): Promise<Resolved> {
    if (choice.startsWith('local:')) {
      const [src, model] = splitChoice(choice, 'local:')
      const tok = await store.agentTokenOf(u.uid)
      if (!localOnline(tok)) throw new HttpError(400, L('你电脑上的 agent 现在没有连上：在电脑上启动它，再发一次。'))
      const s = (tok!.sources as any[]).find((x) => x.id === src && x.available)
      if (!s) throw new HttpError(400, L('你的电脑上没有这个模型来源'))
      const m = (s.models as any[]).find((x) => x.id === model)
      if (m?.available === false) throw new HttpError(400, L('这个账户用不了这个模型：{0}', m.detail ?? m.name))
      const efforts: string[] = m?.efforts ?? s.efforts ?? []
      return { where: 'local', source: 'local', local_source: src, host: tok!.host, model, model_title: m?.name || model, model_name: s.name, vendor: s.vendor, effort: effort && efforts.includes(effort) ? effort : '' }
    }
    if (choice.startsWith('key:')) {
      const [id, wanted] = splitChoice(choice, 'key:')
      const k = await store.getUserKey(id)
      if (!k || k.user_id !== u.uid) throw new HttpError(400, L('这把 key 已经删除了'))
      const model = wanted || k.models[0]?.id || ''
      const m = k.models.find((x) => x.id === model)
      if (!model || (!m && k.provider !== 'compatible')) throw new HttpError(400, L('这把 key 用不了这个模型'))
      const efforts = m?.efforts ?? []
      return { where: 'key', source: 'key', key_id: k.id, model, model_title: m?.name || model, model_name: PROVIDERS[k.provider].name + (k.label ? ' · ' + k.label : ''), vendor: keyVendor(k), effort: effort && efforts.includes(effort) ? effort : '' }
    }
    const { s, model, title } = await checkServerChoice(choice, effort)
    return { where: 'server', source: s.id, model, model_title: title, model_name: s.name, vendor: s.vendor, effort: effort && effortsOf(s, model).includes(effort) ? effort : '' }
  }

  /** Nothing picked: this person's own computer, then their first key, then the project's or the server's default. */
  async function defaultChoice(doc: Pick<DocumentRow, 'agent_model' | 'agent_effort'>, u: UserCtx): Promise<Resolved | null> {
    const tok = await store.agentTokenOf(u.uid)
    if (localOnline(tok)) {
      const s = (tok!.sources as any[]).find((x) => x.available)
      if (s) return resolveChoice(u, `local:${s.id}`, null).catch(() => null)
    }
    const k = (await store.listUserKeys(u.uid))[0]
    if (k?.models.length) return resolveChoice(u, `key:${k.id}:${k.models[0].id}`, null).catch(() => null)
    const m = models ? await models.resolve(doc.agent_model ?? null).catch(() => null) : null
    if (!m) return null
    return { where: 'server', source: m.source.id, model: m.model, model_title: m.source.models.find((x) => x.id === m.model)?.name || m.model, model_name: m.source.name, vendor: m.source.vendor, effort: doc.agent_effort && effortsOf(m.source, m.model).includes(doc.agent_effort) ? doc.agent_effort : '' }
  }

  /** A task for a model: the one the person picked, else their own, else the project's or the server's. Null when there is none at all. */
  /** `doc` null: a task of the person's own agent, for all their papers */
  async function createModelTask(doc: DocumentRow | null, u: UserCtx, kind: 'edit' | 'revise' | 'home', params: Record<string, unknown>, title: string, pick: { choice: string; effort: string | null } | null = null) {
    const r = pick ? await resolveChoice(u, pick.choice, pick.effort) : await defaultChoice(doc ?? { agent_model: null, agent_effort: null }, u)
    if (!r) return null
    const { where, source, model, model_title, model_name, vendor, effort, key_id, local_source, host } = r
    return store.createTask({
      id: rid('t'),
      doc_id: doc?.id ?? null,
      kind,
      title: excerpt(title, 80),
      params: { ...params, user_name: u.name, where, source, model, model_title, model_name, vendor, effort, ...(key_id ? { key_id } : {}), ...(local_source ? { local_source, host: host ?? null } : {}) },
      status: 'queued',
      epoch: 1,
      created_by: u.uid,
    })
  }
  /** the choice that made a task, to ask the same model again */
  const choiceOf = (p: Record<string, unknown>) =>
    p.where === 'key' ? `key:${p.key_id}:${p.model ?? ''}` : p.where === 'local' ? `local:${p.local_source}:${p.model ?? ''}` : `${p.source}${p.model ? ':' + p.model : ''}`
  const modelLabel = (t: Task) => `${String(t.params.model_name ?? '')}${t.params.model ? ' · ' + String(t.params.model_title || t.params.model) : ''}`
  /** where the text goes for a task, in words */
  const whereText = (t: Task) => {
    const local = t.params.where === 'local'
    return t.params.vendor
      ? local ? L('相关的文字会从你的电脑发给 {0}。', String(t.params.vendor)) : L('相关的文字会发给 {0}。', String(t.params.vendor))
      : local ? L('模型在你自己的电脑上运行。') : L('模型在这台服务器上运行，文字不出服务器。')
  }
  /** what a person sees: a task without the agent's working state */
  const taskView = ({ state: _state, ...t }: Task) => t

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
      // fast preview: a fingerprint per page, so the page can tell whether what it shows is this
      ...(r.pages ? { pages: r.pages } : {}),
    }
  /** A change typeset from snapshots: the changed pages, on top of the PDF of compile `base`. */
  const previewView = (docId: string, p: PreviewResult) => ({
    id: p.id,
    hash: p.hash,
    base: p.base,
    base_pdf_url: `/v1/docs/${docId}/pdf/${encodeURIComponent(p.base)}`,
    pdf_url: p.pdf ? `/v1/docs/${docId}/preview/${encodeURIComponent(p.id)}` : null,
    pages: p.pages,
    total: p.total,
    fingerprints: p.fingerprints,
    from: p.from,
    ms: p.ms,
  })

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

  // ---- the server's admins: the first account (whoever set the server up), and the logins in cfg.admins
  const admins = new Set((cfg.admins ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))
  async function isAdmin(uid: string) {
    if (uid === (await store.firstAccountId())) return true
    if (!admins.size) return false
    const a = await store.getAccount(uid)
    return !!a?.login && admins.has(a.login)
  }
  async function admin(ctx: Ctx) {
    const u = await user(ctx)
    if (!(await isAdmin(u.uid))) throw new HttpError(403, L('只有这台服务器的管理员可以管理邀请码'))
    return u
  }
  // sign-up codes: 10 letters and digits that are hard to mix up, shown as ABCDE-FGHJK (50 random bits)
  const CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
  const newCode = () => {
    const c = [...randomBytes(10)].map((b) => CODE_CHARS[b & 31]).join('')
    return c.slice(0, 5) + '-' + c.slice(5)
  }
  const codeOf = (raw: string) => {
    const c = raw.toUpperCase().replace(/[\s-]/g, '')
    return /^[2-9A-HJ-NP-Z]{10}$/.test(c) ? c.slice(0, 5) + '-' + c.slice(5) : null
  }
  on('GET', '/v1/admin/codes', async (ctx) => {
    await admin(ctx)
    return { registration, codes: await store.listSignupCodes() }
  })
  on('POST', '/v1/admin/codes', async (ctx) => {
    const u = await admin(ctx)
    const body = (await ctx.body()) ?? {}
    const count = Math.min(50, Math.max(1, Math.round(Number(body.count) || 1)))
    const uses = Math.min(1000, Math.max(1, Math.round(Number(body.uses) || 1)))
    const days = Math.min(365, Math.max(0, Math.round(Number(body.days) || 0)))
    const note = String(body.note ?? '').trim().slice(0, 80) || null
    const made = Array.from({ length: count }, newCode)
    const expires_at = days ? new Date(Date.now() + days * 86400_000).toISOString() : null
    await store.createSignupCodes(made.map((code) => ({ code, note, max_uses: uses, created_by: u.uid, expires_at })))
    return { made, registration, codes: await store.listSignupCodes() }
  })
  on('POST', '/v1/admin/codes/:code/revoke', async (ctx) => {
    await admin(ctx)
    const code = codeOf(ctx.params.code)
    if (code) await store.revokeSignupCode(code)
    return { registration, codes: await store.listSignupCodes() }
  })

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
    // on a public server: the first account (the person setting it up), then only people someone invited:
    // with a project's invite link, or with a sign-up code from the server's admin
    let code: string | null = null
    if (registration !== 'open' && (await store.countAccounts()) > 0) {
      if (registration === 'closed') throw new HttpError(403, L('这台服务器不开放注册，请联系管理员。'))
      if (body.invite) await liveInvite(String(body.invite))
      else if (String(body.code ?? '').trim()) {
        const keys = ['ip:code:' + clientIp(ctx.req)]
        if (throttled(keys)) throw new HttpError(429, L('尝试次数太多，请 15 分钟后再试'))
        code = codeOf(String(body.code))
        if (!code || !(await store.claimSignupCode(code))) {
          noteFailure(keys)
          throw new HttpError(403, L('邀请码不对，或者已经用完、过期、被撤销了'))
        }
      } else throw new HttpError(403, L('这台服务器只接受受邀注册：请填写邀请码，或打开项目所有者发给你的邀请链接。'))
    }
    const hash = await hashPassword(password)
    const acct = await store.createAccount({ id: rid('u'), login, name, email, password_hash: hash, signup_code: code }).catch(async (err) => {
      if (code) await store.releaseSignupCode(code)
      throw err
    })
    if (!acct) {
      if (code) await store.releaseSignupCode(code)
      throw new HttpError(409, L('这个用户名或邮箱已经注册过了'))
    }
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
    return { id: u.uid, name: a?.name ?? u.name, login: a?.login ?? null, email: a?.email ?? null, face_enrolled: !!a?.face_embedding, face_enrolled_at: a?.face_enrolled_at ?? null, admin: await isAdmin(u.uid) }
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
    const title = await freeTitle(u.uid, cleanName(String(body.title ?? '')) || render(t.project, ctx.lang))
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
    const title = await freeTitle(u.uid, cleanName(ctx.query.get('title') ?? '') || titleFrom(filename, ctx.lang))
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
      if (choice) await checkServerChoice(choice, effort)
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
    const actors = (await store.listActors(doc.id)).map((a) => ({ ...a, task_title: title(a.task_id, a.task_title), chars: chars.get(a.client_id) ?? 0, accepted_by: accepted.get(opOf.get(a.session_id) ?? '') ?? null, github: !!opOf.get(a.session_id)?.startsWith('gh:') }))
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

  // ---------------------------------------------------------------- figures
  // A figure is a folder figures/<name>/ with data.json (data and look) and
  // plot.py (the code); its PDF, figures/<name>/<name>.pdf, is generated.
  // A preview builds from what the editor or the agent has, even before it is
  // written; the PDF in the project is brought up to date before each compile
  // and when the editor saves.
  const figCache = new Map<string, FigureBuild>()
  /** The files of a figure's folder (all but its PDF), with unsaved texts over them. */
  async function figureInputs(y: Y.Doc, name: string, texts: Record<string, unknown> = {}) {
    const prefix = `${FIGURE_DIR}/${name}/`
    const out = new Map<string, Buffer>()
    for (const e of entries(y)) {
      if (!e.path.startsWith(prefix) || e.path === figurePaths(name).pdf) continue
      const rel = e.path.slice(prefix.length)
      if (e.text) out.set(rel, Buffer.from(e.text.toString(), 'utf8'))
      else if (e.blob && e.blob.bytes <= 20 * 1024 * 1024) out.set(rel, await blobs.get(e.blob.sha256))
    }
    for (const [rel, t] of Object.entries(texts)) if (typeof t === 'string' && normalizePath(rel) === rel && t.length < 2_000_000) out.set(rel, Buffer.from(t, 'utf8'))
    return [...out].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([p, bytes]) => ({ path: p, bytes }))
  }
  async function buildFigure(name: string, files: Array<{ path: string; bytes: Buffer }>, preview: boolean) {
    const h = createHash('sha256').update(name)
    for (const f of files) h.update('\0' + f.path + '\0').update(f.bytes)
    const key = h.digest('hex')
    const hit = figCache.get(key + ':p') ?? (preview ? null : figCache.get(key))
    if (hit) return hit
    const b = await tex.buildFigure(name, files, { preview })
    while (figCache.size > 300) figCache.delete(figCache.keys().next().value!)
    figCache.set(preview ? key + ':p' : key, b)
    return b
  }
  /** Put a built PDF in the project (one system write), if it differs from the one there. */
  async function saveFigurePdf(room: Room, name: string, pdf: Buffer, uid: string | null) {
    const p = figurePaths(name).pdf
    const put = await blobs.put(pdf)
    const cur = fileByPath(room.doc, p)
    if (cur?.text || cur?.blob?.sha256 === put.sha256) return false
    const sess = await newSession(room.docId, 'system', uid, null, 'fig:' + name)
    try {
      room.applyAs(sess, (y) => {
        const e = fileByPath(y, p)
        const ref = { sha256: put.sha256, bytes: put.bytes, mime: 'application/pdf' }
        if (e) e.map.set('blob', ref)
        else createBlobFile(y, p, ref)
      })
      await room.flush()
    } finally {
      await revoke(room, [sess.id])
    }
    return true
  }
  /** Bring every figure's PDF up to date; the ones that failed are kept for the compile's messages. */
  async function syncFigures(room: Room, uid: string | null) {
    const failed: Array<{ name: string; log: string }> = []
    if (!tex.figuresReady) return failed
    for (const name of figureNames(entries(room.doc).map((e) => e.path))) {
      const b = await buildFigure(name, await figureInputs(room.doc, name), false)
      if (b.ok && b.pdf) await saveFigurePdf(room, name, b.pdf, uid)
      else failed.push({ name, log: b.log })
    }
    return failed
  }
  /** A failed figure as a compile message: the last line Python printed, at the line of plot.py it names. */
  const figureIssue = (f: { name: string; log: string }, lang: string) => {
    const lines = f.log.trim().split('\n').filter((l) => l.trim())
    const at = [...f.log.matchAll(/File "[^"]*plot\.py", line (\d+)/g)].pop()
    return { level: 'error' as const, file: figurePaths(f.name).plot, line: at ? Number(at[1]) : null, message: render(L('图 {0} 没有生成：{1}', f.name, (lines[lines.length - 1] ?? '').slice(0, 500)), lang) }
  }

  on('POST', '/v1/docs/:docId/figures/:name/build', async (ctx) => {
    // anyone in the project sees a figure; only those who may edit build it from their own unsaved text, or save it
    const { u, doc, role } = await onDoc(ctx, ctx.params.docId, 'view', { worker: true })
    const editor = NEED.edit.includes(role)
    const name = ctx.params.name
    if (!figureNameOk(name)) throw new HttpError(404, L('没有这个图'))
    const { room } = await readyRoom(doc.id)
    const body = (await ctx.body()) ?? {}
    const texts = editor && body.texts && typeof body.texts === 'object' ? (body.texts as Record<string, unknown>) : {}
    const files = await figureInputs(room.doc, name, texts)
    if (!files.some((f) => f.path === 'plot.py')) throw new HttpError(404, L('没有这个图：{0} 不存在', figurePaths(name).plot))
    const b = await buildFigure(name, files, body.preview !== false)
    let saved = false
    // the PDF in the project follows the project's own files, never unsaved text
    if (body.save && editor && b.ok && b.pdf) {
      const mine = await figureInputs(room.doc, name)
      if (mine.length === files.length && mine.every((f, i) => f.path === files[i].path && f.bytes.equals(files[i].bytes))) saved = await saveFigurePdf(room, name, b.pdf, u?.uid ?? null)
    }
    const issue = b.ok ? null : figureIssue({ name, log: b.log }, ctx.lang)
    return { ok: b.ok, log: b.log, line: issue?.line ?? null, png: b.png ? b.png.toString('base64') : null, layout: b.layout, ms: b.ms, saved, pdf: figurePaths(name).pdf, ready: tex.figuresReady }
  })

  // ---- compile and exports
  /**
   * Compiles a request stopped waiting for (?wait=seconds): Safari and the desktop app give up on a
   * request with no answer after a minute, and a tagged paper can take longer. The page asks again
   * with GET …/compile?hash=…&wait=… until the result is there.
   */
  const compileJobs = new Map<string, { result: Promise<CompileResult | Error>; failed: Array<{ name: string; log: string }> }>()
  const PENDING = Symbol('pending')
  const within = <T,>(p: Promise<T>, seconds: number) => Promise.race([p, new Promise<typeof PENDING>((r) => setTimeout(() => r(PENDING), seconds * 1000).unref())])
  const withFigures = (view: NonNullable<ReturnType<typeof compileView>>, failed: Array<{ name: string; log: string }>, lang: string) => {
    if (failed.length) {
      view.issues = [...failed.map((f) => figureIssue(f, lang)), ...view.issues]
      view.errors += failed.length
      view.ok = false
    }
    return view
  }
  const waitParam = (ctx: Ctx) => Math.min(Math.max(Number(ctx.query.get('wait')) || 0, 0), 50)

  on('POST', '/v1/docs/:docId/compile', async (ctx) => {
    const { u } = await onDoc(ctx, ctx.params.docId, 'view')
    const { doc, room } = await readyRoom(ctx.params.docId)
    const failed = await syncFigures(room, u!.uid).catch((err) => (log('figures failed', { docId: doc.id, err: String(err?.message ?? err) }), []))
    const snap = snapshot(room.doc)
    // ?preview=1: the changed pages first (LuaTeX, about a second), the full compile goes on behind it
    if (ctx.query.get('preview') === '1' && !failed.length) {
      const p = await tex.quick(doc.id, snap).catch((err) => (log('preview failed', { docId: doc.id, err: String(err?.message ?? err) }), null))
      if (p) {
        void tex.compile(doc.id, snap, blobs).catch((err) => log('compile failed', { docId: doc.id, err: String(err?.message ?? err) }))
        return { preview: previewView(doc.id, p), revision: room.seq }
      }
    }
    const job = tex.compile(doc.id, snap, blobs)
    const wait = waitParam(ctx)
    if (!wait) return { compile: withFigures(compileView(doc.id, await job, ctx.lang)!, failed, ctx.lang), revision: room.seq }
    const hash = snapshotHash(snap)
    const key = doc.id + ':' + hash
    const result = job.catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
    compileJobs.set(key, { result, failed })
    void result.then(() => setTimeout(() => compileJobs.get(key)?.result === result && compileJobs.delete(key), 120_000).unref())
    const r = await within(result, wait)
    if (r === PENDING) return { pending: true, hash, revision: room.seq }
    if (r instanceof Error) throw r
    return { compile: withFigures(compileView(doc.id, r, ctx.lang)!, failed, ctx.lang), revision: room.seq }
  })

  /** The last compile; with ?hash=…&wait=…, the one a request stopped waiting for, when it is done. */
  on('GET', '/v1/docs/:docId/compile', async (ctx) => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view')
    const hash = ctx.query.get('hash')
    const job = hash ? compileJobs.get(doc.id + ':' + hash) : undefined
    const wait = waitParam(ctx)
    if (job && wait) {
      const r = await within(job.result, wait)
      if (r === PENDING) return { pending: true, hash }
      if (r instanceof Error) throw r
      return { compile: withFigures(compileView(doc.id, r, ctx.lang)!, job.failed, ctx.lang) }
    }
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

  on('GET', '/v1/docs/:docId/preview/:id', async (ctx): Promise<FileReply> => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view', { query: true })
    const file = path.join(cfg.dataDir, 'pdf', doc.id, 'preview', ctx.params.id.replace(/[^0-9a-z]/gi, '') + '.pdf')
    if (!existsSync(file)) throw new HttpError(404, L('这个版本的 PDF 已经不在了，请重新编译'))
    return { __file: { path: file, name: `${doc.title}.pdf`, type: 'application/pdf', inline: true } }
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
    await syncFigures(room, null).catch(() => [])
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
    return { tasks: (await store.listTasks(ctx.params.docId)).map((t) => ({ ...taskView(t), review: counts.get(t.id) ?? null })) }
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

  // ---- a person's own models: API keys, and the agent on their computer
  const publicHttps = (raw: string) => {
    try {
      const x = new URL(raw)
      const h = x.hostname.replace(/^\[|\]$/g, '')
      if (cfg.allowPrivateModels) return x.protocol === 'https:' || x.protocol === 'http:'
      if (x.protocol !== 'https:' || h === 'localhost' || /\.(local|internal|lan|home)$/.test(h)) return false
      return !/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd|fe80)/i.test(h)
    } catch {
      return false
    }
  }
  const keyView = (k: Awaited<ReturnType<typeof store.listUserKeys>>[number]) => ({ id: k.id, provider: k.provider, label: k.label, base_url: k.base_url, last4: k.last4, models: k.models, created_at: k.created_at, name: PROVIDERS[k.provider].name, vendor: keyVendor(k) })

  on('GET', '/v1/me/keys', async (ctx) => {
    const u = await user(ctx)
    return { keys: (await store.listUserKeys(u.uid)).map(keyView) }
  })
  on('POST', '/v1/me/keys', async (ctx) => {
    const u = await user(ctx)
    const body = (await ctx.body()) ?? {}
    const provider = String(body.provider ?? '') as KeyProvider
    if (!(provider in PROVIDERS)) throw new HttpError(400, L('不支持的服务商'))
    const apiKey = String(body.key ?? '').trim()
    if (apiKey.length < 8 || apiKey.length > 500 || /\s/.test(apiKey)) throw new HttpError(400, L('key 看起来不对'))
    const baseUrl = provider === 'compatible' ? String(body.base_url ?? '').trim().replace(/\/+$/, '') : null
    if (baseUrl !== null && !publicHttps(baseUrl)) throw new HttpError(400, L('请填写服务的公网 HTTPS 地址，例如 https://example.org/v1'))
    if ((await store.listUserKeys(u.uid)).length >= 10) throw new HttpError(400, L('最多存 10 把 key'))
    let found
    try {
      found = await listKeyModels({ provider, apiKey, baseUrl })
    } catch (err) {
      throw new HttpError(400, L('这把 key 用不了：{0}', String((err as Error)?.message ?? err)))
    }
    const wanted = String(body.models ?? '').split(/[\s,]+/).filter(Boolean).slice(0, 40)
    let list = wanted.length ? found.filter((m) => wanted.includes(m.id)) : found
    // a custom server may not list everything it serves
    if (provider === 'compatible') for (const w of wanted) if (!list.some((m) => m.id === w)) list.push({ id: w, name: w })
    list = list.slice(0, 40)
    if (!list.length) throw new HttpError(400, L('这把 key 下没有可用的模型'))
    const row = await store.addUserKey({ id: rid('k'), user_id: u.uid, provider, label: String(body.label ?? '').trim().slice(0, 40), base_url: baseUrl, secret: seal(apiKey), last4: apiKey.slice(-4), models: list })
    log('user key added', { uid: u.uid, provider })
    return { key: keyView(row) }
  })
  on('POST', '/v1/me/keys/:id/delete', async (ctx) => {
    const u = await user(ctx)
    await store.deleteUserKey(u.uid, ctx.params.id)
    return { keys: (await store.listUserKeys(u.uid)).map(keyView) }
  })

  const agentView = (t: Awaited<ReturnType<typeof store.agentTokenOf>>) => (t ? { online: localOnline(t), host: t.host, created_at: t.created_at, last_seen_at: t.last_seen_at, sources: t.sources } : null)
  on('GET', '/v1/me/agent', async (ctx) => {
    const u = await user(ctx)
    return { agent: agentView(await store.agentTokenOf(u.uid)) }
  })
  /** A token for the agent on this person's computer; shown once, and it replaces any earlier one. */
  on('POST', '/v1/me/agent/token', async (ctx) => {
    const u = await user(ctx)
    const token = 'itk_' + randomBytes(24).toString('base64url')
    const row = await store.createAgentToken({ id: rid('a'), user_id: u.uid, token_hash: agentHash(token) })
    log('agent token issued', { uid: u.uid })
    return { token, agent: agentView(row) }
  })
  on('POST', '/v1/me/agent/revoke', async (ctx) => {
    const u = await user(ctx)
    await store.revokeAgentTokens(u.uid)
    return { agent: null }
  })

  // ---------------------------------------------------------------- GitHub
  // A project can follow a GitHub repository (one branch, maybe one folder of
  // it). Pull brings GitHub's commits in, merged line by line with what was
  // written here; push sends what changed here back as one commit. Everyone
  // who may edit the project can sync, like collaborators on the repository:
  // with their own GitHub account if they connected one, else with the account
  // of the person who linked the project.
  const gh = cfg.github ?? ((token: string) => github(token))
  const webSignIn = !!(cfg.githubClientId && cfg.githubClientSecret)
  const ghShaOf = new Map<string, string>() // a stored blob's sha256 → its git hash
  const ghPath = (link: GithubLink, p: string) => (link.dir ? link.dir + '/' + p : p)
  /** a repository path as a project path; null for paths outside the folder or not synced */
  const fromGh = (link: GithubLink, p: string) => {
    const q = link.dir ? (p.startsWith(link.dir + '/') ? p.slice(link.dir.length + 1) : null) : p
    if (q === null || /^\.git(hub)?\//.test(q)) return null
    return normalizePath(q) === q ? q : null
  }
  const GH_MAX_FILE = 50 * 1024 * 1024
  const ghFail = (err: unknown): never => {
    if (err instanceof HttpError) throw err
    if (err instanceof GitHubError) {
      if (err.status === 401) throw new HttpError(400, L('GitHub 不认这个 token 了：请在头像菜单「我的连接」里重新连接 GitHub'))
      if (err.status === 403 || err.status === 404) throw new HttpError(400, L('GitHub 拒绝了：{0}（仓库不存在，或 token 没有这个仓库的权限）', err.message))
      throw new HttpError(502, L('GitHub 出错：{0}', err.message))
    }
    throw err
  }

  /** Whose GitHub account to sync with: the person's own, else the linker's. */
  async function ghAccount(uid: string, link: GithubLink | null) {
    const own = await store.getUserGithub(uid)
    if (own) return { api: gh(unseal(own.secret)), own: true, acct: own }
    if (link && link.by !== uid) {
      const by = await store.getUserGithub(link.by)
      if (by) return { api: gh(unseal(by.secret)), own: false, acct: by }
    }
    return null
  }

  interface LocalFile {
    id: string
    sha: string
    text: string | null
    sha256: string | null
  }
  /** The project's files with their git hashes. */
  async function localFiles(room: Room): Promise<Map<string, LocalFile>> {
    const out = new Map<string, LocalFile>()
    for (const e of entries(room.doc)) {
      if (e.text) {
        const text = e.text.toString()
        out.set(e.path, { id: e.id, sha: gitBlobSha(Buffer.from(text, 'utf8')), text, sha256: null })
      } else if (e.blob) {
        let sha = ghShaOf.get(e.blob.sha256)
        if (!sha) {
          sha = gitBlobSha(await blobs.get(e.blob.sha256))
          ghShaOf.set(e.blob.sha256, sha)
        }
        out.set(e.path, { id: e.id, sha, text: null, sha256: e.blob.sha256 })
      }
    }
    return out
  }
  async function localBytes(f: LocalFile) {
    return f.text !== null ? Buffer.from(f.text, 'utf8') : await blobs.get(f.sha256!)
  }
  /** The files of a commit, as project paths. */
  async function remoteFiles(api: GitHub, link: GithubLink, tree: string) {
    const out = new Map<string, { sha: string; size: number }>()
    for (const e of await api.files(link.repo, tree)) {
      const p = fromGh(link, e.path)
      if (p && e.size <= GH_MAX_FILE) out.set(p, { sha: e.sha, size: e.size })
    }
    if (out.size > MAX_FILES) throw new HttpError(413, L('文件太多（超过 {0} 个）', MAX_FILES))
    return out
  }

  /**
   * Bring GitHub's branch in. Where only GitHub changed a file, GitHub's
   * version is taken; where both sides changed it, the two are merged by line,
   * and lines both changed keep InkTrace's version, listed as conflicts.
   */
  async function ghPull(doc: DocumentRow, uid: string) {
    const link = doc.github!
    const acct = await ghAccount(uid, link)
    if (!acct) throw new HttpError(400, L('请先在头像菜单「我的连接」里连接 GitHub'))
    const api = acct.api
    const head = await api.head(link.repo, link.branch)
    const room = (await readyRoom(doc.id)).room
    if (!head || head.sha === link.sha) {
      await store.setDocumentGithub(doc.id, { ...link, synced_at: new Date().toISOString() })
      return { changed: 0, conflicts: link.conflicts, sha: link.sha }
    }
    const remote = await remoteFiles(api, link, head.tree)
    const local = await localFiles(room)
    const base = link.base
    const textOfSha = async (sha: string) => {
      const b = await api.blob(link.repo, sha)
      return { bytes: b, text: asText(b) }
    }
    type Step =
      | { kind: 'text'; path: string; id: string | null; base: string | null; theirs: string }
      | { kind: 'blob'; path: string; id: string | null; bytes: Buffer }
      | { kind: 'delete'; path: string; id: string }
      | { kind: 'conflict'; path: string }
    const steps: Step[] = []
    for (const p of new Set([...remote.keys(), ...local.keys(), ...Object.keys(base)])) {
      const r = remote.get(p)?.sha
      const l = local.get(p)
      const b = base[p]
      if (r === l?.sha || r === b) continue // the same on both sides, or GitHub didn't change it
      if (!r) {
        // gone on GitHub: delete it here too, unless it was changed here
        if (l && l.sha === b) steps.push({ kind: 'delete', path: p, id: l.id })
        continue
      }
      const got = await textOfSha(r)
      const asTextFile = l ? l.text !== null : isTextPath(p) && got.text !== null
      if (asTextFile && got.text !== null) {
        let baseText: string | null = null
        if (l && l.sha === b) baseText = l.text
        else if (b) baseText = (await textOfSha(b)).text
        steps.push({ kind: 'text', path: p, id: l?.id ?? null, base: baseText, theirs: got.text })
      } else if (!l || l.sha === b) steps.push({ kind: 'blob', path: p, id: l?.id ?? null, bytes: got.bytes })
      else steps.push({ kind: 'conflict', path: p })
    }
    const stored = new Map<string, { sha256: string; bytes: number }>()
    for (const s of steps) if (s.kind === 'blob') stored.set(s.path, await blobs.put(s.bytes))
    const conflicts = new Map(link.conflicts.map((c) => [c.path, c]))
    let changed = 0
    if (steps.length) {
      const sess = await newSession(doc.id, 'system', uid, null, 'gh:pull:' + head.sha)
      try {
        room.applyAs(sess, (y) => {
          for (const s of steps) {
            const e = s.kind === 'conflict' ? null : s.id ? fileById(y, s.id) : fileByPath(y, s.path)
            if (s.kind === 'delete') {
              if (e) deleteFile(y, e.id)
              conflicts.delete(s.path)
              changed++
            } else if (s.kind === 'blob') {
              const ref = { ...stored.get(s.path)!, mime: mimeOf(s.path) }
              if (e) e.map.set('blob', ref)
              else createBlobFile(y, s.path, ref)
              changed++
            } else if (s.kind === 'text') {
              if (!e?.text) {
                createTextFile(y, s.path, s.theirs)
                changed++
                continue
              }
              const now = e.text.toString()
              const m = s.base !== null ? merge3(s.base, now, s.theirs) : now === s.theirs ? { text: now, conflicts: 0, at: [] } : { text: now, conflicts: 1, at: [{ line: 1 }] }
              const edits = lineEdits(now, m.text)
              if (edits.length) {
                applyEditsToYText(e.text, edits)
                changed++
              }
              // what both sides started from: an earlier conflict's, if it is still open
              const from = conflicts.get(s.path)?.base ?? base[s.path]
              if (m.conflicts) conflicts.set(s.path, { path: s.path, lines: m.at.map((a) => a.line), ...(from ? { base: from } : {}) })
              else conflicts.delete(s.path)
            } else conflicts.set(s.path, { path: s.path, lines: [] })
          }
        })
        await room.flush()
      } finally {
        await revoke(room, [sess.id])
      }
    }
    const next: GithubLink = { ...link, sha: head.sha, base: Object.fromEntries([...remote].map(([p, r]) => [p, r.sha])), synced_at: new Date().toISOString(), conflicts: [...conflicts.values()] }
    await store.setDocumentGithub(doc.id, next)
    log('github pull', { docId: doc.id, repo: link.repo, changed, conflicts: next.conflicts.length })
    return { changed, conflicts: next.conflicts, sha: head.sha }
  }

  /** Who wrote here since the last sync, for the commit message. */
  async function ghCredits(doc: DocumentRow, since: string | null, lang: string) {
    const title = await taskTitles(doc.id, lang)
    const people = new Set<string>()
    const tasks = new Set<string>()
    for (const h of await store.history(doc.id, 500)) {
      if (since && h.last_at <= since) continue
      if (h.op_id?.startsWith('gh:')) continue
      if (h.kind === 'agent' && h.task_id) tasks.add(title(h.task_id, h.task_title) ?? h.task_id)
      else if ((h.kind === 'human' || h.kind === 'system') && h.user_name) people.add(h.user_name)
    }
    return { people: [...people], tasks: [...tasks] }
  }

  /** Send what changed here to GitHub as one commit on the branch. */
  async function ghPush(doc: DocumentRow, u: UserCtx, message: string, lang: string) {
    const link = doc.github!
    if (link.conflicts.length) throw new HttpError(409, L('还有 {0} 个文件的冲突没处理，处理完再推送', link.conflicts.length))
    const acct = await ghAccount(u.uid, link)
    if (!acct) throw new HttpError(400, L('请先在头像菜单「我的连接」里连接 GitHub'))
    const api = acct.api
    let head = await api.head(link.repo, link.branch)
    if ((head?.sha ?? null) !== link.sha) throw new HttpError(409, L('GitHub 上有新的提交，请先拉取'))
    const room = (await readyRoom(doc.id)).room
    const local = await localFiles(room)
    const changes: Array<{ path: string; file: LocalFile | null }> = []
    for (const [p, f] of local) if (link.base[p] !== f.sha) changes.push({ path: p, file: f })
    for (const p of Object.keys(link.base)) if (!local.has(p)) changes.push({ path: p, file: null })
    if (!changes.length) return { pushed: false, sha: link.sha, files: 0 }

    const credits = await ghCredits(doc, link.pushed_at ?? null, lang)
    const subject = message.trim().split('\n')[0].slice(0, 200) || 'Update from InkTrace'
    const body = [
      credits.people.length ? 'Written in InkTrace by: ' + credits.people.join(', ') : '',
      credits.tasks.length ? 'Agent tasks: ' + credits.tasks.join('; ') : '',
      acct.own ? '' : `Pushed by ${u.name || 'a collaborator'} through ${acct.acct.login}'s link`,
    ].filter(Boolean)
    const msg = body.length ? `${subject}\n\n${body.join('\n')}` : subject
    const author = acct.own ? { name: acct.acct.name || acct.acct.login, email: `${acct.acct.gh_id}+${acct.acct.login}@users.noreply.github.com` } : undefined

    let pending = changes
    if (!head) {
      // an empty repository takes its first file through the contents API
      const first = pending.find((c) => c.file)!
      try {
        await api.createBlob(link.repo, Buffer.from(''))
      } catch (err) {
        if (!(err instanceof GitHubError && err.status === 409)) throw err
        await api.firstFile(link.repo, link.branch, ghPath(link, first.path), await localBytes(first.file!), subject)
        head = await api.head(link.repo, link.branch)
        pending = pending.filter((c) => c !== first)
      }
    }
    const tree: Array<{ path: string; sha: string | null }> = []
    for (const c of pending) {
      if (!c.file) {
        if (head) tree.push({ path: ghPath(link, c.path), sha: null })
        continue
      }
      tree.push({ path: ghPath(link, c.path), sha: await api.createBlob(link.repo, await localBytes(c.file)) })
    }
    let sha = head?.sha ?? null
    if (tree.length || !head) {
      const t = await api.createTree(link.repo, head?.tree ?? null, tree)
      sha = await api.createCommit(link.repo, { message: msg, tree: t, parents: head ? [head.sha] : [], author })
      try {
        await api.setBranch(link.repo, link.branch, sha, !!head)
      } catch (err) {
        if (err instanceof GitHubError && (err.status === 422 || err.status === 409)) throw new HttpError(409, L('GitHub 上有新的提交，请先拉取'))
        throw err
      }
    }
    const at = new Date().toISOString()
    const next: GithubLink = { ...link, sha, base: Object.fromEntries([...local].map(([p, f]) => [p, f.sha])), synced_at: at, pushed_at: at }
    await store.setDocumentGithub(doc.id, next)
    log('github push', { docId: doc.id, repo: link.repo, files: changes.length })
    return { pushed: true, sha, files: changes.length }
  }

  async function ghView(doc: DocumentRow, uid: string) {
    const link = doc.github ?? null
    const mine = await store.getUserGithub(uid)
    const me = mine ? { login: mine.login, name: mine.name } : null
    if (!link) return { link: null, me, device: !!cfg.githubClientId, web: webSignIn }
    const by = await store.getUserGithub(link.by)
    const out: Record<string, unknown> = {
      link: { repo: link.repo, branch: link.branch, dir: link.dir, sha: link.sha, synced_at: link.synced_at, conflicts: link.conflicts, by_login: by?.login ?? null, url: `https://github.com/${link.repo}/tree/${encodeURIComponent(link.branch)}${link.dir ? '/' + link.dir : ''}` },
      me,
      device: !!cfg.githubClientId,
      web: webSignIn,
    }
    try {
      const room = (await readyRoom(doc.id)).room
      const local = await localFiles(room)
      let changes = 0
      for (const [p, f] of local) if (link.base[p] !== f.sha) changes++
      for (const p of Object.keys(link.base)) if (!local.has(p)) changes++
      out.local_changes = changes
      const acct = await ghAccount(uid, link)
      out.can_sync = !!acct
      if (acct) {
        const head = await acct.api.head(link.repo, link.branch)
        out.remote_moved = (head?.sha ?? null) !== link.sha
        out.remote_sha = head?.sha ?? null
      }
    } catch (err) {
      out.error = err instanceof GitHubError ? err.message : String((err as Error)?.message ?? err)
    }
    return out
  }

  on('GET', '/v1/me/github', async (ctx) => {
    const u = await user(ctx)
    const g = await store.getUserGithub(u.uid)
    return { github: g ? { login: g.login, name: g.name, created_at: g.created_at } : null, device: !!cfg.githubClientId, web: webSignIn }
  })
  async function connectGithub(uid: string, token: string) {
    let who
    try {
      who = await gh(token).user()
    } catch (err) {
      if (err instanceof GitHubError && err.status === 401) throw new HttpError(400, L('GitHub 不认这个 token'))
      return ghFail(err)
    }
    await store.setUserGithub({ user_id: uid, secret: seal(token), login: who.login, gh_id: who.id, name: who.name })
    log('github connected', { uid })
    return { github: { login: who.login, name: who.name } }
  }
  on('POST', '/v1/me/github', async (ctx) => {
    const u = await user(ctx)
    const token = String(((await ctx.body()) ?? {}).token ?? '').trim()
    if (token.length < 20 || token.length > 300 || /\s/.test(token)) throw new HttpError(400, L('token 看起来不对'))
    return connectGithub(u.uid, token)
  })
  on('POST', '/v1/me/github/disconnect', async (ctx) => {
    const u = await user(ctx)
    await store.deleteUserGithub(u.uid)
    return { github: null }
  })
  // signing in on GitHub's website: GitHub sends the person back to /v1/github/callback with a code.
  // The state names who asked (signed, 10 minutes) and a nonce that must match a cookie set in the
  // asking browser, so a link made by someone else cannot attach your GitHub to their account.
  const GH_COOKIE = 'itk_gh'
  const safeThen = (raw: unknown) => {
    const s = String(raw ?? '/')
    return /^\/(?![/\\])[\x21-\x7e]{0,300}$/.test(s) ? s : '/'
  }
  const withParam = (to: string, k: string, v: string) => to + (to.includes('?') ? '&' : '?') + `${k}=${encodeURIComponent(v)}`
  const cookieOf = (req: http.IncomingMessage, name: string) =>
    String(req.headers.cookie ?? '')
      .split(';')
      .map((c) => c.trim().split('='))
      .find(([k]) => k === name)?.[1] ?? null
  const secureReq = (req: http.IncomingMessage) => !!(req.socket as any).encrypted || (!!cfg.trustProxy && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https')
  on('POST', '/v1/me/github/authorize', async (ctx) => {
    const u = await user(ctx)
    if (!webSignIn) throw new HttpError(404, L('这台服务器没有配置“用 GitHub 登录”，请粘贴 token'))
    const nonce = randomBytes(16).toString('base64url')
    const state = sign({ typ: 'gh-web', uid: u.uid, then: safeThen(((await ctx.body()) ?? {}).then), nonce, exp: Date.now() + 10 * 60_000 })
    const cookie = `${GH_COOKIE}=${nonce}; Path=/v1/github/callback; Max-Age=600; HttpOnly; SameSite=Lax${secureReq(ctx.req) ? '; Secure' : ''}`
    return { __raw: { status: 200, headers: { 'set-cookie': cookie }, body: { url: authorizeUrl(cfg.githubClientId!, state) } } }
  })
  on('GET', '/v1/github/callback', async (ctx) => {
    const st = verify(ctx.query.get('state'))
    const then = st?.typ === 'gh-web' ? safeThen(st.then) : '/'
    const back = (result: string) => ({ __raw: { status: 302, headers: { location: withParam(then, 'github', result), 'set-cookie': `${GH_COOKIE}=; Path=/v1/github/callback; Max-Age=0; HttpOnly; SameSite=Lax` } } })
    if (!webSignIn || !st || st.typ !== 'gh-web') return back('failed')
    if (ctx.query.get('error')) return back('denied')
    const nonce = cookieOf(ctx.req, GH_COOKIE)
    if (!nonce || nonce !== st.nonce) return back('failed')
    try {
      const token = await webExchange(cfg.githubClientId!, cfg.githubClientSecret!, String(ctx.query.get('code') ?? ''), cfg.githubFetch)
      await connectGithub(String(st.uid), token)
      return back('connected')
    } catch (err) {
      log('github sign-in failed', { err: String((err as Error)?.message ?? err) })
      return back('failed')
    }
  })
  /** the repositories to pick from (a minute's cache per person) */
  const repoCache = new Map<string, { at: number; repos: RepoInfo[] }>()
  on('GET', '/v1/me/github/repos', async (ctx) => {
    const u = await user(ctx)
    const own = await store.getUserGithub(u.uid)
    if (!own) throw new HttpError(400, L('请先在头像菜单「我的连接」里连接 GitHub'))
    const hit = repoCache.get(u.uid)
    if (hit && hit.at > Date.now() - 60_000 && ctx.query.get('fresh') !== '1') return { repos: hit.repos }
    const repos = await gh(unseal(own.secret)).repos().catch(ghFail)
    repoCache.set(u.uid, { at: Date.now(), repos })
    return { repos }
  })

  // signing in with GitHub (device flow): the code is shown here, entered on github.com
  const devices = new Map<string, { uid: string; code: string; until: number }>()
  on('POST', '/v1/me/github/device', async (ctx) => {
    const u = await user(ctx)
    if (!cfg.githubClientId) throw new HttpError(404, L('这台服务器没有配置“用 GitHub 登录”，请粘贴 token'))
    const d = await deviceStart(cfg.githubClientId, cfg.githubFetch).catch(ghFail)
    const handle = rid('g')
    for (const [k, v] of devices) if (v.until < Date.now()) devices.delete(k)
    devices.set(handle, { uid: u.uid, code: d.device_code, until: Date.now() + d.expires_in * 1000 })
    return { handle, user_code: d.user_code, verification_uri: d.verification_uri, interval: d.interval, expires_in: d.expires_in }
  })
  on('POST', '/v1/me/github/device/poll', async (ctx) => {
    const u = await user(ctx)
    const handle = String(((await ctx.body()) ?? {}).handle ?? '')
    const d = devices.get(handle)
    if (!d || d.uid !== u.uid || d.until < Date.now()) throw new HttpError(410, L('这个代码过期了，请重新开始'))
    const token = await devicePoll(cfg.githubClientId!, d.code, cfg.githubFetch).catch(ghFail)
    if (!token) return { pending: true }
    devices.delete(handle)
    return connectGithub(u.uid, token)
  })

  on('GET', '/v1/docs/:docId/github', async (ctx) => {
    const { u, doc } = await onDoc(ctx, ctx.params.docId, 'view')
    return ghView(doc, u!.uid)
  })
  on('POST', '/v1/docs/:docId/github/link', async (ctx) => {
    const { u, doc } = await onDoc(ctx, ctx.params.docId, 'own')
    const body = (await ctx.body()) ?? {}
    const repo = repoName(String(body.repo ?? ''))
    if (!repo) throw new HttpError(400, L('请填写仓库，例如 owner/name 或 https://github.com/owner/name'))
    const dirRaw = String(body.dir ?? '').trim().replace(/^\/+|\/+$/g, '')
    const dir = dirRaw ? normalizePath(dirRaw) : ''
    if (dir === null) throw new HttpError(400, L('文件夹路径不对'))
    const own = await store.getUserGithub(u!.uid)
    if (!own) throw new HttpError(400, L('请先在头像菜单「我的连接」里连接 GitHub'))
    const api = gh(unseal(own.secret))
    const info = await api.repo(repo).catch(ghFail)
    if (!info.can_push) throw new HttpError(403, L('你的 GitHub 账号对 {0} 没有写权限', repo))
    const branch = String(body.branch ?? '').trim() || info.default_branch
    if (!/^[A-Za-z0-9._\/-]{1,200}$/.test(branch) || branch.includes('..')) throw new HttpError(400, L('分支名不对'))
    return withLock('gh:' + doc.id, async () => {
      const link: GithubLink = { repo, branch, dir, by: u!.uid, sha: null, base: {}, synced_at: null, pushed_at: new Date().toISOString(), conflicts: [] }
      await store.setDocumentGithub(doc.id, link)
      log('github linked', { docId: doc.id, repo })
      const pulled = await ghPull((await store.getDocument(doc.id))!, u!.uid).catch(ghFail)
      return { pulled, ...(await ghView((await store.getDocument(doc.id))!, u!.uid)) }
    })
  })
  on('POST', '/v1/docs/:docId/github/unlink', async (ctx) => {
    const { u, doc } = await onDoc(ctx, ctx.params.docId, 'own')
    await store.setDocumentGithub(doc.id, null)
    return ghView((await store.getDocument(doc.id))!, u!.uid)
  })
  const linked = (doc: DocumentRow) => {
    if (!doc.github) throw new HttpError(400, L('这个项目还没有连接 GitHub 仓库'))
    return doc
  }
  on('POST', '/v1/docs/:docId/github/pull', async (ctx) => {
    const { u, doc } = await onDoc(ctx, ctx.params.docId, 'edit')
    return withLock('gh:' + doc.id, async () => {
      const pulled = await ghPull(linked((await store.getDocument(doc.id))!), u!.uid).catch(ghFail)
      return { pulled, ...(await ghView((await store.getDocument(doc.id))!, u!.uid)) }
    })
  })
  on('POST', '/v1/docs/:docId/github/push', async (ctx) => {
    const { u, doc } = await onDoc(ctx, ctx.params.docId, 'edit')
    const body = (await ctx.body()) ?? {}
    return withLock('gh:' + doc.id, async () => {
      const pushed = await ghPush(linked((await store.getDocument(doc.id))!), u!, String(body.message ?? ''), ctx.lang).catch(ghFail)
      return { pushed, ...(await ghView((await store.getDocument(doc.id))!, u!.uid)) }
    })
  })
  /** Settle a conflicted file: keep what is here, or take GitHub's version. */
  on('POST', '/v1/docs/:docId/github/resolve', async (ctx) => {
    const { u, doc } = await onDoc(ctx, ctx.params.docId, 'edit')
    const body = (await ctx.body()) ?? {}
    const p = String(body.path ?? '')
    return withLock('gh:' + doc.id, async () => {
      const d = linked((await store.getDocument(doc.id))!)
      const link = d.github!
      if (!link.conflicts.some((c) => c.path === p)) throw new HttpError(404, L('这个文件没有冲突'))
      if (body.take === 'theirs' && link.base[p]) {
        const acct = await ghAccount(u!.uid, link)
        if (!acct) throw new HttpError(400, L('请先在头像菜单「我的连接」里连接 GitHub'))
        const bytes = await acct.api.blob(link.repo, link.base[p]).catch(ghFail)
        const text = asText(bytes)
        const room = (await readyRoom(d.id)).room
        const put = text === null ? await blobs.put(bytes) : null
        const sess = await newSession(d.id, 'system', u!.uid, null, 'gh:take:' + link.sha)
        try {
          room.applyAs(sess, (y) => {
            const e = fileByPath(y, p)
            if (e?.text && text !== null) applyEditsToYText(e.text, lineEdits(e.text.toString(), text))
            else if (e && put) e.map.set('blob', { ...put, mime: mimeOf(p) })
            else if (!e) text !== null ? createTextFile(y, p, text) : createBlobFile(y, p, { ...put!, mime: mimeOf(p) })
          })
          await room.flush()
        } finally {
          await revoke(room, [sess.id])
        }
      }
      await store.setDocumentGithub(d.id, { ...link, conflicts: link.conflicts.filter((c) => c.path !== p) })
      return ghView((await store.getDocument(d.id))!, u!.uid)
    })
  })

  /**
   * GitHub's version of a conflicted file (the blob the last pull brought) and the version both
   * sides changed it from, when that is known; null when it is not text.
   */
  const theirsText = async (link: GithubLink, uid: string, c: { path: string; base?: string }) => {
    if (!link.base[c.path]) return { theirs: null, from: null }
    const acct = await ghAccount(uid, link)
    if (!acct) throw new HttpError(400, L('请先在头像菜单「我的连接」里连接 GitHub'))
    const theirs = asText(await acct.api.blob(link.repo, link.base[c.path]).catch(ghFail))
    const from = c.base ? await acct.api.blob(link.repo, c.base).then(asText, () => null) : null
    return { theirs, from }
  }
  const bare = (l: string) => l.replace(/\r?\n$/, '')
  type Hunk = { aStart: number; aEnd: number; bStart: number; bEnd: number; who: 'both' | 'here' | 'github' }
  /**
   * The places where the file here (`a`) differs from GitHub's (`b`), and who changed each since
   * the version both started from (`from`): 'both', 'here' (not pushed yet) or 'github' (not taken
   * in: it was next to a change here). A place with as many lines on each side is split line by
   * line, so a change here next to one on GitHub stays apart. Without `from`, a place holding the
   * lines the pull listed counts as 'both', the others as 'here'.
   */
  const hunksOf = (a: string[], b: string[], conflictLines: number[], from: string | null): Hunk[] => {
    // the lines each side changed since `from` (a deletion counts for the line after it)
    const changed = (to: string[]) => {
      if (from === null) return null
      const lines = new Set<number>()
      for (const r of diffLines(splitLines(from), to)) for (let i = r.bStart; i < Math.max(r.bEnd, r.bStart + 1); i++) lines.add(i)
      return lines
    }
    const mine = changed(a)
    const gh = changed(b)
    const touched = (set: Set<number>, start: number, end: number) => {
      for (let i = start; i < Math.max(end, start + 1); i++) if (set.has(i)) return true
      return false
    }
    const whoOf = (r: Omit<Hunk, 'who'>): Hunk['who'] => {
      if (!mine || !gh) return conflictLines.some((l) => l - 1 >= r.aStart && l - 1 < Math.max(r.aEnd, r.aStart + 1)) ? 'both' : 'here'
      const h = touched(mine, r.aStart, r.aEnd)
      const g = touched(gh, r.bStart, r.bEnd)
      return h && g ? 'both' : g ? 'github' : 'here'
    }
    const out: Hunk[] = []
    for (const r of diffLines(a, b)) {
      const n = r.aEnd - r.aStart
      if (!mine || n < 2 || n !== r.bEnd - r.bStart) {
        out.push({ ...r, who: whoOf(r) })
        continue
      }
      let cur: Hunk | null = null
      for (let i = 0; i < n; i++) {
        const piece = { aStart: r.aStart + i, aEnd: r.aStart + i + 1, bStart: r.bStart + i, bEnd: r.bStart + i + 1 }
        const w = a[piece.aStart] === b[piece.bStart] ? null : whoOf(piece)
        if (cur && w === cur.who) {
          cur.aEnd++
          cur.bEnd++
          continue
        }
        if (cur) out.push(cur)
        cur = w ? { ...piece, who: w } : null
      }
      if (cur) out.push(cur)
    }
    return out
  }
  /** The places that differ, with their lines on each side and two lines around each. */
  const compareView = (p: string, here: string, theirs: string, conflictLines: number[], from: string | null) => {
    const a = splitLines(here)
    const b = splitLines(theirs)
    const hunks = hunksOf(a, b, conflictLines, from)
    return {
      path: p,
      text: true,
      hunks: hunks.slice(0, 300).map((r) => ({
        start: r.aStart + 1,
        github_start: r.bStart + 1,
        here: a.slice(r.aStart, r.aEnd).map(bare),
        github: b.slice(r.bStart, r.bEnd).map(bare),
        before: a.slice(Math.max(0, r.aStart - 2), r.aStart).map(bare),
        after: a.slice(r.aEnd, r.aEnd + 2).map(bare),
        who: r.who,
      })),
      more: Math.max(0, hunks.length - 300),
    }
  }

  /** A conflicted file here and on GitHub, side by side, before deciding. */
  on('GET', '/v1/docs/:docId/github/compare', async (ctx) => {
    const { u, doc } = await onDoc(ctx, ctx.params.docId, 'edit')
    const p = ctx.query.get('path') ?? ''
    const link = linked(doc).github!
    const c = link.conflicts.find((x) => x.path === p)
    if (!c) throw new HttpError(404, L('这个文件没有冲突'))
    const { theirs, from } = await theirsText(link, u!.uid, c)
    const here = fileByPath((await readyRoom(doc.id)).room.doc, p)?.text?.toString()
    if (theirs === null || here === undefined) return { path: p, text: false, hunks: [], more: 0 }
    return compareView(p, here, theirs, c.lines, from)
  })

  /** Take GitHub's lines for one region of a conflicted file (the file stays listed until settled). */
  on('POST', '/v1/docs/:docId/github/take', async (ctx) => {
    const { u, doc } = await onDoc(ctx, ctx.params.docId, 'edit')
    const body = (await ctx.body()) ?? {}
    const p = String(body.path ?? '')
    const want = { here: Array.isArray(body.here) ? body.here.map(String) : null, github: Array.isArray(body.github) ? body.github.map(String) : null }
    return withLock('gh:' + doc.id, async () => {
      const d = linked((await store.getDocument(doc.id))!)
      const link = d.github!
      const c = link.conflicts.find((x) => x.path === p)
      if (!c) throw new HttpError(404, L('这个文件没有冲突'))
      const { theirs, from } = await theirsText(link, u!.uid, c)
      const room = (await readyRoom(d.id)).room
      const here = fileByPath(room.doc, p)?.text?.toString()
      if (theirs === null || here === undefined || !want.here || !want.github) throw new HttpError(400, L('这个文件不能逐行对比'))
      const a = splitLines(here)
      const b = splitLines(theirs)
      const same = (x: string[], y: string[]) => x.length === y.length && x.every((line, i) => bare(line) === y[i])
      // the region the person saw: the same lines on both sides, the nearest to where it was
      const r = hunksOf(a, b, c.lines, from)
        .filter((x) => same(a.slice(x.aStart, x.aEnd), want.here!) && same(b.slice(x.bStart, x.bEnd), want.github!))
        .sort((x, y) => Math.abs(x.aStart + 1 - Number(body.start)) - Math.abs(y.aStart + 1 - Number(body.start)))[0]
      if (!r) throw new HttpError(409, L('这里已经改了，重新对比一下'))
      const next = [...a.slice(0, r.aStart), ...b.slice(r.bStart, r.bEnd), ...a.slice(r.aEnd)].join('')
      const sess = await newSession(d.id, 'system', u!.uid, null, `gh:take:${link.sha}:${p}:${r.aStart}`)
      try {
        room.applyAs(sess, (y) => {
          const e = fileByPath(y, p)
          if (e?.text) applyEditsToYText(e.text, lineEdits(e.text.toString(), next))
        })
        await room.flush()
      } finally {
        await revoke(room, [sess.id])
      }
      log('github take', { docId: d.id, path: p, line: r.aStart + 1 })
      return compareView(p, fileByPath(room.doc, p)?.text?.toString() ?? next, theirs, c.lines, from)
    })
  })

  /** A new project from a GitHub repository (or one folder of it), linked to it. */
  on('POST', '/v1/projects/github', async (ctx) => {
    const u = await user(ctx)
    const body = (await ctx.body()) ?? {}
    const repo = repoName(String(body.repo ?? ''))
    if (!repo) throw new HttpError(400, L('请填写仓库，例如 owner/name 或 https://github.com/owner/name'))
    const dirRaw = String(body.dir ?? '').trim().replace(/^\/+|\/+$/g, '')
    const dir = dirRaw ? normalizePath(dirRaw) : ''
    if (dir === null) throw new HttpError(400, L('文件夹路径不对'))
    const own = await store.getUserGithub(u.uid)
    if (!own) throw new HttpError(400, L('请先在头像菜单「我的连接」里连接 GitHub'))
    const api = gh(unseal(own.secret))
    const info = await api.repo(repo).catch(ghFail)
    const branch = String(body.branch ?? '').trim() || info.default_branch
    const head = await api.head(repo, branch).catch(ghFail)
    if (!head) throw new HttpError(400, L('这个分支还没有任何提交'))
    const link: GithubLink = { repo, branch, dir, by: u.uid, sha: head.sha, base: {}, synced_at: new Date().toISOString(), pushed_at: new Date().toISOString(), conflicts: [] }
    const remote = await remoteFiles(api, link, head.tree).catch(ghFail)
    if (!remote.size) throw new HttpError(400, L('这个仓库（文件夹）里没有文件'))
    const files: ProjectFiles = { texts: [], blobs: [], main: null, compiler: 'pdflatex', warnings: [] }
    let total = 0
    for (const [p, r] of remote) {
      total += r.size
      if (total > 300 * 1024 * 1024) throw new HttpError(413, L('仓库超过 300 MB'))
      const bytes = await api.blob(repo, r.sha).catch(ghFail)
      const text = isTextPath(p) ? asText(bytes) : null
      if (text !== null) files.texts.push({ path: p, text })
      else files.blobs.push({ path: p, bytes })
      link.base[p] = r.sha
    }
    const main = pickMain(files.texts)
    files.main = main?.path ?? null
    if (main) files.compiler = guessCompiler(main.text)
    const title = await freeTitle(u.uid, cleanName(String(body.title ?? '')) || repo.split('/')[1])
    const project = await store.createProject({ id: rid('p'), title, owner_id: u.uid })
    await store.addMember({ project_id: project.id, user_id: u.uid, role: 'owner', added_by: u.uid })
    const document = await createWorkspace(project, files, u.uid, null, title)
    await store.setDocumentGithub(document.id, link)
    log('github import', { docId: document.id, repo, files: remote.size })
    return { project: await store.getProject(project.id), document }
  })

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

  // ---- each person's own conversation with the paper's agent: only they see it (its changes are in the paper for all)
  on('GET', '/v1/docs/:docId/chat', async (ctx) => {
    const { doc, u } = await onDoc(ctx, ctx.params.docId, 'view')
    return { messages: await store.listChat(doc.id, u!.uid) }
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
    // long instructions are fine (reviewers' comments pasted in): up to 20,000 characters
    if (!text || text.length > 20_000) throw new HttpError(400, L('消息需要 1 到 {0} 个字符', '20000'))
    const mode: 'review' | 'direct' = body.mode === 'direct' ? 'direct' : 'review'
    // said while their own request is being worked on: it goes to that task, heard at its next step
    const parsed = body.command ? null : parseIntent(text)
    if (parsed?.kind === 'help' && !body.scope && !body.issue && !asksForHelp(text)) {
      const live = (await store.listTasks(doc.id)).find((t) => t.status === 'running' && t.kind === 'edit' && t.created_by === u.uid)
      if (live) return { messages: [await store.addChat({ id: rid('m'), doc_id: doc.id, owner: u.uid, role: 'user', user_id: u.uid, text, task_id: live.id })], steered: live.id }
    }
    const mine = await store.addChat({ id: rid('m'), doc_id: doc.id, owner: u.uid, role: 'user', user_id: u.uid, text, task_id: null })
    const say = (reply: LocalMsg, task_id: string | null = null) => store.addChat({ id: rid('m'), doc_id: doc.id, owner: u.uid, role: 'agent', user_id: null, text: String(reply), i18n: reply.toJSON(), task_id })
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
        const running = (await store.listTasks(doc.id)).find((t) => (t.status === 'running' || t.status === 'queued') && t.created_by === u.uid)
        if (!running) reply = await say(L('现在没有正在进行的任务。'))
        else {
          const t = await stopTask(running)
          const n = Number((t.progress as any)?.applied ?? 0)
          reply = await say(L('已停止这个任务（{0}）。停止前完成的 {1} 处保留在源稿里，之后的写入都会被服务端拒绝。要连这些也撤掉，跟我说“撤回”。', titleOf(t), n), t.id)
        }
      } else if (intent.kind === 'revert') {
        const t = (await store.listTasks(doc.id)).find((x) => x.created_by === u.uid && !x.reverted_at && (Number((x.report as any)?.applied ?? (x.progress as any)?.applied ?? 0) > 0 || x.status === 'running'))
        if (!t) reply = await say(L('没有可以撤回的任务。'))
        else {
          const r = await withLock('task:' + t.id, async () => {
            const stopped = paper(await stopTask(t))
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
      } else if (!asksForHelp(text)) {
        // decisions asked for in words: confirmed in the chat first, unless this person said to go ahead
        const decide = body.decide === 'auto' ? 'auto' : 'confirm'
        const t = await createModelTask(doc, u, 'edit', { instruction: text, mode, lang: ctx.lang, scope: scopeOf(room, body.scope), issue: issueOf(body.issue), decide }, text, pickOf(body))
        if (!t) reply = await say(L('还没有可用的模型：在头像菜单「我的连接」里加一把自己的 key，或者在你的电脑上启动 agent。在那之前我只能查找替换，例如“方法 → 分析框架”。'))
        else {
          const how = mode === 'review' ? L('改动会先作为提议标在源稿里，等你逐处审阅。') : L('改动会直接写进源稿，你可以随时停止或撤回。')
          reply = await say(L('好的，我请 {0} 来做。{1}{2}', modelLabel(t), how, whereText(t)), t.id)
        }
      } else if (await defaultChoice(doc, u)) {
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

  /** A plan of decisions in the chat: carry it out (as the person who confirms) or cancel it. */
  on('POST', '/v1/docs/:docId/plans/:messageId', async (ctx) => {
    const { u } = await onDoc(ctx, ctx.params.docId, 'edit')
    const body = (await ctx.body()) ?? {}
    return withLock('plan:' + ctx.params.messageId, async () => {
      const m = await store.getChat(ctx.params.messageId)
      if (!m || m.doc_id !== ctx.params.docId || !m.data?.plan || (m.owner && m.owner !== u!.uid)) throw new HttpError(404, L('没有找到这个计划'))
      if (m.data.plan.status !== 'waiting') throw new HttpError(409, L('这个计划已经处理过了'))
      if (body.action === 'cancel') {
        await store.setChatData(m.id, { ...m.data, plan: { ...m.data.plan, status: 'cancelled', by: u!.uid, by_name: u!.name } })
        return { message: await store.getChat(m.id) }
      }
      return { message: await runPlan(m, u!, ctx.lang) }
    })
  })

  // ---- what the agent keeps in mind for a person, in all their papers
  on('GET', '/v1/me/memory', async (ctx) => ({ memories: await store.listMemories((await user(ctx)).uid) }))
  on('POST', '/v1/me/memory', async (ctx) => {
    const u = await user(ctx)
    const text = String(((await ctx.body()) ?? {}).text ?? '').replace(/\s+/g, ' ').trim()
    if (!text || text.length > 300) throw new HttpError(400, L('需要 1 到 {0} 个字符', '300'))
    const have = await store.listMemories(u.uid)
    if (have.length >= 200) throw new HttpError(400, L('最多记住 {0} 条', '200'))
    if (!have.some((m) => sameText(m.text) === sameText(text))) await store.addMemory({ id: rid('mem'), user_id: u.uid, text, source: 'said', doc_id: null })
    return { memories: await store.listMemories(u.uid) }
  })
  on('POST', '/v1/me/memory/:id/delete', async (ctx) => {
    const u = await user(ctx)
    await store.deleteMemory(u.uid, ctx.params.id)
    return { memories: await store.listMemories(u.uid) }
  })

  on('POST', '/v1/tasks/:taskId/stop', async (ctx) => {
    const t = await taskOr404(ctx.params.taskId)
    // a person's own agent: only they stop it
    if (!t.doc_id) {
      if ((await user(ctx)).uid !== t.created_by) throw new HttpError(404, L('任务不存在'))
    } else await onDoc(ctx, t.doc_id, 'edit')
    return { task: await stopTask(t) }
  })

  on('POST', '/v1/tasks/:taskId/revert', async (ctx) => {
    const id = ctx.params.taskId
    const u = (await onDoc(ctx, paper(await taskOr404(id)).doc_id, 'edit')).u!
    return withLock('task:' + id, async () => {
      let t = paper(await taskOr404(id))
      if (t.reverted_at) return { task: t, report: t.revert_report, already: true }
      t = paper(await stopTask(t))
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
  /**
   * The PDF as if the pending proposals (all, or `ids`) were accepted: the text with them applied,
   * typeset from snapshots like any change, nothing written to the document. Proposals whose text
   * changed since are left out. Without a preview, `why` says why (no snapshots yet, a definition
   * near a change …).
   */
  on('POST', '/v1/docs/:docId/proposals/preview', async (ctx) => {
    const { doc } = await onDoc(ctx, ctx.params.docId, 'view')
    const { room } = await readyRoom(doc.id)
    const body = (await ctx.body()) ?? {}
    const only = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null
    const pending = (await store.listProposals(doc.id, { status: ['pending'] })).filter((p) => !only || only.has(p.id))
    const snap = snapshot(room.doc)
    const texts = new Map<string, string>()
    const cuts = new Map<string, Array<{ start: number; end: number; after: string }>>()
    let stale = 0
    for (const p of pending) {
      const pl = placeOf(room.doc, p, texts)
      const file = fileById(room.doc, p.file_id)
      if (pl.stale || pl.start === null || pl.end === null || !file) {
        stale++
        continue
      }
      cuts.set(file.path, [...(cuts.get(file.path) ?? []), { start: pl.start, end: pl.end, after: p.after }])
    }
    let applied = 0
    for (const t of snap.texts) {
      const list = (cuts.get(t.path) ?? []).sort((a, b) => b.start - a.start || b.end - a.end)
      let text = t.text
      let limit = Infinity
      for (const c of list) {
        // pieces that overlap one already applied (from the end backwards) are left out
        if (c.end > limit) continue
        text = text.slice(0, c.start) + c.after + text.slice(c.end)
        limit = c.start
        applied++
      }
      t.text = text
    }
    if (!applied) return { preview: null, why: 'nothing', applied, stale }
    const r = await tex.preview(doc.id, snap).catch(() => 'failed' as const)
    if (typeof r === 'string') return { preview: null, why: r, applied, stale }
    return { preview: previewView(doc.id, r), applied, stale }
  })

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
    const comment = String(body.comment ?? '').trim().slice(0, 20_000) || null
    return rejectProposal(u, p.id, comment, ctx.lang, comment ? pickOf(body) : null)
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

  /** The model sources this server has, this person's own (their computer, their keys), and the one this document uses. */
  on('GET', '/v1/docs/:docId/agent', async (ctx) => {
    const { doc, role, u } = await onDoc(ctx, ctx.params.docId, 'view')
    const tok = await store.agentTokenOf(u!.uid)
    const keys = await store.listUserKeys(u!.uid)
    const mine = {
      local: tok ? { online: localOnline(tok), host: tok.host, last_seen_at: tok.last_seen_at, sources: tok.sources, rescanning: false, can_rescan: canRescan.has(tok.id) } : null,
      keys: keys.map((k) => ({ id: k.id, provider: k.provider, name: PROVIDERS[k.provider].name + (k.label ? ' · ' + k.label : ''), vendor: keyVendor(k), last4: k.last4, models: k.models })),
    }
    const fresh = ctx.query.get('fresh') === '1'
    if (fresh && tok && mine.local?.online && canRescan.has(tok.id) && !rescanOf(tok.id)) rescans.set(tok.id, { id: rid('r'), at: Date.now(), sent: false })
    if (tok && mine.local) mine.local.rescanning = !!rescanOf(tok.id)
    const list = models ? await models.list(fresh) : []
    const cur = models ? await models.resolve(doc.agent_model ?? null).catch(() => null) : null
    return {
      sources: list.map(({ id, kind, name, vendor, available, detail, models: ms, efforts, checking }) => ({ id, kind, name, vendor, available, detail, models: ms, efforts, ...(checking ? { checking } : {}) })),
      chosen: doc.agent_model ?? null,
      effort: doc.agent_effort ?? '',
      current: cur ? { source: cur.source.id, name: cur.source.name, vendor: cur.source.vendor, model: cur.model } : null,
      can_change: role === 'owner',
      mine,
    }
  })

  // ---- worker
  on('POST', '/v1/tasks/:taskId/proposals', async (ctx) => {
    await agentTask(ctx, ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    return onTask(ctx.params.taskId, async () => {
      const t = paper(await taskOr404(ctx.params.taskId))
      if (t.status !== 'running' || t.epoch !== Number(body.task_epoch)) {
        return { denied: t.epoch !== Number(body.task_epoch) ? 'stale_epoch' : 'task_not_running' }
      }
      const { room } = await readyRoom(t.doc_id)
      return addEdits(t, room, Array.isArray(body.edits) ? body.edits : [], body.revises ? String(body.revises) : null)
    })
  })

  /** The agent's own words in the project chat (a model's reply, in the language it was asked in). */
  on('POST', '/v1/tasks/:taskId/say', async (ctx) => {
    const { t } = await agentTask(ctx, ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    const text = String(body.text ?? '').trim().slice(0, 6000)
    if (!text) throw new HttpError(400, L('消息需要 1 到 2000 个字符'))
    if (!t.doc_id) {
      const sent = Array.isArray(body.sent) ? body.sent.slice(0, 50).map((x: any) => ({ doc_id: String(x?.doc_id ?? ''), task_id: x?.task_id ? String(x.task_id) : null, error: x?.error ? String(x.error).slice(0, 300) : null })) : []
      return { message: await store.addHome({ id: rid('h'), user_id: t.created_by!, role: 'agent', text, task_id: t.id, data: sent.length ? { sent } : null }) }
    }
    return { message: await store.addChat({ id: rid('m'), doc_id: t.doc_id, owner: t.created_by, role: 'agent', user_id: null, text, task_id: t.id }) }
  })

  // ---- what the agent keeps in mind: the project's conversation, the person's preferences, decisions asked for in words
  const sameText = (s: string) => s.toLowerCase().replace(/[\s。.!！]+$/u, '').replace(/\s+/g, ' ').trim()
  /**
   * What the agent should know besides the files: this project's conversation (each request,
   * the agent's reply, and what became of its proposals, with people's notes), the requester's
   * preferences for all their papers, and the proposals still waiting.
   */
  /** what a task did, for the agent to read back: how it ended and what became of its proposals */
  const outcomeOf = (x: Task, ps: Proposal[]) => {
    const n = (st: string) => ps.filter((p) => p.status === st).length
    return {
      kind: x.kind,
      status: x.status,
      mode: (x.params.mode as string) ?? null,
      reverted: !!x.reverted_at,
      applied: Number((x.report as any)?.applied ?? 0),
      proposed: ps.length,
      accepted: n('accepted'),
      rejected: n('rejected'),
      pending: n('pending'),
      notes: ps
        .filter((p) => p.status === 'rejected' && p.comment)
        .slice(-12)
        .map((p) => ({ before: excerpt(p.before, 100), after: excerpt(p.after, 100), comment: excerpt(p.comment!, 400) })),
    }
  }
  /**
   * A person's conversation with a paper's agent, for the agent: each request, the agent's reply,
   * what became of its proposals (with people's notes). `self`: the task asking, whose own request is not history.
   */
  async function paperHistory(docId: string, owner: string | null, lang: string, self: Task | null) {
    const [chat, props, tasks] = await Promise.all([owner ? store.listChat(docId, owner, 400) : [], store.listProposals(docId), store.listTasks(docId)])
    const byTask = new Map<string, Proposal[]>()
    for (const p of props) byTask.set(p.task_id, [...(byTask.get(p.task_id) ?? []), p])
    const taskById = new Map(tasks.map((x) => [x.id, x]))
    let ask = -1
    if (self)
      for (let i = chat.length - 1; i >= 0; i--)
        if (chat[i].role === 'user' && chat[i].user_id === self.created_by && chat[i].text.trim() === String(self.params.instruction ?? self.params.comment ?? '').trim()) {
          ask = i
          break
        }
    const kept = chat.filter((m, i) => i !== ask && (!self || m.task_id !== self.id))
    // a task's outcome goes with its last message
    const last = new Map<string, number>()
    kept.forEach((m, i) => m.task_id && last.set(m.task_id, i))
    const card = (p: DecisionPlan) =>
      p.status === 'waiting' ? ' [a card of these decisions, waiting for someone to confirm]' : p.status === 'cancelled' ? ' [a card of these decisions: cancelled, nothing decided]' : ` [a card of these decisions: confirmed; ${p.result?.accepted ?? 0} accepted, ${p.result?.rejected ?? 0} rejected${p.result?.failed ? `, ${p.result.failed} failed` : ''}]`
    // of a task's messages only its last (the reply) is kept; "I asked Claude Code to do it" adds nothing
    const history = kept.flatMap<object>((m, i) => {
      if (m.role === 'user') return [{ at: m.created_at, who: 'person' as const, name: m.user_name ?? '', text: m.text }]
      if (m.task_id && last.get(m.task_id) !== i) return []
      const text = (m.i18n ? render(m.i18n, lang) : m.text) + (m.data?.plan ? card(m.data.plan) : '')
      const x = m.task_id && last.get(m.task_id) === i ? taskById.get(m.task_id) : undefined
      return [{ at: m.created_at, who: 'agent' as const, text, task: x ? outcomeOf(x, byTask.get(x.id) ?? []) : null }]
    })
    return { history, props, taskById }
  }

  on('GET', '/v1/tasks/:taskId/context', async (ctx) => {
    const t = paper((await agentTask(ctx, ctx.params.taskId)).t)
    const lang = String(t.params.lang ?? 'en')
    const [{ history, props, taskById }, memories] = await Promise.all([paperHistory(t.doc_id, t.created_by, lang, t), t.created_by ? store.listMemories(t.created_by) : []])
    const { room } = await readyRoom(t.doc_id)
    const texts = new Map<string, string>()
    const waiting = props.filter((p) => p.status === 'pending')
    // proposals co-authors' requests made: the agent says whose they are
    const names = new Map<string, string>()
    for (const p of waiting) {
      const by = taskById.get(p.task_id)?.created_by
      if (by && by !== t.created_by && !names.has(by)) names.set(by, (await store.getUser(by))?.name ?? '')
    }
    const pending = waiting.slice(0, 400).map((p) => {
      const pl = placeOf(room.doc, p, texts)
      const by = taskById.get(p.task_id)?.created_by
      return { id: p.id, path: p.path, line: pl.line, before: p.before, after: p.after, why: p.why, task: taskById.get(p.task_id)?.title ?? '', stale: pl.stale, by: by && by !== t.created_by ? (names.get(by) ?? '') : '' }
    })
    return { history, preferences: memories.map((m) => m.text), pending, pending_total: waiting.length }
  })

  /** Preferences the agent learned from what the requester said: kept for all their papers. */
  on('POST', '/v1/tasks/:taskId/remember', async (ctx) => {
    const { t } = await agentTask(ctx, ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    const uid = t.created_by
    if (!uid) return { added: [] }
    const have = await store.listMemories(uid)
    const seen = new Set(have.map((m) => sameText(m.text)))
    const added = []
    for (const raw of (Array.isArray(body.items) ? body.items : []).slice(0, 10)) {
      const text = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
      if (!text || seen.has(sameText(text)) || have.length + added.length >= 200) continue
      seen.add(sameText(text))
      added.push(await store.addMemory({ id: rid('mem'), user_id: uid, text, source: 'learned', doc_id: t.doc_id }))
    }
    if (added.length) log('memory learned', { uid, n: added.length })
    return { added }
  })

  // ---- long work: the worker's heartbeat, where the task stands, and what its requester says meanwhile
  /** The worker is still at it (a task without word for a while is taken over); says whether it still runs. */
  on('POST', '/v1/tasks/:taskId/beat', async (ctx) => {
    const { t } = await agentTask(ctx, ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    if (t.status !== 'running') return { status: t.status }
    if (body.task_epoch !== undefined && Number(body.task_epoch) !== t.epoch) return { status: 'taken' }
    return { status: (await store.beatTask(t.id))?.status ?? t.status }
  })
  /** Where a long task stands (its steps, its draft), to go on from if its worker stops. */
  on('POST', '/v1/tasks/:taskId/state', async (ctx) => {
    const { t } = await agentTask(ctx, ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    if (t.status !== 'running' || Number(body.task_epoch) !== t.epoch) return { ok: false }
    const state = body.state && typeof body.state === 'object' && !Array.isArray(body.state) ? body.state : {}
    await store.updateTask(t.id, { state: { ...state, heard: (t.state as any)?.heard ?? [] } })
    return { ok: true }
  })
  /** what the requester said to a task while it worked */
  async function saidTo(t: Task) {
    if (!t.created_by) return []
    const all = t.doc_id ? await store.listChat(t.doc_id, t.created_by, 400) : await store.listHome(t.created_by, 400)
    return all.filter((m) => m.role === 'user' && m.task_id === t.id).map((m) => ({ id: m.id, text: m.text, at: m.created_at }))
  }
  /** What the requester said that the task has not heard yet; heard from now on. */
  on('GET', '/v1/tasks/:taskId/inbox', async (ctx) => {
    const { t } = await agentTask(ctx, ctx.params.taskId)
    const heard = new Set<string>(((t.state as any)?.heard ?? []) as string[])
    const fresh = (await saidTo(t)).filter((m) => !heard.has(m.id))
    if (fresh.length) await store.updateTask(t.id, { state: { ...(t.state ?? {}), heard: [...heard, ...fresh.map((m) => m.id)] } })
    return { messages: fresh }
  })
  /** Said while a task worked but too late for it: a task of its own, with the same model. */
  async function followUp(t: Task) {
    if (!t.created_by || (t.kind !== 'edit' && t.kind !== 'home')) return
    const heard = new Set<string>(((t.state as any)?.heard ?? []) as string[])
    const late = (await saidTo(t)).filter((m) => !heard.has(m.id))
    if (!late.length) return
    const who = await store.getUser(t.created_by)
    const u: UserCtx = { uid: t.created_by, name: who?.name ?? String(t.params.user_name ?? ''), sid: null }
    const doc = t.doc_id ? await store.getDocument(t.doc_id) : null
    if (t.doc_id && !doc) return
    const text = late.map((m) => m.text).join('\n\n')
    const params = { instruction: text, mode: t.params.mode === 'direct' ? 'direct' : 'review', lang: t.params.lang ?? 'en', decide: t.params.decide === 'auto' ? 'auto' : 'confirm' }
    const kind = t.doc_id ? 'edit' : 'home'
    const next =
      (await createModelTask(doc, u, kind, params, text, { choice: choiceOf(t.params), effort: (t.params.effort as string) || null }).catch(() => null)) ??
      (await createModelTask(doc, u, kind, params, text).catch(() => null))
    if (!next) return
    const msg = L('你在我做的时候说的话，那个任务来不及用上，我另起一个接着做。')
    if (t.doc_id) await store.addChat({ id: rid('m'), doc_id: t.doc_id, owner: t.created_by, role: 'agent', user_id: null, text: String(msg), i18n: msg.toJSON(), task_id: next.id })
    else await store.addHome({ id: rid('h'), user_id: t.created_by, role: 'agent', text: String(msg), i18n: msg.toJSON(), task_id: next.id })
  }

  // ---- a person's own agent: one conversation for all their papers
  /** the papers' names, for links */
  async function paperNames(docIds: Array<string | null>) {
    const out = new Map<string, { title: string; project_id: string }>()
    for (const id of new Set(docIds.filter((x): x is string => !!x))) {
      const d = await store.getDocument(id)
      const p = d && (await store.getProject(d.project_id))
      if (d && p) out.set(id, { title: (await store.listDocuments(p.id)).length > 1 ? `${p.title} / ${d.title}` : p.title, project_id: p.id })
    }
    return out
  }
  on('GET', '/v1/home', async (ctx) => {
    const u = await user(ctx)
    const [messages, tasks] = await Promise.all([store.listHome(u.uid, 200), store.listTasksByUser(u.uid, { limit: 300 })])
    const sent = new Set(messages.flatMap((m) => (m.data?.sent ?? []).map((x) => x.task_id).filter(Boolean)))
    const shown = [...tasks.filter((t) => t.doc_id === null).slice(0, 20), ...tasks.filter((t) => sent.has(t.id))]
    const names = await paperNames(shown.map((t) => t.doc_id))
    const views = []
    for (const t of shown) {
      const ps = t.doc_id ? await store.listProposals(t.doc_id, { taskId: t.id }) : []
      const n = (st: string) => ps.filter((p) => p.status === st).length
      views.push({ ...taskView(t), paper: t.doc_id ? (names.get(t.doc_id) ?? null) : null, review: ps.length ? { pending: n('pending'), accepted: n('accepted'), rejected: n('rejected') } : null })
    }
    return { messages, tasks: views }
  })
  /** A request to the person's own agent; said while it works on one, it goes to that one. */
  on('POST', '/v1/home/chat', async (ctx) => {
    const u = await user(ctx)
    const body = (await ctx.body()) ?? {}
    const text = String(body.text ?? '').trim()
    if (!text || text.length > 20_000) throw new HttpError(400, L('消息需要 1 到 {0} 个字符', '20000'))
    const live = (await store.listTasksByUser(u.uid, { limit: 50 })).find((t) => t.doc_id === null && (t.status === 'running' || t.status === 'queued'))
    const say = (reply: LocalMsg, task_id: string | null = null) => store.addHome({ id: rid('h'), user_id: u.uid, role: 'agent', text: String(reply), i18n: reply.toJSON(), task_id })
    if (body.command === 'stop' || parseIntent(text).kind === 'stop') {
      const mine = await store.addHome({ id: rid('h'), user_id: u.uid, role: 'user', text, task_id: null })
      if (!live) return { messages: [mine, await say(L('现在没有正在进行的任务。'))] }
      await stopTask(live)
      return { messages: [mine, await say(L('已停止。它已经交给各篇论文的请求不受影响，在那篇论文里可以单独停止。'), live.id)] }
    }
    if (live?.status === 'running') return { messages: [await store.addHome({ id: rid('h'), user_id: u.uid, role: 'user', text, task_id: live.id })], steered: live.id }
    const mine = await store.addHome({ id: rid('h'), user_id: u.uid, role: 'user', text, task_id: null })
    let reply
    try {
      const t = await createModelTask(null, u, 'home', { instruction: text, lang: ctx.lang }, text, pickOf(body))
      reply = t
        ? await say(L('好的，我请 {0} 来做。{1}{2}', modelLabel(t), L('它能看你所有的论文；要改的交给各篇论文去做，改动都会作为提议，等你在那篇论文里审阅。'), whereText(t)), t.id)
        : await say(L('还没有可用的模型：在头像菜单「我的连接」里加一把自己的 key，或者在你的电脑上启动 agent。在那之前我只能查找替换，例如“方法 → 分析框架”。'))
    } catch (err) {
      reply = await say(L('没有执行：{0}', err instanceof HttpError && err.msg ? err.msg : String((err as Error)?.message ?? err)))
    }
    return { messages: [mine, reply] }
  })

  /**
   * What happened since the person was last here, in all their papers: what the agent finished,
   * what waits for them, what co-authors did, what it learned. Counted, not written by a model.
   */
  on('GET', '/v1/me/briefing', async (ctx) => {
    const u = await user(ctx)
    const asked = Date.parse(ctx.query.get('since') ?? '')
    const since = new Date(Number.isFinite(asked) ? Math.max(asked, Date.now() - 60 * 86400_000) : Date.now() - 7 * 86400_000).toISOString()
    const [projects, mine, memories] = await Promise.all([store.listProjects(u.uid), store.listTasksByUser(u.uid, { since }), store.listMemories(u.uid)])
    const papers = []
    for (const p of projects.slice(0, 100)) {
      for (const d of (await store.listDocuments(p.id)).filter((x) => x.state === 'ready')) {
        const [props, asked, hist] = await Promise.all([store.listProposals(d.id), store.listTasks(d.id), store.history(d.id, 200)])
        const done = mine.filter((t) => t.doc_id === d.id && TERMINAL.includes(t.status) && t.status !== 'cancelled')
        const others = new Map<string, { name: string; edits: number; asked: number }>()
        const other = (name: string) => others.get(name) ?? (others.set(name, { name, edits: 0, asked: 0 }), others.get(name)!)
        for (const h of hist) if (h.kind === 'human' && h.last_at > since && h.user_name && h.user_name !== u.name) other(h.user_name).edits++
        for (const t of asked) if (t.created_at > since && t.created_by && t.created_by !== u.uid) other(String(t.params.user_name ?? '') || (await store.getUser(t.created_by))?.name || '').asked++
        const canDecide = p.role === 'owner' || p.role === 'editor'
        const item = {
          doc_id: d.id,
          project_id: p.id,
          title: p.title,
          /** proposals waiting for a decision */
          waiting: canDecide ? props.filter((x) => x.status === 'pending').length : 0,
          /** the agent's work for this person, finished since */
          finished: done.filter((t) => t.status === 'completed' || t.status === 'partial').length,
          failed: done.filter((t) => t.status === 'failed').length,
          /** co-authors: their edits and requests since */
          others: [...others.values()],
          /** this person's agent's proposals that co-authors decided on since */
          decided_by_others: props.filter((x) => x.decided_at && x.decided_at > since && x.decided_by && x.decided_by !== u.uid && mine.some((t) => t.id === x.task_id)).length,
        }
        if (item.waiting || item.finished || item.failed || item.others.length || item.decided_by_others) papers.push(item)
      }
    }
    return {
      since,
      papers,
      learned: memories.filter((m) => m.source === 'learned' && m.created_at > since).map((m) => m.text),
      home: mine.filter((t) => t.doc_id === null && t.status === 'completed').length,
    }
  })

  // ---- the person's own agent at work: their papers, read as they may; requests handed to them
  async function homeTask(ctx: Ctx) {
    const { t } = await agentTask(ctx, ctx.params.taskId)
    if (t.doc_id || !t.created_by) throw new HttpError(404, L('任务不存在'))
    return t as Task & { created_by: string }
  }
  const paperFor = async (uid: string, docId: string, need: Need) => {
    const doc = await docOr404(docId)
    return { doc, role: await projectAccess({ uid, name: '', sid: null }, doc.project_id, need) }
  }
  /** The person's papers, their conversation with their own agent, and their preferences. */
  on('GET', '/v1/tasks/:taskId/home', async (ctx) => {
    const t = await homeTask(ctx)
    const lang = String(t.params.lang ?? 'en')
    const [projects, memories, home, tasks] = await Promise.all([store.listProjects(t.created_by), store.listMemories(t.created_by), store.listHome(t.created_by, 200), store.listTasksByUser(t.created_by, { limit: 300 })])
    const papers = []
    for (const p of projects.slice(0, 100)) {
      const docs = (await store.listDocuments(p.id)).filter((x) => x.state === 'ready')
      for (const d of docs) {
        const [chat, waiting] = await Promise.all([store.listChat(d.id, t.created_by, 40), store.listProposals(d.id, { status: ['pending'] })])
        const ask = [...chat].reverse().find((m) => m.role === 'user')
        papers.push({
          id: d.id,
          title: docs.length > 1 ? `${p.title} / ${d.title}` : p.title,
          role: p.role,
          owner: p.owner_name,
          updated_at: p.updated_at,
          pending: waiting.length,
          last: ask ? { text: excerpt(ask.text, 160), at: ask.created_at } : null,
        })
      }
    }
    // the conversation before this request; each reply with what became of the requests it handed on
    let ask = -1
    for (let i = home.length - 1; i >= 0; i--)
      if (home[i].role === 'user' && !home[i].task_id && home[i].text.trim() === String(t.params.instruction ?? '').trim()) {
        ask = i
        break
      }
    const kept = home.filter((m, i) => i !== ask && m.task_id !== t.id)
    const last = new Map<string, number>()
    kept.forEach((m, i) => m.task_id && last.set(m.task_id, i))
    const byId = new Map(tasks.map((x) => [x.id, x]))
    const names = await paperNames(kept.flatMap((m) => (m.data?.sent ?? []).map((x) => x.doc_id)))
    const history = []
    for (const [i, m] of kept.entries()) {
      if (m.role === 'user') {
        history.push({ at: m.created_at, who: 'person' as const, text: m.text })
        continue
      }
      if (m.task_id && last.get(m.task_id) !== i) continue
      const sent = []
      for (const x of m.data?.sent ?? []) {
        const sub = x.task_id ? byId.get(x.task_id) : undefined
        sent.push({ paper: names.get(x.doc_id)?.title ?? x.doc_id, error: x.error ?? null, task: sub && sub.doc_id ? outcomeOf(sub, await store.listProposals(sub.doc_id, { taskId: sub.id })) : null })
      }
      history.push({ at: m.created_at, who: 'agent' as const, text: m.i18n ? render(m.i18n, lang) : m.text, sent })
    }
    return { papers, history, preferences: memories.map((m) => m.text) }
  })
  /** The text files of a paper the person may read. */
  on('GET', '/v1/tasks/:taskId/papers/:docId/files', async (ctx) => {
    const t = await homeTask(ctx)
    await paperFor(t.created_by, ctx.params.docId, 'view')
    const { room } = await readyRoom(ctx.params.docId)
    return {
      main: mainFile(room.doc)?.path ?? null,
      files: listFiles(room.doc)
        .filter((f) => f.kind === 'text')
        .map((f) => ({ ...f, text: fileById(room.doc, f.id)!.text!.toString() })),
    }
  })
  /** The person's conversation with a paper's agent, for their own agent to read. */
  on('GET', '/v1/tasks/:taskId/papers/:docId/history', async (ctx) => {
    const t = await homeTask(ctx)
    await paperFor(t.created_by, ctx.params.docId, 'view')
    const { history, props } = await paperHistory(ctx.params.docId, t.created_by, String(t.params.lang ?? 'en'), null)
    return { history, pending: props.filter((p) => p.status === 'pending').length }
  })
  /**
   * Requests the person's own agent hands to papers (only ones they may edit): each a request
   * in that paper's conversation, done there by its agent, its changes proposals to review.
   */
  on('POST', '/v1/tasks/:taskId/dispatch', async (ctx) => {
    const t = await homeTask(ctx)
    const body = (await ctx.body()) ?? {}
    if (t.status !== 'running' || Number(body.task_epoch) !== t.epoch) return { denied: t.status !== 'running' ? 'task_not_running' : 'stale_epoch' }
    const who = await store.getUser(t.created_by)
    const u: UserCtx = { uid: t.created_by, name: who?.name ?? String(t.params.user_name ?? ''), sid: null }
    const lang = String(t.params.lang ?? 'en')
    const sent = []
    for (const r of (Array.isArray(body.requests) ? body.requests : []).slice(0, 30)) {
      const docId = String(r?.doc_id ?? '')
      const text = String(r?.text ?? '').trim().slice(0, 20_000)
      try {
        if (!text) throw new HttpError(400, L('消息需要 1 到 {0} 个字符', '20000'))
        const { doc } = await paperFor(u.uid, docId, 'edit')
        if (doc.state !== 'ready') throw new HttpError(409, L('项目正在导入'))
        const params = { instruction: text, mode: 'review', lang, decide: 'confirm', parent: t.id }
        const task =
          (await createModelTask(doc, u, 'edit', params, text, { choice: choiceOf(t.params), effort: (t.params.effort as string) || null }).catch(() => null)) ??
          (await createModelTask(doc, u, 'edit', params, text))
        if (!task) throw new HttpError(400, L('还没有可用的模型：在头像菜单「我的连接」里加一把自己的 key，或者在你的电脑上启动 agent。在那之前我只能查找替换，例如“方法 → 分析框架”。'))
        await store.addChat({ id: rid('m'), doc_id: doc.id, owner: u.uid, role: 'user', user_id: u.uid, text, task_id: null, data: { from_home: t.id } })
        const ack = L('好的，我请 {0} 来做。{1}{2}', modelLabel(task), L('改动会先作为提议标在源稿里，等你逐处审阅。'), whereText(task))
        await store.addChat({ id: rid('m'), doc_id: doc.id, owner: u.uid, role: 'agent', user_id: null, text: String(ack), i18n: ack.toJSON(), task_id: task.id })
        sent.push({ doc_id: doc.id, task_id: task.id, error: null })
      } catch (err) {
        sent.push({ doc_id: docId, task_id: null, error: err instanceof HttpError && err.msg ? render(err.msg, lang) : String((err as Error)?.message ?? err) })
      }
    }
    return { sent }
  })

  // ---- the agent tries its draft before it proposes anything
  /** the pages of each task's last try, for reading one of them (kept an hour) */
  const tries = new Map<string, { pages: string[]; at: number }>()
  const pagesInLog = (log: string) => Number(/Output written on .*?\((\d+) pages?/s.exec(log)?.[1] ?? 0) || null
  /** what is on a page, in a few lines: how it starts and ends, headings, captions */
  const layoutOf = (text: string, i: number, lineCounts: number[]) => {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
    const sorted = [...lineCounts].sort((a, b) => a - b)
    const typical = sorted[Math.floor(sorted.length / 2)] || lines.length || 1
    return {
      page: i + 1,
      starts: excerpt(lines.slice(0, 2).join(' '), 120),
      ends: excerpt(lines.slice(-2).join(' '), 120),
      headings: lines.filter((l) => /^(\d+(\.\d+)*|[A-Z](\.\d+)*)\.?\s+\p{Lu}/u.test(l) && l.length < 90).slice(0, 8),
      captions: lines.filter((l) => /^(Figure|Fig\.|Table|Algorithm|Listing|图|表|Abbildung|Tabelle)\s*\d+[.:：]?/i.test(l)).map((l) => excerpt(l, 90)).slice(0, 8),
      /** lines on this page against a typical page: how full it is */
      fill: Math.round((lines.length / typical) * 100) / 100,
    }
  }
  const issueView = (x: { file: string | null; line: number | null; message: string }) => ({ file: x.file, line: x.line, message: excerpt(x.message, 240) })

  /**
   * The agent's draft, typeset: the project with its edits applied to a copy (nobody's text
   * changes), compiled on its own (no fast-preview session kept). Back come the pages, errors,
   * overfull lines, other warnings, and what is on each page.
   */
  on('POST', '/v1/tasks/:taskId/try', async (ctx) => {
    const t = paper((await agentTask(ctx, ctx.params.taskId)).t)
    if (t.status !== 'running') throw new HttpError(409, 'task_not_running')
    const body = (await ctx.body()) ?? {}
    const { room } = await readyRoom(t.doc_id)
    const snap = snapshot(room.doc)
    const skipped: Array<{ path: string; find: string; reason: string }> = []
    let applied = 0
    for (const e of (Array.isArray(body.edits) ? body.edits : []).slice(0, 300)) {
      const p = String(e?.path ?? '')
      const find = String(e?.find ?? '')
      const f = snap.texts.find((x) => x.path === p)
      const hit = f && find ? locateText(f.text, find) : ({ error: 'not_found' } as const)
      if (!f || 'error' in hit) {
        skipped.push({ path: p, find: excerpt(find, 80), reason: !f ? 'no such file' : 'error' in hit ? hit.error : '' })
        continue
      }
      f.text = f.text.slice(0, hit.at) + String(e?.replace ?? '') + f.text.slice(hit.at + hit.match.length)
      applied++
    }
    for (const n of (Array.isArray(body.files) ? body.files : []).slice(0, 20)) {
      const p = normalizePath(String(n?.path ?? ''))
      if (p && isTextPath(p) && !snap.texts.some((x) => x.path === p)) snap.texts.push({ path: p, text: String(n?.content ?? '') })
    }
    const r = await tex.compile(`${t.doc_id}.agent`, snap, blobs, { fast: false })
    const texts = r.pdf ? await tex.pageTexts(r.pdf).catch(() => null) : null
    const now = Date.now()
    for (const [k, v] of tries) if (now - v.at > 3600_000) tries.delete(k)
    if (texts) tries.set(t.id, { pages: texts, at: now })
    const counts = (texts ?? []).map((x) => x.split('\n').filter((l) => l.trim()).length)
    return {
      ok: r.ok,
      ms: r.ms,
      applied,
      skipped,
      pages: texts?.length ?? pagesInLog(r.log),
      errors: r.issues.filter((x) => x.level === 'error').slice(0, 20).map(issueView),
      overfull: r.issues.filter((x) => x.level === 'badbox' && /^Overfull/.test(x.message)).slice(0, 40).map(issueView),
      warnings: r.issues.filter((x) => x.level === 'warning').slice(0, 20).map(issueView),
      layout: texts ? texts.map((x, i) => layoutOf(x, i, counts)) : null,
    }
  })
  /** One page of the task's last try, as text. */
  on('GET', '/v1/tasks/:taskId/try/pages/:n', async (ctx) => {
    const { t } = await agentTask(ctx, ctx.params.taskId)
    const got = tries.get(t.id)
    const n = Number(ctx.params.n)
    if (!got || !(n >= 1 && n <= got.pages.length)) throw new HttpError(404, 'no such page in the last try')
    return { page: n, pages: got.pages.length, text: got.pages[n - 1].slice(0, 20_000) }
  })

  /** Carry out a plan of decisions as `u`: each proposal accepted or rejected (a comment is kept as a note). */
  async function runPlan(m: ChatMessage, u: UserCtx, lang: string) {
    const plan = m.data!.plan!
    let accepted = 0
    let rejected = 0
    let failed = 0
    for (const it of plan.items)
      for (const id of it.ids) {
        try {
          if (it.action === 'accept') await acceptProposal(u.uid, id)
          else await rejectProposal(u, id, it.comment, lang, null, false)
          it.action === 'accept' ? accepted++ : rejected++
        } catch {
          failed++
        }
      }
    await store.setChatData(m.id, { ...m.data, plan: { ...plan, status: 'done', by: u.uid, by_name: u.name, result: { accepted, rejected, failed } } })
    log('plan done', { docId: m.doc_id, accepted, rejected, failed })
    return (await store.getChat(m.id))!
  }

  /**
   * Decisions the requester asked for in words ("accept all the dash changes"), picked out by the
   * agent: a card in the chat to confirm, or carried out at once if they said to go ahead.
   */
  on('POST', '/v1/tasks/:taskId/plan', async (ctx) => {
    const t = paper((await agentTask(ctx, ctx.params.taskId)).t)
    const body = (await ctx.body()) ?? {}
    const pending = new Set((await store.listProposals(t.doc_id)).filter((p) => p.status === 'pending').map((p) => p.id))
    const used = new Set<string>()
    const items: DecisionPlan['items'] = []
    for (const x of (Array.isArray(body.items) ? body.items : []).slice(0, 50)) {
      const action = x?.action === 'accept' || x?.action === 'reject' ? x.action : null
      const ids = (Array.isArray(x?.ids) ? x.ids : []).map(String).filter((id: string) => pending.has(id) && !used.has(id) && !!used.add(id))
      const comment = action === 'reject' && typeof x?.comment === 'string' && x.comment.trim() ? x.comment.trim().slice(0, 2000) : null
      if (action && ids.length) items.push({ ids, action, comment })
    }
    if (!items.length) return { message: null }
    const text = String(body.text ?? '').trim().slice(0, 6000)
    const fallback = L('按你说的，这些提议这样处理：')
    let message = await store.addChat({ id: rid('m'), doc_id: t.doc_id, owner: t.created_by, role: 'agent', user_id: null, text: text || String(fallback), i18n: text ? null : fallback.toJSON(), task_id: t.id, data: { plan: { items, status: 'waiting', for: t.created_by ?? '' } } })
    const by = t.created_by
    if (t.params.decide === 'auto' && by) message = await withLock('plan:' + message.id, () => runPlan(message, { uid: by, name: String(t.params.user_name ?? ''), sid: null }, String(t.params.lang ?? 'en')))
    return { message }
  })

  on('POST', '/v1/worker/claim', async (ctx) => {
    const a = await agentOf(ctx)
    if (!a.global) await store.seenAgentToken(a.tokenId, {})
    return { task: await store.claimTask(a.global ? { local: false, staleMs } : { local: true, userId: a.uid, staleMs }), ...(a.global ? {} : takeRescan(a.tokenId)) }
  })

  /** A person's agent checks in: which computer, and which models it has there. */
  on('POST', '/v1/agent/heartbeat', async (ctx) => {
    const a = await agentOf(ctx)
    if (a.global) throw new HttpError(400, 'the server worker does not check in')
    const body = (await ctx.body()) ?? {}
    const sources = (Array.isArray(body.sources) ? body.sources : []).slice(0, 10).map((s: any) => ({
      id: String(s?.id ?? '').slice(0, 40),
      kind: s?.kind === 'local' ? 'local' : 'agent',
      name: String(s?.name ?? '').slice(0, 60),
      vendor: String(s?.vendor ?? '').slice(0, 60),
      available: !!s?.available,
      detail: String(s?.detail ?? '').slice(0, 200),
      efforts: (Array.isArray(s?.efforts) ? s.efforts : []).map(String).slice(0, 10),
      ...(s?.checking === true ? { checking: true } : {}),
      models: (Array.isArray(s?.models) ? s.models : []).slice(0, 40).map((m: any) => ({
        id: String(m?.id ?? '').slice(0, 120),
        name: String(m?.name ?? '').slice(0, 80),
        ...(Array.isArray(m?.efforts) ? { efforts: m.efforts.map(String).slice(0, 10) } : {}),
        ...(typeof m?.available === 'boolean' ? { available: m.available } : {}),
        ...(m?.detail ? { detail: String(m.detail).slice(0, 200) } : {}),
        // "needs Claude Code 2.1.280 or newer", not "this account can't"
        ...(typeof m?.needs === 'string' && /^\d+(\.\d+){0,3}$/.test(m.needs) ? { needs: m.needs } : {}),
      })),
    }))
    await store.seenAgentToken(a.tokenId, { host: String(body.host ?? '').slice(0, 80) || null, sources })
    if (body.can_rescan === true) canRescan.add(a.tokenId)
    if (typeof body.rescanned === 'string' && rescanOf(a.tokenId)?.id === body.rescanned) rescans.delete(a.tokenId)
    return { ok: true, ...takeRescan(a.tokenId) }
  })

  /** The key for a task that uses a person's own key: only to the server's worker, only while it runs. */
  on('GET', '/v1/tasks/:taskId/credential', async (ctx) => {
    const { a, t } = await agentTask(ctx, ctx.params.taskId)
    if (!a.global || t.params.source !== 'key' || t.status !== 'running') throw new HttpError(403, 'no credential for this task')
    const k = await store.getUserKey(String(t.params.key_id ?? ''))
    if (!k || k.user_id !== t.created_by) throw new HttpError(404, L('这把 key 已经删除了'))
    return { provider: k.provider, apiKey: unseal(k.secret), baseUrl: k.base_url }
  })

  on('POST', '/v1/tasks/:taskId/ops', async (ctx) => {
    await agentTask(ctx, ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    const opId = String(body.op_id ?? '')
    if (!opId) throw new HttpError(400, 'op_id required')
    return onTask(ctx.params.taskId, async () => {
      const t = paper(await taskOr404(ctx.params.taskId))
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
    const t = paper((await agentTask(ctx, ctx.params.taskId)).t)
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
    const { t } = await agentTask(ctx, ctx.params.taskId)
    const body = (await ctx.body()) ?? {}
    const patch: Parameters<Store['updateTask']>[1] = {}
    if (body.progress) patch.progress = body.progress
    if (body.report) patch.report = body.report
    const status = body.status as TaskStatus | undefined
    if (status && t.status !== 'cancelled' && TERMINAL.includes(status)) patch.status = status
    const task = await store.updateTask(t.id, patch)
    if (task && patch.status && patch.status !== 'cancelled') await followUp(task).catch((err) => log('follow-up failed', { task: t.id, err: String(err?.message ?? err) }))
    return { task: task && taskView(task) }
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
    let rel: string
    try {
      rel = decodeURIComponent(requestUrl(req).pathname)
    } catch {
      res.writeHead(400).end() // a path that is not valid percent-encoding
      return
    }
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

  // Nothing a request does may stop the server: Node ends the process on an error nobody
  // catches, and the handler's promise is not awaited by http. (A scanner's
  // "//%2e%2e%2f%2eenv" once did, through new URL.)
  server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('request failed', { method: req.method, path: String(req.url ?? '').slice(0, 200), err: String((err as Error)?.stack ?? err) })
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }).end('internal error')
      else res.destroy()
    })
  })
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = requestUrl(req)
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
        keys.forEach((k, i) => {
          try {
            params[k] = decodeURIComponent(match[i + 1])
          } catch {
            throw new HttpError(400, 'bad path') // not valid percent-encoding
          }
        })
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
        if (out && typeof out === 'object' && '__raw' in out) {
          const r = (out as RawReply).__raw
          res.writeHead(r.status, { 'cache-control': 'no-store', ...(r.body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }), ...r.headers })
          return res.end(r.body === undefined ? undefined : JSON.stringify(r.body))
        }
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
  }

  // ---------------------------------------------------------------- websocket rooms
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 })
  const rejectUpgrade = (socket: Duplex, code: number, msg: string) => {
    socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`)
    socket.destroy()
  }
  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = requestUrl(req)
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
      tex.close()
      for (const c of wss.clients) c.terminate()
      await new Promise<void>((r) => server.close(() => r()))
      await rooms.closeAll()
    },
  }
}
