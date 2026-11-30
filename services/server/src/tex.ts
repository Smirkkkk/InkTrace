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
import { existsSync, lstatSync, readlinkSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
  private last = new Map<string, CompileResult>()
  private texRoot: string | null

  constructor(private cfg: TexConfig) {
    this.texRoot = cfg.texBin ? path.resolve(cfg.texBin, '..', '..') : null
    if (cfg.sandbox === 'none') cfg.log('tex sandbox disabled: tools run without isolation')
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
    for (const d of ro) if (d && path.isAbsolute(d) && !d.startsWith('/usr')) a.push('--ro-bind', d, d)
    a.push('--tmpfs', '/tmp', '--proc', '/proc', '--dev', '/dev', '--bind', jobDir, jobDir)
    return a
  }

  /** Run a tool in `cwd` (which must be inside `jobDir`). */
  run(cmd: string, args: string[], opts: { jobDir: string; cwd: string; timeoutMs: number; env?: Record<string, string>; ro?: string[] }): Promise<RunResult> {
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
    if (this.cfg.sandbox === 'bwrap') {
      const inner = [...this.sandboxArgs(opts.jobDir, opts.ro)]
      for (const [k, v] of Object.entries(env)) inner.push('--setenv', k, v)
      inner.push('--chdir', opts.cwd, '--', cmd, ...args)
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
      child.stdout.on('data', (d: Buffer) => {
        if (stdout.length < CAP) stdout += d.toString('utf8')
      })
      child.stderr.on('data', (d: Buffer) => {
        if (stderr.length < CAP) stderr += d.toString('utf8')
      })
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        try {
          process.kill(-child.pid!, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }, opts.timeoutMs)
      const done = (code: number | null) => {
        clearTimeout(timer)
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
  async compile(docId: string, snap: Snapshot, blobs: BlobStore): Promise<CompileResult> {
    const hash = snapshotHash(snap)
    const last = this.last.get(docId)
    if (last && last.hash === hash && existsSync(last.pdf ?? '')) return { ...last, cached: true }
    const cur = this.byDoc.get(docId)
    if (cur) {
      if (cur.hash === hash) return cur.promise
      await cur.promise.catch(() => {})
      return this.compile(docId, snap, blobs)
    }
    const promise = this.slot(() => this.doCompile(docId, snap, blobs, hash))
    this.byDoc.set(docId, { hash, promise })
    try {
      const res = await promise
      this.last.set(docId, res)
      return res
    } finally {
      this.byDoc.delete(docId)
    }
  }

  private async doCompile(docId: string, snap: Snapshot, blobs: BlobStore, hash: string): Promise<CompileResult> {
    const at = new Date().toISOString()
    const fail = (m: LocalMsg): CompileResult => ({ ok: false, hash, pdf: null, pdfBytes: 0, log: String(m), issues: [{ level: 'error', file: null, line: null, message: String(m), i18n: m.toJSON() }], ms: 0, at })
    if (!snap.main) return fail(L('没有找到主文件（需要一个含 \\documentclass 的 .tex 文件）'))
    const jobDir = path.join(this.cfg.dataDir, 'build', docId)
    await this.materialize(jobDir, snap, blobs)
    const mainText = snap.texts.find((t) => t.path === snap.main)?.text ?? ''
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
    // the main file may ask for its engine (% !TeX program = lualatex-dev) or need one (\RequireLuaTeX)
    const eng = engineFor(mainText, snap.compiler)
    const dev = eng.dev && (!this.cfg.texBin || existsSync(path.join(this.cfg.texBin, eng.compiler + '-dev')))
    const program = eng.compiler + (dev ? '-dev' : '')
    const r = await this.run(
      latexmk,
      [ENGINE_FLAG[eng.compiler], ...(dev ? [`-${eng.compiler}=${program} %O %S`] : []), '-norc', '-f', '-g', '-interaction=nonstopmode', '-file-line-error', '-synctex=1', '-no-shell-escape', path.posix.relative(cwdRel || '.', snap.main)],
      { jobDir, cwd, env: { TEXINPUTS: search, BIBINPUTS: search, BSTINPUTS: search }, timeoutMs: this.cfg.compileTimeoutMs ?? 240_000 },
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
    this.cfg.log('compile', { docId, engine: program, ok: res.ok, ms: r.ms, issues: issues.length, pdfBytes, code: r.code })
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
    // the build folder holds the project's files under their own paths
    const jobDir = path.join(this.cfg.dataDir, 'build', docId)
    const rel = path.relative(jobDir, path.resolve(jobDir, input))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    return { path: rel.split(path.sep).join('/'), line, column }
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

  async version(): Promise<{ latexmk: string | null; pandoc: string | null; sandbox: string }> {
    const jobDir = path.join(this.cfg.dataDir, 'jobs', 'version')
    await mkdir(jobDir, { recursive: true })
    const first = (r: RunResult) => (r.code === 0 ? r.stdout.split('\n').find((l) => l.trim())?.trim() ?? null : null)
    const latexmk = this.cfg.texBin ? path.join(this.cfg.texBin, 'latexmk') : 'latexmk'
    const [a, b] = await Promise.all([
      this.run(latexmk, ['-v'], { jobDir, cwd: jobDir, timeoutMs: 10_000 }),
      this.run(this.cfg.pandoc, ['--version'], { jobDir, cwd: jobDir, timeoutMs: 10_000 }),
    ])
    return { latexmk: first(a), pandoc: first(b), sandbox: this.cfg.sandbox }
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

async function pruneDir(dir: string, keep: number) {
  const files = await Promise.all((await readdir(dir)).map(async (f) => ({ f, m: (await stat(path.join(dir, f))).mtimeMs })))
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
