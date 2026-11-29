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
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

export type SourceKind = 'agent' | 'local'

export interface ModelChoice {
  /** '' is the source's own default */
  id: string
  name: string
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

  const findBin = (name: string, override?: string) => {
    if (override) return existsSync(override) ? override : null
    const dirs = [...String(env.PATH ?? '').split(':'), path.join(home, '.local/bin'), path.join(home, '.npm-global/bin'), '/usr/local/bin', '/usr/bin']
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
      models: [
        { id: '', name: '' },
        { id: 'opus', name: 'Opus' },
        { id: 'sonnet', name: 'Sonnet' },
        { id: 'haiku', name: 'Haiku' },
      ],
      efforts: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
    }
    if (b.claude) {
      const v = await run(b.claude, ['--version'], { cwd: tmpdir(), env: childEnv(b.claude), timeoutMs: 15_000 })
      claude.available = v.code === 0
      claude.detail = v.code === 0 ? firstLine(v.stdout) : firstLine(v.stderr) || 'does not start'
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
    }
    out.push(codex)

    const ollama: ModelSource = { id: 'ollama', kind: 'local', name: 'Ollama', vendor: '', available: false, detail: 'not running', models: [], efforts: [] }
    try {
      const j = await getJson(ollamaUrl + '/api/tags', 1500)
      ollama.models = (j.models ?? []).map((m: any) => ({ id: String(m.name), name: String(m.name) }))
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
    if (req.effort && !s.efforts.includes(req.effort)) throw new ModelError('invalid effort', 'bad_request')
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
        const r = await run(bin, args, { cwd: work, env: childEnv(bin), input: `${req.system}\n\n${req.prompt}`, timeoutMs, signal: req.signal })
        if (r.timedOut) throw new ModelError('Codex took too long', 'timeout')
        const text = existsSync(answer) ? await readFile(answer, 'utf8') : ''
        const data = tryJson(text)
        if (data == null) throw new ModelError(firstLine(r.stderr) || 'Codex gave no answer', r.code === 0 ? 'bad_answer' : 'model_error')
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
          body: JSON.stringify({ model, messages, format: req.schema, stream: false, options: { temperature: 0.2 } }),
          signal,
        })
        const j: any = await r.json()
        if (!r.ok) throw new ModelError(String(j.error ?? r.status), 'model_error')
        const data = tryJson(j.message?.content)
        if (data == null) throw new ModelError('the answer was not JSON', 'bad_answer')
        return { data, ms: Date.now() - started }
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (env.INKTRACE_LLM_API_KEY) headers.authorization = 'Bearer ' + env.INKTRACE_LLM_API_KEY
      const r = await http(llmUrl + '/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages, response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: req.schema } } }),
        signal,
      })
      const j: any = await r.json()
      if (!r.ok) throw new ModelError(String(j.error?.message ?? j.error ?? r.status), 'model_error')
      const data = tryJson(j.choices?.[0]?.message?.content)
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
