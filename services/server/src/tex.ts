/**
 * TeX toolchain (spec v0.5): compile, DOCX -> LaTeX import, LaTeX -> DOCX export.
 *
 * Every tool runs on untrusted input, so each run is sandboxed with
 * bubblewrap: no network, the host visible read-only (/usr, TeX Live, pandoc),
 * only the job directory writable, plus CPU, memory and file-size limits and
 * a wall-clock timeout. Without bwrap (a developer laptop) tools run directly
 * and the server logs a warning.
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants, existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { totalmem } from 'node:os'
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { unzipSync } from 'fflate'
import { texLang, docxLanguage, strikePackages } from './texlang'
import { compileDir, engineFor, isTextPath, normalizePath, snapshotHash, type Compiler, type Snapshot } from '@inktrace/document-core'
import type { BlobStore } from './blobs'
import { L, LocalMsg, MsgError } from './i18n'
import type { Msg } from '@inktrace/i18n'

export interface TexConfig {
  /** TeX Live bin dir (contains latexmk, xelatex ...); null = use PATH */
  texBin: string | null
  pandoc: string
  sandbox: 'bwrap' | 'none'
  dataDir: string
  assetsDir: string
  compileTimeoutMs?: number
  convertTimeoutMs?: number
  maxConcurrent?: number
  /** Python with matplotlib (scripts/setup-figures.sh); without it figures don't build */
  figurePython?: string | null
  /**
   * Fast preview for LuaTeX documents: a compile keeps page snapshots, and a later change is typeset
   * from the page before it, in about a second (see assets/tex/inktrace-snap.lua). Needs the bwrap
   * sandbox; on by default there.
   */
  fastPreview?: boolean
  /** seconds of typesetting between snapshots (default 1) */
  snapEvery?: number
  /**
   * Memory all documents' snapshots may hold together, in MB (default 30% of the machine's).
   * The most recently compiled document keeps its snapshots; the others go, oldest first.
   */
  previewMemoryMb?: number
  /** how long a preview may take before the full compile is left to answer (default 20 s) */
  previewTimeoutMs?: number
  /** documents that keep their snapshots at once (each holds memory; default 4) */
  maxSessions?: number
  /** a document's snapshots end after this long without use (default 20 minutes) */
  sessionIdleMs?: number
  log: (msg: string, extra?: Record<string, unknown>) => void
}

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  ms: number
}

export interface TexIssue {
  level: 'error' | 'warning' | 'badbox'
  file: string | null
  line: number | null
  message: string
  /** our own messages (not TeX's), translatable */
  i18n?: Msg
}

export interface CompileResult {
  ok: boolean
  hash: string
  pdf: string | null
  pdfBytes: number
  log: string
  issues: TexIssue[]
  ms: number
  at: string
  /** the program that ran, e.g. "lualatex-dev" */
  engine?: string
  cached?: boolean
  timedOut?: boolean
  /** a fingerprint of every page (fast preview: LuaTeX documents) */
  pages?: string[]
}

/**
 * A change typeset from a snapshot: the pages that changed, on top of the PDF of the compile
 * the snapshots came from (`base`).
 */
export interface PreviewResult {
  id: string
  /** the hash of the document text it shows */
  hash: string
  /** the compile whose PDF it goes on top of */
  base: string
  /** a PDF with only the changed pages (null: no page changed) */
  pdf: string | null
  /** page `page` of the document is page `from` of `pdf` */
  pages: Array<{ page: number; from: number }>
  /** pages in the document now */
  total: number
  /** a fingerprint of every page now */
  fingerprints: string[]
  /** the snapshot it started from (0: the start of the document) */
  from: number
  ms: number
}

/** Why a change could not be previewed: the whole compile shows it instead. */
export type PreviewWhy = 'off' | 'engine' | 'no snapshots' | 'no change' | 'other change' | 'definition' | 'preamble' | 'failed'

interface Session {
  docId: string
  slot: string
  /** the build folder of its compile, and the folder TeX ran in (real paths) */
  dir: string
  cwd: string
  ctl: string
  kill: () => void
  hash: string
  main: string
  compiler: Compiler
  texts: Map<string, string>
  blobs: Map<string, string>
  pages: string[]
  pdfName: string
  /** memory its processes hold (MB, proportional share), measured after its compile */
  mb: number
  used: number
  busy: number
  retired: boolean
  timer: NodeJS.Timeout | null
  n: number
}

interface SnapMeta {
  n: number
  page: number
  open: Array<{ pos: number; path: string }>
  closed: Set<string>
}

const SNAP_LUA = 'tex/inktrace-snap.lua'
const MARK = '@@INKTRACE-EXIT'
/**
 * Changes near these are left to the whole compile: they can change what TeX remembers (macros,
 * category codes, lengths, files read) in ways the snapshots cannot compare.
 */
const RISKY = /\\(?:[egx]?def|let|futurelet|(?:re)?newcommand|providecommand|Declare\w*|(?:New|Renew|Provide)Document\w*|(?:re)?newenvironment|newtheorem|newif|(?:set|addto|step|refstep|new)counter|(?:set|addto|new)length|(?:new)?savebox|sbox|setbox|catcode|makeat(?:letter|other)|usepackage|RequirePackage|input|include|subimport|import|csname|expandafter|global|(?:char|count|dimen|skip|toks)def|every\w+|At(?:Begin|End)Document|AddToHook|directlua|luaexec|hypersetup|tikzset|pgfplotsset|definecolor|colorlet|setlist|setmainfont|fontspec|selectfont|newfontfamily)(?![a-zA-Z])/

/** files TeX writes that the next run reads: carried to the other build folder */
const CARRY = /\.(aux|bbl|bcf|toc|lof|lot|out|nav|snm|idx|ind|ilg|glo|gls|glg|ist|acn|acr|alg|xdy|thm|loa|lol|run\.xml)$/i

/**
 * The newest snapshot that has not read any changed text yet: each changed file is either
 * not opened at that point, or open and read only up to before its first changed byte.
 */
export function pickSnapshot(metas: SnapMeta[], edits: Array<{ path: string; a: number }>): SnapMeta | null {
  let best: SnapMeta | null = null
  for (const m of metas) {
    const ok = edits.every((e) => !m.closed.has(e.path) && m.open.every((o) => o.path !== e.path || o.pos - 1 <= e.a))
    if (ok && (!best || m.page > best.page || (m.page === best.page && m.n > best.n))) best = m
  }
  return best
}

export function parseMeta(text: string): SnapMeta | null {
  const n = Number(/^snap (\d+)$/m.exec(text)?.[1])
  const page = Number(/^page (\d+)$/m.exec(text)?.[1])
  if (!Number.isFinite(n) || !Number.isFinite(page)) return null
  const open: SnapMeta['open'] = []
  const closed = new Set<string>()
  for (const line of text.split('\n')) {
    let m = /^open (\d+) (.+)$/.exec(line)
    if (m) open.push({ pos: Number(m[1]), path: m[2] })
    m = /^closed (.+)$/.exec(line)
    if (m) closed.add(m[1])
  }
  return { n, page, open, closed }
}

/** First and last changed byte between two texts (UTF-8): the common prefix and suffix are left out. */
export function changedRange(before: string, after: string) {
  const a = Buffer.from(before)
  const b = Buffer.from(after)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let tail = 0
  while (tail < a.length - start && tail < b.length - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  return { a: start, oldEnd: a.length - tail, newEnd: b.length - tail, bytes: b }
}

export interface FigureBuild {
  ok: boolean
  /** what plot.py printed, and the error if it failed */
  log: string
  pdf: Buffer | null
  png: Buffer | null
  /** where the parts of the figure landed (the standard plot.py writes it) */
  layout: unknown | null
  ms: number
}

export interface ImportedProject {
  texts: Array<{ path: string; text: string }>
  blobs: Array<{ path: string; bytes: Buffer }>
  main: string
  compiler: Compiler
  warnings: string[]
}

const ENGINE_FLAG: Record<Compiler, string> = { xelatex: '-xelatex', pdflatex: '-pdf', lualatex: '-lualatex' }
const CAP = 1024 * 1024

export class TexToolchain {
  private running = 0
  private queue: Array<() => void> = []
  private byDoc = new Map<string, { hash: string; promise: Promise<CompileResult> }>()
  /** the newest version of each document someone asked to compile: older waiting ones give way */
  private wanted = new Map<string, { hash: string; snap: Snapshot; blobs: BlobStore }>()
  private last = new Map<string, CompileResult>()
  private texRoot: string | null
  private sessions = new Map<string, Session>()
  private readonly fast: boolean
  private readonly snapLua: string
  private pdfTool: Promise<'qpdf' | 'poppler' | null> | null = null

  constructor(private cfg: TexConfig) {
    this.texRoot = cfg.texBin ? path.resolve(cfg.texBin, '..', '..') : null
    if (cfg.sandbox === 'none') cfg.log('tex sandbox disabled: tools run without isolation')
    this.snapLua = path.join(cfg.assetsDir, SNAP_LUA)
    this.fast = (cfg.fastPreview ?? cfg.sandbox === 'bwrap') && process.platform === 'linux' && existsSync(this.snapLua)
  }

  /** Whether a change to a LuaTeX document can be previewed from page snapshots. */
  get fastPreview() {
    return this.fast
  }

  /** End every document's snapshots (the server is stopping). */
  close() {
    for (const id of [...this.sessions.keys()]) this.endSession(id)
  }

  // ---------------------------------------------------------------- running
  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    const max = this.cfg.maxConcurrent ?? 4
    if (this.running >= max) await new Promise<void>((r) => this.queue.push(r))
    this.running++
    try {
      return await fn()
    } finally {
      this.running--
      this.queue.shift()?.()
    }
  }

  private sandboxArgs(jobDir: string, ro: string[] = []): string[] {
    const a = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv']
    a.push('--ro-bind', '/usr', '/usr')
    for (const d of ['/bin', '/lib', '/lib64', '/sbin']) {
      if (!existsSync(d)) continue
      const st = lstatSync(d)
      if (st.isSymbolicLink()) a.push('--symlink', readlinkSync(d), d)
      else a.push('--ro-bind', d, d)
    }
    for (const d of ['/etc/fonts', '/etc/ld.so.cache', '/etc/alternatives', '/var/cache/fontconfig']) a.push('--ro-bind-try', d, d)
    if (this.texRoot) a.push('--ro-bind', this.texRoot, this.texRoot)
    const pandocRoot = path.resolve(path.dirname(this.cfg.pandoc), '..')
    if (path.isAbsolute(this.cfg.pandoc) && !pandocRoot.startsWith('/usr')) a.push('--ro-bind', pandocRoot, pandocRoot)
    // after /tmp: a folder of these may live under /tmp
    a.push('--tmpfs', '/tmp', '--proc', '/proc', '--dev', '/dev')
    for (const d of ro) if (d && path.isAbsolute(d) && !d.startsWith('/usr')) a.push('--ro-bind', d, d)
    a.push('--bind', jobDir, jobDir)
    return a
  }

  /**
   * Run a tool in `cwd` (which must be inside `jobDir`). With `keep`, what the tool started stays
   * alive after it finishes (a compile's snapshots): the result comes when the tool is done, and
   * `kill` ends everything it left.
   */
  run(cmd: string, args: string[], opts: { jobDir: string; cwd: string; timeoutMs: number; env?: Record<string, string>; ro?: string[]; keep?: boolean }): Promise<RunResult & { kill?: () => void }> {
    const env: Record<string, string> = {
      PATH: [this.cfg.texBin, '/usr/bin', '/bin'].filter(Boolean).join(':'),
      HOME: opts.jobDir,
      // LuaTeX's font loader needs a writable cache; the TeX tree is read-only in the sandbox.
      // Read the shared font index from the tree (built by scripts/setup-tex.sh), write per-job caches here.
      TEXMFVAR: path.join(opts.jobDir, '.texmf-var'),
      ...(this.texRoot ? { TEXMFCACHE: [path.join(this.texRoot, 'texmf-var'), path.join(opts.jobDir, '.texmf-var')].join(':') } : {}),
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TMPDIR: '/tmp',
      openout_any: 'p',
      max_print_line: '10000',
      ...(opts.env ?? {}),
    }
    let file = cmd
    let argv = args
    if (opts.keep) {
      // the shell stays (and with it, in the sandbox, everything the tool left) until killed
      file = '/bin/sh'
      argv = ['-c', `"$@"; echo "${MARK} $?"; exec sleep 2147483647`, 'sh', cmd, ...args]
    }
    if (this.cfg.sandbox === 'bwrap') {
      const inner = [...this.sandboxArgs(opts.jobDir, opts.ro)]
      for (const [k, v] of Object.entries(env)) inner.push('--setenv', k, v)
      inner.push('--chdir', opts.cwd, '--', file, ...argv)
      file = 'prlimit'
      argv = ['--as=' + 6 * 1024 ** 3, '--cpu=600', '--fsize=' + 512 * 1024 ** 2, '--nofile=1024', '--', 'bwrap', ...inner]
    }
    const t0 = Date.now()
    return new Promise((resolve) => {
      const child = spawn(file, argv, {
        cwd: opts.cwd,
        env: this.cfg.sandbox === 'bwrap' ? { PATH: '/usr/bin:/bin' } : { ...process.env, ...env },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let tail = ''
      let settled = false
      const kill = () => {
        try {
          process.kill(-child.pid!, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      child.stdout.on('data', (d: Buffer) => {
        const text = d.toString('utf8')
        if (stdout.length < CAP) stdout += text
        if (!opts.keep || settled) return
        tail = (tail + text).slice(-400)
        const m = new RegExp(`(?:^|\\n)${MARK} (\\d+)\\n`).exec(tail)
        if (m) {
          settled = true
          clearTimeout(timer)
          resolve({ code: Number(m[1]), stdout: stdout.replace(new RegExp(`\\n?${MARK} \\d+\\n?$`), ''), stderr, timedOut, ms: Date.now() - t0, kill })
        }
      })
      child.stderr.on('data', (d: Buffer) => {
        if (stderr.length < CAP) stderr += d.toString('utf8')
      })
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        kill()
      }, opts.timeoutMs)
      const done = (code: number | null) => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        resolve({ code, stdout, stderr, timedOut, ms: Date.now() - t0 })
      }
      child.on('error', (err) => {
        stderr += String(err)
        done(-1)
      })
      child.on('close', (code) => done(code))
    })
  }

  // ---------------------------------------------------------------- files
  /** Write a snapshot into dir; removes files it wrote before that are gone now. */
  private async materialize(dir: string, snap: Snapshot, blobs: BlobStore) {
    await mkdir(dir, { recursive: true })
    const manifestFile = path.join(dir, '.inktrace-files.json')
    let before: string[] = []
    try {
      before = JSON.parse(await readFile(manifestFile, 'utf8'))
    } catch {
      /* first build */
    }
    const now = new Set<string>()
    const target = (p: string) => {
      const safe = normalizePath(p)
      if (!safe || safe !== p || safe.startsWith('.inktrace')) return null
      const full = path.resolve(dir, safe)
      return full.startsWith(path.resolve(dir) + path.sep) ? full : null
    }
    for (const t of snap.texts) {
      const full = target(t.path)
      if (!full) continue
      now.add(t.path)
      await mkdir(path.dirname(full), { recursive: true })
      let same = false
      try {
        same = (await readFile(full, 'utf8')) === t.text
      } catch {
        /* new file */
      }
      if (!same) await writeFile(full, t.text)
    }
    for (const b of snap.blobs) {
      const full = target(b.path)
      if (!full) continue
      now.add(b.path)
      await mkdir(path.dirname(full), { recursive: true })
      const src = blobs.file(b.sha256)
      let same = false
      try {
        same = (await stat(full)).size === (await stat(src)).size && sha256(await readFile(full)) === b.sha256
      } catch {
        /* new file */
      }
      if (!same) await copyFile(src, full)
    }
    for (const p of before) {
      if (now.has(p)) continue
      const full = target(p)
      if (full) await rm(full, { force: true })
    }
    await writeFile(manifestFile, JSON.stringify([...now]))
  }

  // ---------------------------------------------------------------- compile
  lastResult(docId: string): CompileResult | null {
    return this.last.get(docId) ?? null
  }

  /**
   * Compile a snapshot. Same hash as the last result: returned from cache.
   * One compile per document at a time; callers asking for the same hash
   * share the running compile.
   */
  /** `fast: false`: no fast-preview snapshots for this one (the agent's trial copies keep no session) */
  async compile(docId: string, snap: Snapshot, blobs: BlobStore, opts: { fast?: boolean } = {}): Promise<CompileResult> {
    const hash = snapshotHash(snap)
    const last = this.last.get(docId)
    if (last && last.hash === hash && existsSync(last.pdf ?? '')) return { ...last, cached: true }
    const cur = this.byDoc.get(docId)
    if (cur) {
      if (cur.hash === hash) return cur.promise
      this.wanted.set(docId, { hash, snap, blobs })
      await cur.promise.catch(() => {})
      // a newer version came in while this one waited: compile that one (once) instead
      const want = this.wanted.get(docId)
      if (want && want.hash !== hash) return this.compile(docId, want.snap, want.blobs, opts)
      return this.compile(docId, snap, blobs, opts)
    }
    this.wanted.delete(docId)
    const promise = this.slot(() => this.doCompile(docId, snap, blobs, hash, opts.fast !== false))
    this.byDoc.set(docId, { hash, promise })
    try {
      const res = await promise
      this.last.set(docId, res)
      return res
    } finally {
      this.byDoc.delete(docId)
    }
  }

  private async doCompile(docId: string, snap: Snapshot, blobs: BlobStore, hash: string, mayFast = true): Promise<CompileResult> {
    const at = new Date().toISOString()
    const fail = (m: LocalMsg): CompileResult => ({ ok: false, hash, pdf: null, pdfBytes: 0, log: String(m), issues: [{ level: 'error', file: null, line: null, message: String(m), i18n: m.toJSON() }], ms: 0, at })
    if (!snap.main) return fail(L('没有找到主文件（需要一个含 \\documentclass 的 .tex 文件）'))
    const mainText = snap.texts.find((t) => t.path === snap.main)?.text ?? ''
    // the main file may ask for its engine (% !TeX program = lualatex-dev) or need one (\RequireLuaTeX)
    const eng = engineFor(mainText, snap.compiler)
    const root = path.join(this.cfg.dataDir, 'build', docId)
    // fast preview: two build folders in turn, so this compile never writes where the snapshots
    // of the last one read from; the files TeX wrote last time come along
    const fast = mayFast && this.fast && eng.compiler === 'lualatex'
    const live = this.sessions.get(docId)
    const slot = fast ? (live?.slot === '.slot-a' ? '.slot-b' : '.slot-a') : ''
    const jobDir = slot ? path.join(root, slot) : root
    if (slot) await carryOver(live?.dir ?? root, jobDir, snap)
    await this.materialize(jobDir, snap, blobs)
    // run where the main file's paths resolve (project root or its own folder); the other one is searched too
    const cwdRel = compileDir(snap.main, mainText, [...snap.texts.map((t) => t.path), ...snap.blobs.map((b) => b.path)])
    const cwd = path.join(jobDir, cwdRel)
    const mainDirRel = path.posix.dirname(snap.main) === '.' ? '' : path.posix.dirname(snap.main)
    const also = path.join(jobDir, cwdRel === mainDirRel ? '' : mainDirRel)
    const search = `.:${also}/:`
    const base = path.posix.basename(snap.main).replace(/\.tex$/i, '')
    const pdfFile = path.join(cwd, base + '.pdf')
    const logFile = path.join(cwd, base + '.log')
    await rm(pdfFile, { force: true })
    const latexmk = this.cfg.texBin ? path.join(this.cfg.texBin, 'latexmk') : 'latexmk'
    const dev = eng.dev && (!this.cfg.texBin || existsSync(path.join(this.cfg.texBin, eng.compiler + '-dev')))
    const program = eng.compiler + (dev ? '-dev' : '')
    const ctl = path.join(jobDir, '.inktrace', 'ctl')
    if (fast) {
      await rm(path.join(jobDir, '.inktrace'), { recursive: true, force: true })
      await mkdir(ctl, { recursive: true })
    }
    const engineCmd = fast ? [`-${eng.compiler}=${program} --lua="${this.snapLua}" %O %S`] : dev ? [`-${eng.compiler}=${program} %O %S`] : []
    const r = await this.run(
      latexmk,
      [ENGINE_FLAG[eng.compiler], ...engineCmd, '-norc', '-f', '-g', '-interaction=nonstopmode', '-file-line-error', '-synctex=1', '-no-shell-escape', path.posix.relative(cwdRel || '.', snap.main)],
      {
        jobDir,
        cwd,
        env: { TEXINPUTS: search, BIBINPUTS: search, BSTINPUTS: search, ...(fast ? { SNAP_CTL: ctl, SNAP_EVERY: String(this.cfg.snapEvery ?? 1) } : {}) },
        timeoutMs: this.cfg.compileTimeoutMs ?? 240_000,
        ...(fast ? { keep: true, ro: [path.dirname(this.snapLua)] } : {}),
      },
    )
    let log = ''
    try {
      log = await readFile(logFile, 'utf8')
    } catch {
      log = (r.stdout + '\n' + r.stderr).slice(-20000)
    }
    const issues = parseLog(log, snap.main, cwdRel)
    if (r.timedOut) {
      const m = L('编译超时（{0} 秒）', Math.round((this.cfg.compileTimeoutMs ?? 240_000) / 1000))
      issues.unshift({ level: 'error', file: null, line: null, message: String(m), i18n: m.toJSON() })
    }
    let pdf: string | null = null
    let pdfBytes = 0
    try {
      const st = await stat(pdfFile)
      if (st.size > 0) {
        const outDir = path.join(this.cfg.dataDir, 'pdf', docId)
        await mkdir(outDir, { recursive: true })
        pdf = path.join(outDir, hash.replace(/[^0-9a-z]/gi, '') + '.pdf')
        await copyFile(pdfFile, pdf)
        pdfBytes = st.size
        // keep SyncTeX next to its PDF: a point on the page leads back to a file and line
        const sync = path.join(cwd, base + '.synctex.gz')
        if (existsSync(sync)) await copyFile(sync, pdf.replace(/\.pdf$/, '.synctex.gz'))
        await pruneDir(outDir, 8)
      }
    } catch {
      /* no pdf */
    }
    if (!pdf && !issues.some((i) => i.level === 'error')) {
      const tail = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')
      const m = L('编译没有生成 PDF')
      issues.unshift(tail ? { level: 'error', file: null, line: null, message: tail } : { level: 'error', file: null, line: null, message: String(m), i18n: m.toJSON() })
    }
    const res: CompileResult = { ok: !!pdf && !issues.some((i) => i.level === 'error'), hash, pdf, pdfBytes, log: log.slice(-200_000), issues, ms: r.ms, at, engine: program, ...(r.timedOut ? { timedOut: true } : {}) }
    if (fast) {
      // the run's snapshots become this document's: the next change is typeset from them
      const pages = parsePages(await readFile(path.join(ctl, 'pages'), 'utf8').catch(() => ''))
      const done = Number((await readFile(path.join(ctl, 'done'), 'utf8').catch(() => '')).trim())
      if (pages.length) res.pages = pages
      if (r.kill && pdf && done > 0 && pages.length === done) {
        this.adopt({
          docId,
          slot,
          dir: realpathSync(jobDir),
          cwd: realpathSync(cwd),
          ctl,
          kill: r.kill,
          hash,
          main: snap.main,
          compiler: snap.compiler,
          texts: new Map(snap.texts.map((t) => [t.path, t.text])),
          blobs: new Map(snap.blobs.map((b) => [b.path, b.sha256])),
          pages,
          pdfName: base + '.pdf',
          mb: 0,
          used: Date.now(),
          busy: 0,
          retired: false,
          timer: null,
          n: 0,
        })
      } else r.kill?.()
    }
    this.cfg.log('compile', { docId, engine: program, ok: res.ok, ms: r.ms, issues: issues.length, pdfBytes, code: r.code, ...(fast ? { snapshots: this.sessions.get(docId)?.hash === hash } : {}) })
    return res
  }

  /**
   * Where a point of a compiled PDF comes from (SyncTeX): `page` from 1, `x`
   * and `y` in PDF points from the top left. Null when nothing there maps to
   * a file of the project (a class file, an empty margin).
   */
  async sourceAt(docId: string, hash: string, page: number, x: number, y: number): Promise<{ path: string; line: number; column: number } | null> {
    const outDir = path.join(this.cfg.dataDir, 'pdf', docId)
    const name = hash.replace(/[^0-9a-z]/gi, '')
    const pdf = path.join(outDir, name + '.pdf')
    if (!name || !existsSync(pdf) || !existsSync(path.join(outDir, name + '.synctex.gz'))) return null
    const bin = this.cfg.texBin ? path.join(this.cfg.texBin, 'synctex') : 'synctex'
    const r = await this.run(bin, ['edit', '-o', `${page}:${x.toFixed(2)}:${y.toFixed(2)}:${pdf}`], { jobDir: outDir, cwd: outDir, timeoutMs: 15_000 })
    const input = /^Input:(.+)$/m.exec(r.stdout)?.[1]?.trim()
    const line = Number(/^Line:(-?\d+)$/m.exec(r.stdout)?.[1])
    const column = Number(/^Column:(-?\d+)$/m.exec(r.stdout)?.[1] ?? -1)
    if (!input || !(line > 0)) return null
    // the build folder holds the project's files under their own paths (fast preview: in .slot-a or .slot-b)
    const jobDir = realpathOr(path.join(this.cfg.dataDir, 'build', docId))
    const rel = path.relative(jobDir, path.resolve(jobDir, input)).replace(/^\.slot-[ab][\\/]/, '')
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    return { path: rel.split(path.sep).join('/'), line, column }
  }

  // ---------------------------------------------------------------- fast preview
  private adopt(s: Session) {
    const old = this.sessions.get(s.docId)
    this.sessions.set(s.docId, s)
    if (old) this.retire(old)
    this.touch(s)
    void this.budget(s)
  }

  /**
   * Snapshots hold memory (a long tagged paper: a GB or two). Keep the newest document's; drop
   * the others, oldest first, beyond the budget or the number of documents; drop all when the
   * machine runs short.
   */
  private async budget(newest: Session) {
    newest.mb = await processMemory(newest.dir)
    const limit = this.cfg.previewMemoryMb ?? Math.round((totalmem() / 2 ** 20) * 0.3)
    const max = this.cfg.maxSessions ?? 4
    const others = [...this.sessions.values()].filter((x) => x !== newest).sort((a, b) => a.used - b.used)
    let total = newest.mb + others.reduce((n, x) => n + x.mb, 0)
    for (const x of others) {
      if (total <= limit && this.sessions.size <= max) break
      total -= x.mb
      this.endSession(x.docId)
    }
    this.cfg.log('preview snapshots', { docId: newest.docId, mb: newest.mb, totalMb: total, limitMb: limit })
    const free = await availableMb()
    if (free !== null && free < 700) {
      this.cfg.log('preview snapshots dropped: memory is short', { availableMb: free })
      for (const id of [...this.sessions.keys()]) this.endSession(id)
    }
  }

  private touch(s: Session) {
    s.used = Date.now()
    if (s.timer) clearTimeout(s.timer)
    s.timer = setTimeout(() => this.sessions.get(s.docId) === s && this.endSession(s.docId), this.cfg.sessionIdleMs ?? 20 * 60_000)
    s.timer.unref()
  }

  /** A session that is no longer the document's: ends once no preview is using it. */
  private retire(s: Session) {
    s.retired = true
    if (s.timer) clearTimeout(s.timer)
    if (!s.busy) s.kill()
  }

  endSession(docId: string) {
    const s = this.sessions.get(docId)
    if (!s) return
    this.sessions.delete(docId)
    this.retire(s)
  }

  /**
   * Typeset a change from the document's snapshots: about a second instead of a whole compile.
   * Null when it cannot (no snapshots, another engine, a changed image or package file, or a
   * change before the first snapshot); the full compile answers then.
   */
  async quick(docId: string, snap: Snapshot): Promise<PreviewResult | null> {
    const r = await this.preview(docId, snap)
    return typeof r === 'string' ? null : r
  }

  /** As quick(), or why not: one of PreviewWhy. */
  async preview(docId: string, snap: Snapshot): Promise<PreviewResult | PreviewWhy> {
    if (!this.fast) return 'off'
    const s = this.sessions.get(docId)
    if (!s || s.retired) return this.last.get(docId)?.engine?.startsWith('lualatex') === false ? 'engine' : 'no snapshots'
    const t0 = Date.now()
    const hash = snapshotHash(snap)
    if (hash === s.hash) return 'no change'
    // why a change goes to the whole compile instead (in the log, to see how often)
    const skip = <R extends PreviewWhy>(reason: string, why: R) => (this.cfg.log('preview skipped', { docId, reason }), why)
    if (snap.main !== s.main || snap.compiler !== s.compiler) return skip('main file or compiler', 'other change')
    if (snap.texts.length !== s.texts.size || snap.blobs.length !== s.blobs.size) return skip('files added or removed', 'other change')
    if (snap.blobs.some((b) => s.blobs.get(b.path) !== b.sha256)) return skip('a binary file changed', 'other change')
    const edits: Array<{ path: string; a: number; oldEnd: number; newEnd: number; bytes: Buffer }> = []
    for (const t of snap.texts) {
      const before = s.texts.get(t.path)
      if (before === undefined) return skip('files renamed', 'other change')
      if (before === t.text) continue
      const r = changedRange(before, t.text)
      // the change with some text around it, before and after: no definitions there
      const near = (text: Buffer, end: number) => text.subarray(Math.max(0, r.a - 80), Math.min(text.length, end + 80)).toString('utf8')
      if (RISKY.test(near(Buffer.from(before), r.oldEnd)) || RISKY.test(near(r.bytes, r.newEnd))) return skip('a definition near the change', 'definition')
      edits.push({ path: path.join(s.dir, t.path), ...r })
    }
    if (!edits.length) return 'no change'
    const metas: SnapMeta[] = []
    for (const f of await readdir(s.ctl).catch(() => [] as string[])) {
      if (!/^snap-\d+\.meta$/.test(f)) continue
      const m = parseMeta(await readFile(path.join(s.ctl, f), 'utf8').catch(() => ''))
      if (m) metas.push(m)
    }
    const from = pickSnapshot(metas, edits)
    if (!from) return metas.length ? skip('the change is before the first snapshot', 'preamble') : skip('no snapshots', 'no snapshots')

    s.busy++
    this.touch(s)
    const id = `${Date.now().toString(36)}${(++s.n).toString(36)}`
    const dir = path.join(s.dir, '.inktrace', 'r-' + id)
    try {
      await mkdir(dir, { recursive: true })
      const lines = [`resume ${dir}`]
      for (const [i, e] of edits.entries()) {
        const file = path.join(dir, `edit-${i}`)
        await writeFile(file, e.bytes)
        lines.push(['file', e.a, e.oldEnd, e.newEnd, file, e.path].join('\t'))
      }
      // the snapshot waits on its pipe; if it is gone, opening fails at once instead of hanging
      let fh
      try {
        fh = await open(path.join(s.ctl, `snap-${from.n}.fifo`), constants.O_WRONLY | constants.O_NONBLOCK)
      } catch {
        this.endSession(docId)
        return skip('the snapshot is gone', 'no snapshots')
      }
      await fh.write(lines.join('\n') + '\n')
      await fh.close()
      const limit = t0 + (this.cfg.previewTimeoutMs ?? 20_000)
      let status = ''
      while (Date.now() < limit) {
        status = await readFile(path.join(dir, 'status'), 'utf8').catch(() => '')
        if (/^(finished|error) /m.test(status)) break
        await new Promise((r) => setTimeout(r, 25))
      }
      if (!/^finished /m.test(status)) {
        // too slow, or it failed: the full compile answers; this run stops at its next page
        await writeFile(path.join(dir, 'stop'), '').catch(() => {})
        this.cfg.log('preview failed', { docId, from: from.page, status: status.trim().split('\n').pop() ?? 'timeout' })
        return 'failed'
      }
      const typeset = new Map<number, string>()
      for (const m of status.matchAll(/^page (\d+) (\S+) /gm)) typeset.set(Number(m[1]), m[2])
      const realigned = Number(/^realigned (\d+) /m.exec(status)?.[1] ?? 0)
      const last = Number(/^finished \S+ (\d+)/m.exec(status)?.[1] ?? 0)
      const total = realigned ? s.pages.length : last
      const fingerprints: string[] = []
      for (let p = 1; p <= total; p++) fingerprints.push(p > from.page && typeset.has(p) ? typeset.get(p)! : s.pages[p - 1] ?? '')
      const changed = fingerprints.map((f, i) => i + 1).filter((p) => p > from.page && fingerprints[p - 1] !== s.pages[p - 1])
      let pdf: string | null = null
      let pages: PreviewResult['pages'] = []
      if (changed.length) {
        const out = await this.pickPages(path.join(dir, s.pdfName), changed, dir)
        if (!out) return skip('the preview wrote no PDF', 'failed')
        const target = path.join(this.cfg.dataDir, 'pdf', docId, 'preview')
        await mkdir(target, { recursive: true })
        pdf = path.join(target, id + '.pdf')
        await rename(out.file, pdf).catch(async () => copyFile(out.file, pdf!))
        await pruneDir(target, 6)
        pages = changed.map((page, i) => ({ page, from: out.whole ? page : i + 1 }))
      }
      const res: PreviewResult = { id, hash, base: s.hash, pdf, pages, total, fingerprints, from: from.page, ms: Date.now() - t0 }
      this.cfg.log('preview', { docId, from: from.page, changed: changed.length, total, ms: res.ms })
      return res
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      s.busy--
      if (s.retired && !s.busy) s.kill()
    }
  }

  /**
   * A PDF of just these pages of `pdf` (qpdf, or poppler's pdfseparate and pdfunite), made in the
   * sandbox; without either tool, the whole PDF (`whole`) and the viewer takes the pages it needs.
   */
  private async pickPages(pdf: string, pages: number[], dir: string): Promise<{ file: string; whole: boolean } | null> {
    if (!existsSync(pdf)) return null
    this.pdfTool ??= (async () => (existsSync('/usr/bin/qpdf') ? 'qpdf' : existsSync('/usr/bin/pdfseparate') && existsSync('/usr/bin/pdfunite') ? 'poppler' : null))()
    const tool = await this.pdfTool
    const out = path.join(dir, 'pages.pdf')
    if (tool === 'qpdf') {
      const r = await this.run('/usr/bin/qpdf', ['--empty', '--pages', pdf, pages.join(','), '--', out], { jobDir: dir, cwd: dir, timeoutMs: 30_000 })
      if (r.code === 0 || (r.code === 3 && existsSync(out))) return { file: out, whole: false }
    } else if (tool === 'poppler') {
      const one: string[] = []
      for (const p of pages) {
        const f = path.join(dir, `p-${p}.pdf`)
        const r = await this.run('/usr/bin/pdfseparate', ['-f', String(p), '-l', String(p), pdf, f], { jobDir: dir, cwd: dir, timeoutMs: 30_000 })
        if (r.code !== 0) return { file: pdf, whole: true }
        one.push(f)
      }
      if (one.length === 1) return { file: one[0], whole: false }
      const r = await this.run('/usr/bin/pdfunite', [...one, out], { jobDir: dir, cwd: dir, timeoutMs: 30_000 })
      if (r.code === 0) return { file: out, whole: false }
    }
    return { file: pdf, whole: true }
  }

  /** The text of each page of a PDF (poppler's pdftotext, in the sandbox); null without it. */
  async pageTexts(pdf: string): Promise<string[] | null> {
    if (!existsSync(pdf) || !existsSync('/usr/bin/pdftotext')) return null
    const dir = path.dirname(pdf)
    const r = await this.run('/usr/bin/pdftotext', ['-enc', 'UTF-8', pdf, '-'], { jobDir: dir, cwd: dir, timeoutMs: 30_000 })
    if (r.code !== 0) return null
    const pages = r.stdout.split('\f')
    if (pages.length && !pages[pages.length - 1].trim()) pages.pop()
    return pages
  }

  // ---------------------------------------------------------------- figures
  get figuresReady() {
    return !!this.cfg.figurePython
  }
  /**
   * Run a figure's plot.py on its folder's files, in the sandbox. It writes
   * <name>.pdf; with INKTRACE_PREVIEW it also writes a PNG and the layout.
   */
  async buildFigure(name: string, files: Array<{ path: string; bytes: Buffer }>, opts: { preview?: boolean } = {}): Promise<FigureBuild> {
    const py = this.cfg.figurePython
    if (!py) return { ok: false, log: String(L('这台服务器没有装图表工具（scripts/setup-figures.sh）')), pdf: null, png: null, layout: null, ms: 0 }
    return this.slot(async () => {
      const jobDir = path.join(this.cfg.dataDir, 'jobs', `fig-${randomBytes(6).toString('hex')}`)
      const dir = path.join(jobDir, 'figures', name)
      try {
        await mkdir(dir, { recursive: true })
        for (const f of files) {
          const full = path.resolve(dir, f.path)
          if (!full.startsWith(dir + path.sep)) continue
          await mkdir(path.dirname(full), { recursive: true })
          await writeFile(full, f.bytes)
        }
        // the font list built by setup-figures.sh, so a build doesn't scan the fonts again
        const home = path.resolve(py, '..', '..', '..')
        const mpl = path.join(jobDir, '.mpl')
        await mkdir(mpl, { recursive: true })
        for (const f of await readdir(path.join(home, 'mplconfig')).catch(() => [] as string[])) if (f.endsWith('.json')) await copyFile(path.join(home, 'mplconfig', f), path.join(mpl, f))
        const preview = path.join(jobDir, 'preview.png')
        const r = await this.run(py, ['plot.py'], {
          jobDir,
          cwd: dir,
          timeoutMs: 90_000,
          ro: [home],
          env: { MPLCONFIGDIR: mpl, PYTHONDONTWRITEBYTECODE: '1', MPLBACKEND: 'agg', ...(opts.preview ? { INKTRACE_PREVIEW: preview } : {}) },
        })
        const read = (f: string) => readFile(f).catch(() => null)
        const pdf = await read(path.join(dir, name + '.pdf'))
        const png = opts.preview ? await read(preview) : null
        let layout: unknown = null
        try {
          layout = opts.preview ? JSON.parse(await readFile(preview.replace(/\.png$/, '.json'), 'utf8')) : null
        } catch {
          /* custom code without a layout */
        }
        let log = (r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim()
        if (r.timedOut) log += '\n' + String(L('图表生成超时（{0} 秒）', 90))
        else if (!pdf && r.code === 0) log += '\n' + String(L('plot.py 运行完了，但没有写出 {0}.pdf', name))
        const ok = r.code === 0 && !!pdf
        this.cfg.log('figure', { name, ok, ms: r.ms })
        return { ok, log: log.slice(-6000), pdf, png, layout, ms: r.ms }
      } finally {
        await rm(jobDir, { recursive: true, force: true })
      }
    })
  }

  // ---------------------------------------------------------------- import
  async docxToLatex(docx: Buffer): Promise<ImportedProject> {
    const jobDir = path.join(this.cfg.dataDir, 'jobs', 'import-' + randomBytes(6).toString('hex'))
    await mkdir(jobDir, { recursive: true })
    try {
      let xml = ''
      let styles = ''
      try {
        const parts = unzipSync(new Uint8Array(docx), { filter: (f) => f.name === 'word/document.xml' || f.name === 'word/styles.xml' })
        xml = Buffer.from(parts['word/document.xml'] ?? new Uint8Array()).toString('utf8')
        styles = Buffer.from(parts['word/styles.xml'] ?? new Uint8Array()).toString('utf8')
      } catch {
        throw new MsgError(L('这不是有效的 DOCX 文件'))
      }
      if (!xml) throw new MsgError(L('DOCX 里没有正文（word/document.xml）'))
      // the document's language: by script, and for Latin script by what Word recorded (w:lang)
      const words = xml.replace(/<w:instrText[^>]*>[\s\S]*?<\/w:instrText>/g, '').replace(/<[^>]+>/g, ' ')
      const wordLangs = [...(styles + xml).matchAll(/<w:lang\b[^>]*\bw:val="([^"]+)"/g)].map((m) => m[1])
      const lang = texLang(docxLanguage(words, wordLangs))
      const cjk = lang.docclass === 'ctexart'
      const langVars = cjk || lang.code === 'en'
        ? []
        : ['-V', `langclass=${lang.docclass}`, '-V', `langoptions=${lang.classOptions}`, '-V', `langpreamble=${lang.preamble}`, '-V', `langstrike=${strikePackages(lang)}`]
      await writeFile(path.join(jobDir, 'source.docx'), docx)
      await copyFile(path.join(this.cfg.assetsDir, 'pandoc', 'inktrace.latex'), path.join(jobDir, 'inktrace.latex'))
      await copyFile(path.join(this.cfg.assetsDir, 'pandoc', 'import.lua'), path.join(jobDir, 'import.lua'))
      const out = path.join(jobDir, 'out')
      await mkdir(out)
      const r = await this.run(
        this.cfg.pandoc,
        [
          '../source.docx', '-f', 'docx', '-t', 'latex-smart', '-s', '--wrap=none',
          '--template=../inktrace.latex', '--lua-filter=../import.lua', '--track-changes=accept',
          '--extract-media=figures', ...(cjk ? ['-V', 'cjk=1'] : langVars), '-o', 'main.tex',
        ],
        { jobDir, cwd: out, timeoutMs: this.cfg.convertTimeoutMs ?? 60_000 },
      )
      if (r.code !== 0) throw new MsgError(L('pandoc 转换失败：{0}', (r.stderr || r.stdout).trim().slice(0, 300)))
      const res: ImportedProject = { texts: [], blobs: [], main: 'main.tex', compiler: cjk ? 'xelatex' : langVars.length ? lang.compiler : 'pdflatex', warnings: r.stderr.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 50) }
      await collect(out, '', res)
      return res
    } finally {
      await rm(jobDir, { recursive: true, force: true })
    }
  }

  // ---------------------------------------------------------------- export
  async latexToDocx(docId: string, snap: Snapshot, blobs: BlobStore, referenceDoc: string | null): Promise<string> {
    if (!snap.main) throw new MsgError(L('没有找到主文件'))
    const jobDir = path.join(this.cfg.dataDir, 'jobs', `docx-${docId}-${randomBytes(4).toString('hex')}`)
    try {
      await this.materialize(jobDir, snap, blobs)
      const mainDir = path.dirname(path.join(jobDir, snap.main))
      const args = [path.basename(snap.main), '-f', 'latex', '-t', 'docx', '-o', path.join(jobDir, '.inktrace-out.docx'), '--resource-path=' + [mainDir, jobDir].join(':')]
      if (referenceDoc) {
        await copyFile(referenceDoc, path.join(jobDir, '.inktrace-reference.docx'))
        args.push('--reference-doc=' + path.join(jobDir, '.inktrace-reference.docx'))
      }
      const bibs = snap.texts.filter((t) => t.path.endsWith('.bib')).map((t) => path.join(jobDir, t.path))
      if (bibs.length) args.push('--citeproc', ...bibs.map((b) => '--bibliography=' + b))
      const r = await this.run(this.cfg.pandoc, args, { jobDir, cwd: mainDir, timeoutMs: this.cfg.convertTimeoutMs ?? 60_000 })
      if (r.code !== 0) throw new MsgError(L('pandoc 导出失败：{0}', (r.stderr || r.stdout).trim().slice(0, 300)))
      const out = path.join(this.cfg.dataDir, 'exports', `${docId}-${randomBytes(4).toString('hex')}.docx`)
      await mkdir(path.dirname(out), { recursive: true })
      await copyFile(path.join(jobDir, '.inktrace-out.docx'), out)
      return out
    } finally {
      await rm(jobDir, { recursive: true, force: true })
    }
  }

  async version(): Promise<{ latexmk: string | null; pandoc: string | null; sandbox: string; fastPreview: boolean }> {
    const jobDir = path.join(this.cfg.dataDir, 'jobs', 'version')
    await mkdir(jobDir, { recursive: true })
    const first = (r: RunResult) => (r.code === 0 ? r.stdout.split('\n').find((l) => l.trim())?.trim() ?? null : null)
    const latexmk = this.cfg.texBin ? path.join(this.cfg.texBin, 'latexmk') : 'latexmk'
    const [a, b] = await Promise.all([
      this.run(latexmk, ['-v'], { jobDir, cwd: jobDir, timeoutMs: 10_000 }),
      this.run(this.cfg.pandoc, ['--version'], { jobDir, cwd: jobDir, timeoutMs: 10_000 }),
    ])
    return { latexmk: first(a), pandoc: first(b), sandbox: this.cfg.sandbox, fastPreview: this.fast }
  }
}

function sha256(b: Buffer | Uint8Array): string {
  return createHash('sha256').update(b).digest('hex')
}

async function collect(root: string, rel: string, out: ImportedProject) {
  for (const ent of await readdir(path.join(root, rel), { withFileTypes: true })) {
    const p = rel ? rel + '/' + ent.name : ent.name
    if (ent.isDirectory()) await collect(root, p, out)
    else if (ent.isFile()) {
      const safe = normalizePath(p)
      if (!safe) continue
      const buf = await readFile(path.join(root, p))
      if (isTextPath(safe)) out.texts.push({ path: safe, text: buf.toString('utf8') })
      else out.blobs.push({ path: safe, bytes: buf })
    }
  }
}

/** Memory held by the processes working in `dir` (a document's snapshots), in MB. */
async function processMemory(dir: string): Promise<number> {
  let kb = 0
  for (const pid of await readdir('/proc').catch(() => [] as string[])) {
    if (!/^\d+$/.test(pid)) continue
    try {
      if (!readlinkSync(`/proc/${pid}/cwd`).startsWith(dir)) continue
      kb += Number(/^Pss:\s+(\d+)/m.exec(await readFile(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0)
    } catch {
      /* gone, or not ours */
    }
  }
  return Math.round(kb / 1024)
}

async function availableMb(): Promise<number | null> {
  const m = /^MemAvailable:\s+(\d+)/m.exec(await readFile('/proc/meminfo', 'utf8').catch(() => ''))
  return m ? Math.round(Number(m[1]) / 1024) : null
}

/** The fingerprint of each page, from the snapshot script's list. */
function parsePages(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/^page (\d+) (\S+)/gm)) out[Number(m[1]) - 1] = m[2]
  return out.length && !out.includes(undefined as unknown as string) ? out : []
}

function realpathOr(p: string) {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** Files TeX wrote last time (.aux, .bbl ...) into the folder this compile uses: fewer passes. */
async function carryOver(from: string, to: string, snap: Snapshot) {
  if (from === to || !existsSync(from)) return
  const project = new Set([...snap.texts.map((t) => t.path), ...snap.blobs.map((b) => b.path)])
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (depth > 6) return
    for (const ent of await readdir(path.join(from, rel), { withFileTypes: true }).catch(() => [])) {
      const p = rel ? rel + '/' + ent.name : ent.name
      if (ent.isDirectory()) {
        if (!ent.name.startsWith('.')) await walk(p, depth + 1)
      } else if (ent.isFile() && CARRY.test(ent.name) && !project.has(p)) {
        await mkdir(path.dirname(path.join(to, p)), { recursive: true })
        await copyFile(path.join(from, p), path.join(to, p)).catch(() => {})
      }
    }
  }
  await walk('', 0)
}

async function pruneDir(dir: string, keep: number) {
  const all = await Promise.all((await readdir(dir)).map(async (f) => ({ f, st: await stat(path.join(dir, f)) })))
  const files = all.filter((x) => x.st.isFile()).map((x) => ({ f: x.f, m: x.st.mtimeMs }))
  files.sort((a, b) => b.m - a.m)
  for (const x of files.slice(keep)) await rm(path.join(dir, x.f), { force: true })
}

/**
 * Errors and warnings from a TeX log written with -file-line-error.
 * Paths are made relative to the project root.
 */
/** `cwd`: the folder TeX ran in, relative to the project root (default: the main file's folder). */
export function parseLog(log: string, main: string, cwd?: string): TexIssue[] {
  const issues: TexIssue[] = []
  const mainDir = cwd === undefined ? path.posix.dirname(main) : cwd || '.'
  const rel = (f: string) => {
    let p = f.replace(/^\.\//, '')
    if (mainDir !== '.') p = path.posix.normalize(mainDir + '/' + p)
    return p
  }
  const lines = log.split('\n')
  for (let i = 0; i < lines.length && issues.length < 200; i++) {
    const l = lines[i]
    let m = /^(\.?\/?[^:\s][^:]*\.(?:tex|sty|cls|bbl|ltx|def|cfg)):(\d+): (.*)$/.exec(l)
    if (m && !m[1].startsWith('/')) {
      let msg = m[3]
      const ctx = lines.slice(i + 1, i + 4).find((x) => /^l\.\d+/.test(x))
      if (ctx) msg += ' — ' + ctx.replace(/^l\.\d+\s*/, '').trim()
      issues.push({ level: 'error', file: rel(m[1]), line: Number(m[2]), message: msg.trim() })
      continue
    }
    if (m) {
      issues.push({ level: 'error', file: null, line: null, message: `${path.posix.basename(m[1])}:${m[2]}: ${m[3]}` })
      continue
    }
    if (/^! /.test(l)) {
      issues.push({ level: 'error', file: null, line: null, message: l.slice(2).trim() })
      continue
    }
    m = /^(?:LaTeX|Package (\S+)|Class (\S+)) Warning: (.*)$/.exec(l)
    if (m) {
      let msg = m[3]
      for (let k = i + 1; k < lines.length && /^\(\S*\)\s/.test(lines[k]) && k < i + 6; k++) msg += ' ' + lines[k].replace(/^\(\S*\)\s+/, '')
      const at = /on input line (\d+)/.exec(msg)
      issues.push({ level: 'warning', file: null, line: at ? Number(at[1]) : null, message: (m[1] || m[2] ? `[${m[1] ?? m[2]}] ` : '') + msg.trim() })
      continue
    }
    m = /^(Overfull|Underfull) \\[hv]box .*?(?:at lines? (\d+))?/.exec(l)
    if (m) issues.push({ level: 'badbox', file: null, line: m[2] ? Number(m[2]) : null, message: l.trim() })
  }
  return issues
}
