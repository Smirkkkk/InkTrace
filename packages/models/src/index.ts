/**
 * Where the agent's model comes from, the way The Harness does it. A source is
 * whose account the model runs under; it offers models, and some offer a
 * reasoning effort.
 *
 * - An agent's command line signed in on this server (Claude Code, Codex). It
 *   runs under that account's own plan, with no key. It is used only as a
 *   model: an empty folder, a minimal environment, no tools (Claude Code:
 *   `--tools ""`; Codex: its shell switched off in a read-only sandbox), no MCP
 *   servers, no user settings or hooks, and nothing kept between calls.
 * - A model this server runs: Ollama, or any OpenAI-compatible server (vLLM,
 *   SGLang, LM Studio) named in INKTRACE_LLM_BASE_URL. The text stays here
 *   unless that address is somewhere else.
 *
 * Every call asks for JSON that fits a schema and returns it parsed.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

export type SourceKind = 'agent' | 'local'

export interface ModelChoice {
  /** '' is the source's own default */
  id: string
  name: string
  /** the reasoning efforts this model has ('' first: its default); absent: the source's */
  efforts?: string[]
  /** false when this account cannot use it; absent until checked */
  available?: boolean
  /** why not; for the default, which model it turned out to be */
  detail?: string
  /** the command line is too old for this model: the version it needs */
  needs?: string
}

/** The efforts a model of a source offers. */
export function effortsOf(s: ModelSource, model: string): string[] {
  return s.models.find((m) => m.id === model)?.efforts ?? s.efforts
}

export interface ModelSource {
  id: string
  kind: SourceKind
  name: string
  /** who receives the text: the company behind an agent's account, or '' when it stays on this server */
  vendor: string
  available: boolean
  /** a version, or why the source is not available */
  detail: string
  models: ModelChoice[]
  /** '' first: the model's own default */
  efforts: string[]
  /** still finding out which models this account can use */
  checking?: boolean
}

export interface CompleteRequest {
  model?: string
  effort?: string
  system: string
  prompt: string
  schema: Record<string, unknown>
  timeoutMs?: number
  signal?: AbortSignal
}

export interface CompleteResult {
  data: unknown
  ms: number
  costUsd?: number
}

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export type Runner = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<RunResult>

export interface ModelSources {
  list(fresh?: boolean): Promise<ModelSource[]>
  /** `source` or `source:model`; falls back to INKTRACE_AGENT_MODEL, then to the first available source */
  resolve(choice?: string | null): Promise<{ source: ModelSource; model: string } | null>
  complete(sourceId: string, req: CompleteRequest): Promise<CompleteResult>
}

export class ModelError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
  }
}

export interface SourcesOptions {
  env?: NodeJS.ProcessEnv
  home?: string
  run?: Runner
  fetch?: typeof fetch
  /** how long a detection result is reused */
  cacheMs?: number
  /** find out which Claude Code models this account can use: one tiny request each, in the background */
  probe?: boolean
  /** how long that answer is kept (default 12 hours; "detect again" asks anew) */
  probeTtlMs?: number
}

/** Current Claude models, newest first; the account decides which of them work. */
const CLAUDE_MODELS: Array<[string, string]> = [
  ['claude-fable-5-2', 'Fable 5.2'],
  ['claude-opus-5-5', 'Opus 5.5'],
  ['claude-sonnet-5-5', 'Sonnet 5.5'],
  ['claude-haiku-5-5', 'Haiku 5.5'],
  ['claude-fable-5-1', 'Fable 5.1'],
  ['claude-opus-5', 'Opus 5'],
  ['claude-sonnet-5', 'Sonnet 5'],
]
const CLAUDE_EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max']

/** claude-opus-5-5 → Opus 5.5; claude-opus-5[1m] → Opus 5 (1M) */
export function claudeName(id: string) {
  const big = /\[1m\]$/i.test(id)
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?$/.exec(id.replace(/\[[^\]]*\]$/, ''))
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}${big ? ' (1M)' : ''}` : id
}

const ORDER = ['claude-code', 'codex', 'ollama', 'openai-compatible']
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,119}$/

/** Split `source:model`; model names may contain colons themselves (qwen2.5:3b). */
export function parseChoice(choice: string | null | undefined): { source: string; model: string } | null {
  const s = String(choice ?? '').trim()
  if (!s) return null
  const i = s.indexOf(':')
  return i < 0 ? { source: s, model: '' } : { source: s.slice(0, i), model: s.slice(i + 1) }
}

export const runProcess: Runner = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const cap = 20 * 1024 * 1024
    child.stdout.on('data', (b: Buffer) => (stdout.length < cap ? (stdout += b.toString('utf8')) : undefined))
    child.stderr.on('data', (b: Buffer) => (stderr.length < cap ? (stderr += b.toString('utf8')) : undefined))
    const kill = () => {
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 3000).unref()
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, opts.timeoutMs)
    opts.signal?.addEventListener('abort', kill, { once: true })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: stderr + String(err.message), timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(opts.input ?? '')
  })

const firstLine = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^WARNING: failed to clean up/.test(l))[0]
    ?.slice(0, 300) ?? ''

/**
 * What went wrong, from what `codex exec` printed: it starts with a banner (version, model,
 * session) and repeats the prompt, so the error is further down: an ERROR line, or the last line.
 */
export function codexError(stderr: string, sent = ''): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean)
  const err = [...lines].reverse().find((l) => /^(error|ERROR)\b|^\[?\w*error\]?:/i.test(l) || /\berror\b.*:/i.test(l))
  if (err) return err.slice(0, 300)
  const banner = /^(OpenAI Codex\b|-{4,}$|workdir:|model:|provider:|approval:|sandbox:|reasoning (effort|summaries):|session id:|tokens used$|[\d,]+$)/
  // nor the prompt it repeats
  const prompt = new Set(sent.split('\n').map((l) => l.trim()).filter(Boolean))
  const rest = lines.filter((l) => !banner.test(l) && !prompt.has(l) && l !== 'user' && l !== 'codex')
  return (rest.pop() ?? '').slice(0, 300)
}

/**
 * The reply's text, asked for as a stream: its headers come at once, so a model that thinks for
 * minutes (a local model, a reasoning model) is not cut off by fetch's five-minute wait for
 * headers. Ollama streams lines of JSON, OpenAI-style servers server-sent events; a server
 * that answers whole anyway is read as before.
 */
export async function streamedText(r: Response, shape: 'ollama' | 'openai'): Promise<string> {
  const raw = await r.text()
  const pick = (j: any) => (shape === 'ollama' ? j?.message?.content : (j?.choices?.[0]?.delta?.content ?? j?.choices?.[0]?.message?.content)) ?? ''
  const fail = (j: any) => {
    if (j?.error) throw new ModelError(String(j.error?.message ?? j.error).slice(0, 300), 'model_error')
  }
  try {
    const whole = JSON.parse(raw)
    fail(whole)
    return String(pick(whole))
  } catch (err) {
    if (err instanceof ModelError) throw err
  }
  let out = ''
  for (const line of raw.split('\n')) {
    let t = line.trim()
    if (shape === 'openai') {
      if (!t.startsWith('data:')) continue
      t = t.slice(5).trim()
      if (t === '[DONE]') continue
    }
    if (!t) continue
    let j: any
    try {
      j = JSON.parse(t)
    } catch {
      continue
    }
    fail(j)
    out += String(pick(j))
  }
  return out
}

function tryJson(s: unknown): unknown {
  if (typeof s !== 'string') return null
  const t = s.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')
  try {
    return JSON.parse(t)
  } catch {
    return null
  }
}

export function createSources(opts: SourcesOptions = {}): ModelSources {
  const env = opts.env ?? process.env
  const home = opts.home ?? env.HOME ?? homedir()
  const run = opts.run ?? runProcess
  const http = opts.fetch ?? fetch
  const cacheMs = opts.cacheMs ?? 60_000
  let cached: { at: number; list: ModelSource[] } | null = null
  let probed: { at: number; version: string; results: Map<string, { ok: boolean; detail: string; needs?: string }> } | null = null
  let probing: Promise<void> | null = null

  const findBin = (name: string, override?: string) => {
    if (override) return existsSync(override) ? override : null
    const dirs = [...String(env.PATH ?? '').split(':'), path.join(home, '.local/bin'), path.join(home, '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
    for (const d of dirs) if (d && existsSync(path.join(d, name))) return path.join(d, name)
    return null
  }
  const bins = () => ({
    claude: findBin('claude', env.INKTRACE_CLAUDE_BIN),
    codex: findBin('codex', env.INKTRACE_CODEX_BIN),
  })

  /** What a command line needs to find its sign-in, and nothing of ours (no database URL, no tokens). */
  const childEnv = (bin: string): NodeJS.ProcessEnv => {
    const keep = ['USER', 'LOGNAME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']
    const out: NodeJS.ProcessEnv = { HOME: home, PATH: [path.dirname(bin), '/usr/local/bin', '/usr/bin', '/bin'].join(':'), LANG: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1' }
    for (const k of keep) if (env[k]) out[k] = env[k]
    return out
  }

  const ollamaUrl = (env.INKTRACE_OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '')
  const llmUrl = (env.INKTRACE_LLM_BASE_URL || '').replace(/\/+$/, '')
  const isLocalUrl = (u: string) => {
    try {
      return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(u).hostname)
    } catch {
      return false
    }
  }
  const getJson = async (url: string, ms: number, headers: Record<string, string> = {}) => {
    const r = await http(url, { headers, signal: AbortSignal.timeout(ms) })
    if (!r.ok) throw new Error(`${r.status}`)
    return r.json() as Promise<any>
  }

  /** Claude models to offer: the current ones, and any the Claude Code on this account already names. */
  function claudeCandidates(): Array<[string, string]> {
    const ids = new Map(CLAUDE_MODELS)
    const add = (v: unknown) => {
      const id = String(v ?? '').replace(/\[[^\]]*\]$/, '')
      if (/^claude-[a-z0-9-]+$/.test(id) && !ids.has(id)) ids.set(id, claudeName(id))
    }
    const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')
    try {
      const s = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'))
      add(s.model)
      for (const k of Object.keys(s.modelSettings ?? {})) add(k)
    } catch {
      /* no settings */
    }
    try {
      const c = JSON.parse(readFileSync(path.join(home, '.claude.json'), 'utf8'))
      for (const o of c.additionalModelOptionsCache ?? []) add(o?.value)
    } catch {
      /* no cache */
    }
    return [...ids.entries()]
  }

  /** Ask each Claude model for one word, as the agent would call it, and note which answer. */
  async function probeClaude(bin: string, ids: string[]) {
    const out = new Map<string, { ok: boolean; detail: string; needs?: string }>()
    const one = async (id: string) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'inktrace-probe-'))
      try {
        const args = ['-p', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json', '--system-prompt', 'Answer with the single word OK.']
        if (id) args.push('--model', id)
        const r = await run(bin, args, { cwd: dir, env: childEnv(bin), input: 'OK?', timeoutMs: 120_000 })
        let j: any = null
        try {
          j = JSON.parse(r.stdout)
        } catch {
          /* not JSON */
        }
        if (!j) return void out.set(id, { ok: false, detail: firstLine(r.stderr) || firstLine(r.stdout) || 'no answer' })
        if (j.is_error) {
          const detail = String(j.result || j.subtype || 'error').slice(0, 300)
          const needs = /version ([\d.]+) or newer is required/i.exec(detail)?.[1]
          return void out.set(id, { ok: false, detail, ...(needs ? { needs } : {}) })
        }
        // Claude Code also makes a small call of its own (an older Haiku): the answer came from the other one
        const used = Object.keys(j.modelUsage ?? {})
        const main = used.length > 1 ? used.filter((k) => !/haiku-4/.test(k)) : used
        const same = (k: string) => k === id || k.startsWith(id + '-2')
        if (id && !main.some(same)) return void out.set(id, { ok: false, detail: main.length ? `answered by ${main.join(', ')}` : 'not available' })
        out.set(id, { ok: true, detail: id ? '' : main.map(claudeName).join(', ') })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    const queue = [...ids]
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (queue.length) await one(queue.shift()!)
    }))
    return out
  }

  /** `version` is what `claude --version` says now: an answer from another version is stale (an update can open new models) */
  function probeNow(force: boolean, version?: string): Promise<void> {
    if (probing) return probing
    const recent = probed && Date.now() - probed.at < (opts.probeTtlMs ?? 12 * 3600_000) && (version === undefined || probed.version === version)
    if (!force && recent) return Promise.resolve()
    const bin = bins().claude
    if (!bin) return Promise.resolve()
    probing = (async () => {
      const v = version ?? firstLine((await run(bin, ['--version'], { cwd: tmpdir(), env: childEnv(bin), timeoutMs: 15_000 })).stdout)
      const results = await probeClaude(bin, ['', ...claudeCandidates().map(([id]) => id)])
      probed = { at: Date.now(), version: v, results }
    })()
      .catch(() => {})
      .finally(() => {
        probing = null
        cached = null
      })
    // the next list shows that it is checking
    cached = null
    return probing
  }

  async function detect(): Promise<ModelSource[]> {
    const b = bins()
    const out: ModelSource[] = []
    const claude: ModelSource = {
      id: 'claude-code',
      kind: 'agent',
      name: 'Claude Code',
      vendor: 'Anthropic',
      available: false,
      detail: 'not installed',
      models: [],
      efforts: CLAUDE_EFFORTS,
    }
    if (b.claude) {
      const v = await run(b.claude, ['--version'], { cwd: tmpdir(), env: childEnv(b.claude), timeoutMs: 15_000 })
      claude.available = v.code === 0
      claude.detail = v.code === 0 ? firstLine(v.stdout) : firstLine(v.stderr) || 'does not start'
    }
    if (claude.available) {
      if (opts.probe) void probeNow(false, claude.detail)
      const seen = (id: string) => {
        const r = probed?.version === claude.detail ? probed.results.get(id) : undefined
        return r ? { available: r.ok, ...(r.detail ? { detail: r.detail } : {}), ...(r.needs ? { needs: r.needs } : {}) } : {}
      }
      claude.models = [{ id: '', name: '', efforts: CLAUDE_EFFORTS, ...seen('') }, ...claudeCandidates().map(([id, name]) => ({ id, name, efforts: CLAUDE_EFFORTS, ...seen(id) }))]
      claude.checking = !!probing
    }
    out.push(claude)

    const codex: ModelSource = {
      id: 'codex',
      kind: 'agent',
      name: 'Codex',
      vendor: 'OpenAI',
      available: false,
      detail: 'not installed',
      models: [{ id: '', name: '' }],
      efforts: ['', 'low', 'medium', 'high'],
    }
    if (b.codex) {
      const [v, s] = await Promise.all([
        run(b.codex, ['--version'], { cwd: tmpdir(), env: childEnv(b.codex), timeoutMs: 15_000 }),
        run(b.codex, ['login', 'status'], { cwd: tmpdir(), env: childEnv(b.codex), timeoutMs: 15_000 }),
      ])
      const said = s.stdout + s.stderr
      const signedIn = s.code === 0 && /logged in/i.test(said) && !/not logged in/i.test(said)
      codex.available = v.code === 0 && signedIn
      codex.detail = v.code !== 0 ? firstLine(v.stderr) || 'does not start' : signedIn ? firstLine(v.stdout) : 'not signed in (run: codex login)'
      // Codex lists its own models, each with the efforts it has
      if (codex.available) {
        const cat = await run(b.codex, ['debug', 'models'], { cwd: tmpdir(), env: childEnv(b.codex), timeoutMs: 20_000 })
        try {
          const all = new Set<string>([''])
          for (const m of JSON.parse(cat.stdout).models ?? []) {
            if (m?.visibility !== 'list' || typeof m.slug !== 'string' || !SAFE.test(m.slug)) continue
            const efforts = ['', ...(m.supported_reasoning_levels ?? []).map((x: any) => String(x?.effort ?? '')).filter((e: string) => /^[a-z]+$/.test(e))]
            efforts.forEach((e) => all.add(e))
            codex.models.push({ id: m.slug, name: String(m.display_name ?? m.slug), efforts })
          }
          codex.efforts = [...all]
          codex.models[0].efforts = codex.efforts
        } catch {
          /* an older Codex: its default model only */
        }
      }
    }
    out.push(codex)

    const ollama: ModelSource = { id: 'ollama', kind: 'local', name: 'Ollama', vendor: '', available: false, detail: 'not running', models: [], efforts: [] }
    try {
      const j = await getJson(ollamaUrl + '/api/tags', 1500)
      // its size beside the name: a 3B model rarely manages the agent's edits
      ollama.models = (j.models ?? []).map((m: any) => ({ id: String(m.name), name: String(m.name) + (m.details?.parameter_size ? ` · ${String(m.details.parameter_size)}` : '') }))
      ollama.available = ollama.models.length > 0
      ollama.detail = ollama.available ? ollamaUrl : 'no models (ollama pull …)'
    } catch {
      /* not running */
    }
    out.push(ollama)

    if (llmUrl) {
      const local = isLocalUrl(llmUrl)
      const src: ModelSource = {
        id: 'openai-compatible',
        kind: 'local',
        name: env.INKTRACE_LLM_NAME || 'OpenAI-compatible server',
        vendor: local ? '' : new URL(llmUrl).hostname,
        available: false,
        detail: llmUrl,
        models: [],
        efforts: [],
      }
      try {
        const headers: Record<string, string> = env.INKTRACE_LLM_API_KEY ? { authorization: 'Bearer ' + env.INKTRACE_LLM_API_KEY } : {}
        const j = await getJson(llmUrl + '/models', 3000, headers)
        src.models = (j.data ?? []).map((m: any) => ({ id: String(m.id), name: String(m.id) }))
        src.available = src.models.length > 0
      } catch (err) {
        src.detail = `${llmUrl}: ${String((err as Error).message)}`
      }
      out.push(src)
    }
    return out.sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id))
  }

  async function list(fresh = false) {
    if (fresh && opts.probe) await probeNow(true)
    if (!fresh && cached && Date.now() - cached.at < cacheMs) return cached.list
    cached = { at: Date.now(), list: await detect() }
    return cached.list
  }

  async function resolve(choice?: string | null) {
    const all = await list()
    for (const c of [parseChoice(choice), parseChoice(env.INKTRACE_AGENT_MODEL)]) {
      if (!c) continue
      const s = all.find((x) => x.id === c.source && x.available)
      if (s && (c.model === '' || s.kind === 'agent' || s.models.some((m) => m.id === c.model))) return { source: s, model: c.model || (s.kind === 'local' ? s.models[0]?.id ?? '' : '') }
    }
    const s = all.find((x) => x.available)
    return s ? { source: s, model: s.kind === 'local' ? s.models[0]?.id ?? '' : '' } : null
  }

  function check(req: CompleteRequest, s: ModelSource) {
    if (req.model && !SAFE.test(req.model)) throw new ModelError('invalid model name', 'bad_request')
    if (req.effort && !effortsOf(s, req.model ?? '').includes(req.effort)) throw new ModelError('invalid effort', 'bad_request')
    const m = s.models.find((x) => x.id === (req.model ?? ''))
    if (m?.available === false) throw new ModelError(`${m.name || s.name} is not available on this account: ${m.detail ?? ''}`.trim(), 'unavailable')
  }

  async function complete(sourceId: string, req: CompleteRequest): Promise<CompleteResult> {
    const s = (await list()).find((x) => x.id === sourceId)
    if (!s || !s.available) throw new ModelError(`${sourceId} is not available`, 'unavailable')
    check(req, s)
    const started = Date.now()
    const timeoutMs = req.timeoutMs ?? 300_000
    if (s.id === 'claude-code' || s.id === 'codex') {
      const b = bins()
      const bin = (s.id === 'claude-code' ? b.claude : b.codex)!
      const dir = await mkdtemp(path.join(tmpdir(), 'inktrace-model-'))
      const work = path.join(dir, 'work')
      await mkdir(work)
      try {
        if (s.id === 'claude-code') {
          const args = ['-p', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json', '--json-schema', JSON.stringify(req.schema), '--system-prompt', req.system]
          if (req.model) args.push('--model', req.model)
          if (req.effort) args.push('--effort', req.effort)
          const r = await run(bin, args, { cwd: work, env: childEnv(bin), input: req.prompt, timeoutMs, signal: req.signal })
          if (r.timedOut) throw new ModelError('Claude Code took too long', 'timeout')
          let out: any
          try {
            out = JSON.parse(r.stdout)
          } catch {
            throw new ModelError(firstLine(r.stderr) || firstLine(r.stdout) || 'Claude Code gave no answer', 'no_answer')
          }
          if (out.is_error || String(out.subtype ?? '').startsWith('error')) throw new ModelError(String(out.result || out.subtype || 'error').slice(0, 300), 'model_error')
          const data = out.structured_output ?? tryJson(out.result)
          if (data == null) throw new ModelError('the answer was not JSON', 'bad_answer')
          return { data, ms: Date.now() - started, costUsd: typeof out.total_cost_usd === 'number' ? out.total_cost_usd : undefined }
        }
        const schemaFile = path.join(dir, 'schema.json')
        const answer = path.join(dir, 'answer.json')
        await writeFile(schemaFile, JSON.stringify(req.schema))
        const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-s', 'read-only', '-C', work, '-c', 'features.shell_tool=false', '--output-schema', schemaFile, '-o', answer]
        if (req.model) args.push('-m', req.model)
        if (req.effort) args.push('-c', `model_reasoning_effort="${req.effort}"`)
        args.push('-')
        const input = `${req.system}\n\n${req.prompt}`
        const r = await run(bin, args, { cwd: work, env: childEnv(bin), input, timeoutMs, signal: req.signal })
        if (r.timedOut) throw new ModelError('Codex took too long', 'timeout')
        const text = existsSync(answer) ? await readFile(answer, 'utf8') : ''
        const data = tryJson(text)
        if (data == null) throw new ModelError(codexError(r.stderr, input) || 'Codex gave no answer', r.code === 0 ? 'bad_answer' : 'model_error')
        return { data, ms: Date.now() - started }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }

    const signal = req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    const model = req.model || s.models[0]?.id
    if (!model) throw new ModelError('no model', 'bad_request')
    const messages = [
      { role: 'system', content: req.system },
      { role: 'user', content: req.prompt },
    ]
    try {
      if (s.id === 'ollama') {
        const r = await http(ollamaUrl + '/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model, messages, format: req.schema, stream: true, options: { temperature: 0.2 } }),
          signal,
        })
        if (!r.ok) throw new ModelError(String(((await r.json().catch(() => ({}))) as any).error ?? r.status), 'model_error')
        const data = tryJson(await streamedText(r, 'ollama'))
        if (data == null) throw new ModelError('the answer was not JSON', 'bad_answer')
        return { data, ms: Date.now() - started }
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (env.INKTRACE_LLM_API_KEY) headers.authorization = 'Bearer ' + env.INKTRACE_LLM_API_KEY
      const r = await http(llmUrl + '/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages, stream: true, response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: req.schema } } }),
        signal,
      })
      if (!r.ok) {
        const j: any = await r.json().catch(() => ({}))
        throw new ModelError(String(j.error?.message ?? j.error ?? r.status), 'model_error')
      }
      const data = tryJson(await streamedText(r, 'openai'))
      if (data == null) throw new ModelError('the answer was not JSON', 'bad_answer')
      return { data, ms: Date.now() - started }
    } catch (err) {
      if (err instanceof ModelError) throw err
      if ((err as Error)?.name === 'TimeoutError') throw new ModelError(`${s.name} took too long`, 'timeout')
      throw new ModelError(String((err as Error)?.message ?? err), 'model_error')
    }
  }

  return { list, resolve, complete }
}

// ---------------------------------------------------------------- a person's own key

export type KeyProvider = 'anthropic' | 'openai' | 'openrouter' | 'compatible'

export interface ProviderKey {
  provider: KeyProvider
  apiKey: string
  /** for 'compatible': the server's address, ending in /v1 */
  baseUrl?: string | null
}

export const PROVIDERS: Record<KeyProvider, { name: string; vendor: string; base: string }> = {
  anthropic: { name: 'Anthropic API', vendor: 'Anthropic', base: 'https://api.anthropic.com' },
  openai: { name: 'OpenAI API', vendor: 'OpenAI', base: 'https://api.openai.com/v1' },
  openrouter: { name: 'OpenRouter', vendor: 'OpenRouter', base: 'https://openrouter.ai/api/v1' },
  compatible: { name: 'OpenAI-compatible', vendor: '', base: '' },
}

/** Who receives the text with this key: the company, or the host of a custom server ('' when it is this machine). */
export function keyVendor(k: Pick<ProviderKey, 'provider' | 'baseUrl'>) {
  if (k.provider !== 'compatible') return PROVIDERS[k.provider].vendor
  try {
    const h = new URL(k.baseUrl ?? '').hostname
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(h) ? '' : h
  } catch {
    return ''
  }
}

const baseOf = (k: ProviderKey) => (k.provider === 'compatible' ? String(k.baseUrl ?? '') : PROVIDERS[k.provider].base).replace(/\/+$/, '')

/** Claude models that decline some requests on safety grounds can fall back server-side to another model. */
const FALLBACK_MODELS = /^claude-(fable-5-[12]|opus-5-5|opus-5|sonnet-5-5)$/

/** The models a key can use, newest first; chat models only for OpenAI. */
export async function listKeyModels(k: ProviderKey, http: typeof fetch = fetch): Promise<ModelChoice[]> {
  if (k.provider === 'anthropic') {
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    const client = new Anthropic({ apiKey: k.apiKey, maxRetries: 1, timeout: 20_000, fetch: http })
    const out: ModelChoice[] = []
    try {
      for await (const m of client.models.list()) out.push({ id: m.id, name: m.display_name || claudeName(m.id), efforts: CLAUDE_EFFORTS })
    } catch (err) {
      throw keyError(err)
    }
    return out
  }
  const r = await http(baseOf(k) + '/models', { headers: { authorization: 'Bearer ' + k.apiKey }, signal: AbortSignal.timeout(20_000) }).catch((e) => {
    throw new ModelError(`cannot reach ${baseOf(k)}: ${String((e as Error).message)}`, 'unreachable')
  })
  if (r.status === 401 || r.status === 403) throw new ModelError('the key was refused', 'auth')
  if (!r.ok) throw new ModelError(`${baseOf(k)}/models answered ${r.status}`, 'model_error')
  const ids: string[] = ((await r.json()) as any).data?.map((m: any) => String(m.id)) ?? []
  const chat = k.provider === 'openai' ? ids.filter((id) => /^(gpt-|o\d|chatgpt)/.test(id) && !/(audio|realtime|tts|transcribe|search|image|embedding|instruct)/.test(id)) : ids
  return chat.sort().reverse().map((id) => ({ id, name: id, efforts: k.provider === 'openai' ? ['', 'low', 'medium', 'high'] : [] }))
}

function keyError(err: unknown): ModelError {
  const status = (err as { status?: number })?.status
  if (status === 401 || status === 403) return new ModelError('the key was refused', 'auth')
  if (status === 429) return new ModelError('rate limited by the provider; try again in a moment', 'rate_limited')
  if (status === 404) return new ModelError('this model is not available with this key', 'unavailable')
  const msg = (err as Error)?.message ?? String(err)
  return new ModelError(msg.slice(0, 300), 'model_error')
}

/** One call with a person's own key: JSON that fits the schema, parsed. */
export async function completeWithKey(k: ProviderKey, req: CompleteRequest, http: typeof fetch = fetch): Promise<CompleteResult> {
  const started = Date.now()
  const model = req.model ?? ''
  if (!model || !SAFE.test(model)) throw new ModelError('choose a model', 'bad_request')
  if (k.provider === 'anthropic') {
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    const client = new Anthropic({ apiKey: k.apiKey, maxRetries: 2, timeout: req.timeoutMs ?? 600_000, fetch: http })
    const effort = req.effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(req.effort) ? (req.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max') : undefined
    const params = {
      model,
      max_tokens: 64_000,
      system: req.system,
      messages: [{ role: 'user' as const, content: req.prompt }],
      output_config: { format: { type: 'json_schema' as const, schema: req.schema }, ...(effort ? { effort } : {}) },
    }
    let msg
    try {
      // streamed: long answers would otherwise hit request timeouts
      msg = FALLBACK_MODELS.test(model)
        ? await client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal: req.signal }).finalMessage()
        : await client.messages.stream(params, { signal: req.signal }).finalMessage()
    } catch (err) {
      throw keyError(err)
    }
    if (msg.stop_reason === 'refusal') throw new ModelError('the model declined this request', 'refused')
    if (msg.stop_reason === 'max_tokens') throw new ModelError('the answer was too long', 'too_long')
    const blocks = msg.content as ReadonlyArray<{ type: string; text?: string }>
    const text = blocks.map((b) => (b.type === 'text' ? b.text ?? '' : '')).join('')
    const data = tryJson(text)
    if (data == null) throw new ModelError('the answer was not JSON', 'bad_answer')
    return { data, ms: Date.now() - started }
  }
  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.prompt },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: req.schema } },
    // streamed: a long think would otherwise hit fetch's five-minute wait for headers
    stream: true,
  }
  if (req.effort) body.reasoning_effort = req.effort
  const signal = req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(req.timeoutMs ?? 600_000)]) : AbortSignal.timeout(req.timeoutMs ?? 600_000)
  let r: Response
  try {
    r = await http(baseOf(k) + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + k.apiKey }, body: JSON.stringify(body), signal })
  } catch (err) {
    if ((err as Error)?.name === 'TimeoutError') throw new ModelError('the model took too long', 'timeout')
    throw new ModelError(String((err as Error)?.message ?? err), 'unreachable')
  }
  if (r.status === 401 || r.status === 403) throw new ModelError('the key was refused', 'auth')
  if (!r.ok) {
    const j: any = await r.json().catch(() => ({}))
    throw new ModelError(String(j.error?.message ?? j.error ?? r.status).slice(0, 300), r.status === 429 ? 'rate_limited' : 'model_error')
  }
  let text: string
  try {
    text = await streamedText(r, 'openai')
  } catch (err) {
    if (err instanceof ModelError) throw err
    if ((err as Error)?.name === 'TimeoutError') throw new ModelError('the model took too long', 'timeout')
    throw new ModelError(String((err as Error)?.message ?? err), 'unreachable')
  }
  const data = tryJson(text)
  if (data == null) throw new ModelError('the answer was not JSON', 'bad_answer')
  return { data, ms: Date.now() - started }
}
