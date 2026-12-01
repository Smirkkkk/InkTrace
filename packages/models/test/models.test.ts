import { describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { codexError, createSources, parseChoice, streamedText, type Runner } from '../src'

/** a fake home with `claude` and `codex` on its PATH, and a runner that records calls */
function setup(reply: (cmd: string, args: string[], input?: string) => { code: number; stdout: string; stderr?: string; answer?: string }, extra: { probe?: boolean; cacheMs?: number } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'inktrace-models-'))
  const bin = path.join(home, 'bin')
  for (const name of ['claude', 'codex']) {
    const p = path.join(bin, name)
    mkdirSync(bin, { recursive: true })
    writeFileSync(p, '#!/bin/sh\n')
    chmodSync(p, 0o755)
  }
  const calls: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv; input?: string; cwd: string }> = []
  const run: Runner = async (cmd, args, o) => {
    calls.push({ cmd, args, env: o.env, input: o.input, cwd: o.cwd })
    const r = reply(path.basename(cmd), args, o.input)
    // codex writes its answer to the -o file
    const out = args.indexOf('-o')
    if (out >= 0 && r.answer !== undefined) writeFileSync(args[out + 1], r.answer)
    return { code: r.code, stdout: r.stdout, stderr: r.stderr ?? '', timedOut: false }
  }
  const noOllama = (async () => {
    throw new Error('offline')
  }) as unknown as typeof fetch
  const env = { PATH: bin, HOME: home, INKTRACE_WORKER_TOKEN: 'secret', DATABASE_URL: 'postgres://x' }
  return { sources: createSources({ env, home, run, fetch: noOllama, ...extra }), calls }
}

const schema = { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'], additionalProperties: false }

describe('model sources', () => {
  it('parses source:model, keeping colons in model names', () => {
    expect(parseChoice('ollama:qwen2.5:3b')).toEqual({ source: 'ollama', model: 'qwen2.5:3b' })
    expect(parseChoice('claude-code')).toEqual({ source: 'claude-code', model: '' })
    expect(parseChoice('')).toBeNull()
  })

  it('finds signed-in agents, and runs Claude Code with no tools, no settings and a minimal environment', async () => {
    const { sources, calls } = setup((cmd, args) => {
      if (args[0] === '--version') return { code: 0, stdout: cmd === 'claude' ? '2.1.263 (Claude Code)' : 'codex-cli 0.153.4' }
      if (args[0] === 'login') return { code: 0, stdout: 'Logged in using ChatGPT' }
      return { code: 0, stdout: JSON.stringify({ is_error: false, result: '', structured_output: { reply: 'ok' }, total_cost_usd: 0.01 }) }
    })
    const list = await sources.list()
    expect(list.map((s) => [s.id, s.available])).toEqual([
      ['claude-code', true],
      ['codex', true],
      ['ollama', false],
    ])
    expect((await sources.resolve(null))?.source.id).toBe('claude-code')
    expect((await sources.resolve('codex'))?.source.id).toBe('codex')

    const r = await sources.complete('claude-code', { model: 'claude-opus-5-5', effort: 'high', system: 'SYS', prompt: 'the paper text', schema })
    expect(r.data).toEqual({ reply: 'ok' })
    expect(r.costUsd).toBe(0.01)
    const c = calls.at(-1)!
    expect(c.args).toEqual(expect.arrayContaining(['-p', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--model', 'claude-opus-5-5', '--effort', 'high', '--system-prompt', 'SYS']))
    expect(c.args[c.args.indexOf('--tools') + 1]).toBe('')
    expect(c.args[c.args.indexOf('--setting-sources') + 1]).toBe('')
    expect(c.input).toBe('the paper text')
    expect(c.env.INKTRACE_WORKER_TOKEN).toBeUndefined()
    expect(c.env.DATABASE_URL).toBeUndefined()
    expect(c.cwd).toMatch(/inktrace-model-/)
  })

  it('runs Codex with its shell off in a read-only sandbox, and reads the answer file', async () => {
    const { sources, calls } = setup((cmd, args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'v' }
      if (args[0] === 'login') return { code: 0, stdout: 'Logged in' }
      return { code: 0, stdout: '', answer: JSON.stringify({ reply: 'done' }) }
    })
    const r = await sources.complete('codex', { system: 'SYS', prompt: 'P', schema, effort: 'low' })
    expect(r.data).toEqual({ reply: 'done' })
    const c = calls.at(-1)!
    expect(c.args.slice(0, 1)).toEqual(['exec'])
    expect(c.args).toEqual(expect.arrayContaining(['--ephemeral', '--ignore-user-config', '-s', 'read-only', 'features.shell_tool=false', 'model_reasoning_effort="low"']))
    expect(c.input).toBe('SYS\n\nP')
  })

  it('refuses unknown efforts and odd model names, and reports a CLI that is not signed in', async () => {
    const { sources } = setup((_cmd, args) => (args[0] === 'login' ? { code: 1, stdout: 'Not logged in' } : { code: 0, stdout: 'v' }))
    const list = await sources.list()
    expect(list.find((s) => s.id === 'codex')?.available).toBe(false)
    await expect(sources.complete('claude-code', { system: '', prompt: '', schema, effort: 'turbo' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(sources.complete('claude-code', { system: '', prompt: '', schema, model: '--dangerously-skip-permissions' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(sources.complete('codex', { system: '', prompt: '', schema })).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('lists exact Claude and Codex models, and finds out which ones this account can use', async () => {
    const catalog = {
      models: [
        { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }] },
        { slug: 'gpt-5.6-luna', display_name: 'GPT-5.6-Luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
        { slug: 'hidden-one', display_name: 'Hidden', visibility: 'hide', supported_reasoning_levels: [] },
      ],
    }
    let probes = 0
    const { sources } = setup((cmd, args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'v' }
      if (args[0] === 'login') return { code: 0, stdout: 'Logged in' }
      if (args[0] === 'debug') return { code: 0, stdout: JSON.stringify(catalog) }
      if (cmd === 'claude') {
        probes++
        const m = args.includes('--model') ? args[args.indexOf('--model') + 1] : ''
        if (m === 'claude-fable-5-2') return { code: 0, stdout: JSON.stringify({ is_error: true, result: 'model not available on your plan' }) }
        if (m === 'claude-opus-5-5') return { code: 0, stdout: JSON.stringify({ is_error: true, result: 'API Error: 400 Claude Code 2.1.263 does not support this model; version 2.1.280 or newer is required.' }) }
        // Claude Code adds a small call of its own with an older Haiku; its default here is Opus 5 with 1M context
        const used = m || 'claude-opus-5[1m]'
        return { code: 0, stdout: JSON.stringify({ is_error: false, result: 'OK', modelUsage: { 'claude-haiku-4-5-20251001': {}, [used]: {} } }) }
      }
      return { code: 0, stdout: '' }
    }, { probe: true })
    const first = (await sources.list(true)).find((x) => x.id === 'claude-code')!
    expect(probes).toBeGreaterThan(5)
    const by = new Map(first.models.map((m) => [m.id, m]))
    expect(by.get('claude-sonnet-5-5')).toMatchObject({ name: 'Sonnet 5.5', available: true })
    expect(by.get('claude-fable-5-2')).toMatchObject({ available: false, detail: 'model not available on your plan' })
    expect(by.get('claude-opus-5-5')).toMatchObject({ available: false, needs: '2.1.280' })
    expect(by.get('')?.detail).toBe('Opus 5 (1M)')
    await expect(sources.complete('claude-code', { model: 'claude-fable-5-2', system: '', prompt: '', schema })).rejects.toMatchObject({ code: 'unavailable' })

    const codex = (await sources.list()).find((x) => x.id === 'codex')!
    expect(codex.models.map((m) => m.id)).toEqual(['', 'gpt-6-astra', 'gpt-5.6-luna'])
    expect(codex.models[1].efforts).toEqual(['', 'low', 'ultra'])
    // efforts belong to each model
    await expect(sources.complete('codex', { model: 'gpt-5.6-luna', effort: 'ultra', system: '', prompt: '', schema })).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('checks the Claude models again when Claude Code updates', async () => {
    let version = '2.1.104 (Claude Code)'
    let probes = 0
    const { sources } = setup((cmd, args) => {
      if (args[0] === '--version') return { code: 0, stdout: version }
      if (cmd === 'claude') {
        probes++
        const m = args.includes('--model') ? args[args.indexOf('--model') + 1] : ''
        if (m === 'claude-opus-5-5' && version.startsWith('2.1.104')) return { code: 0, stdout: JSON.stringify({ is_error: true, result: 'API Error: 400 Claude Code 2.1.104 does not support this model; version 2.1.280 or newer is required.' }) }
        return { code: 0, stdout: JSON.stringify({ is_error: false, result: 'OK', modelUsage: { [m || 'claude-opus-5-5']: {} } }) }
      }
      return { code: 1, stdout: '' }
    }, { probe: true, cacheMs: 0 })
    const claude = async (fresh = false) => (await sources.list(fresh)).find((x) => x.id === 'claude-code')!
    const opus = async () => (await claude()).models.find((m) => m.id === 'claude-opus-5-5')
    expect((await claude(true)).models.find((m) => m.id === 'claude-opus-5-5')).toMatchObject({ available: false, needs: '2.1.280' })
    const first = probes

    // updated: the old answer is not shown, and the models are checked again without being asked
    version = '2.1.326 (Claude Code)'
    const during = await claude()
    expect(during.checking).toBe(true)
    expect(during.models.find((m) => m.id === 'claude-opus-5-5')?.available).toBeUndefined()
    for (let i = 0; i < 100 && (await claude()).checking; i++) await new Promise((r) => setTimeout(r, 10))
    expect(await opus()).toMatchObject({ available: true })
    expect(probes).toBeGreaterThan(first)

    // the same version is not checked again until someone asks
    const second = probes
    await sources.list()
    await sources.list()
    expect(probes).toBe(second)
  })

  it("reports Codex's own error, not its banner", () => {
    const banner = 'OpenAI Codex v0.153.4\n--------\nworkdir: /tmp/w\nmodel: gpt-6.2-sol\nprovider: openai\napproval: never\nsandbox: read-only\nreasoning effort: none\nsession id: 01a\n--------\nuser\nFix the abstract.\n'
    expect(codexError(banner + 'ERROR: unexpected status 400 Bad Request: model gpt-6.2-sol needs a newer Codex\n', 'Fix the abstract.')).toBe('ERROR: unexpected status 400 Bad Request: model gpt-6.2-sol needs a newer Codex')
    expect(codexError(banner + 'stream disconnected before completion\n', 'Fix the abstract.')).toBe('stream disconnected before completion')
    expect(codexError(banner, 'Fix the abstract.')).toBe('')
    expect(codexError('')).toBe('')
  })

  it('talks to Ollama on this server', async () => {
    const seen: any[] = []
    const fetcher = (async (url: string, init?: any) => {
      seen.push({ url, body: init?.body ? JSON.parse(init.body) : null })
      if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3:32b' }] }))
      return new Response(JSON.stringify({ message: { content: '{"reply":"hi"}' } }))
    }) as unknown as typeof fetch
    const s = createSources({ env: { PATH: '/nonexistent' }, home: '/nonexistent', fetch: fetcher, run: async () => ({ code: 1, stdout: '', stderr: '', timedOut: false }) })
    const list = await s.list()
    const o = list.find((x) => x.id === 'ollama')!
    expect(o.available).toBe(true)
    expect(o.vendor).toBe('')
    expect((await s.resolve(null))?.model).toBe('qwen3:32b')
    const r = await s.complete('ollama', { system: 'S', prompt: 'P', schema })
    expect(r.data).toEqual({ reply: 'hi' })
    expect(seen.at(-1).body.format).toEqual(schema)
    expect(seen.at(-1).body.stream).toBe(true)
  })

  it('reads answers streamed in pieces, so a slow model is not cut off waiting for headers', async () => {
    const piece = (t: string) => JSON.stringify({ message: { content: t }, done: false })
    expect(await streamedText(new Response([piece('{"reply":'), piece('"hi"}'), JSON.stringify({ done: true })].join('\n')), 'ollama')).toBe('{"reply":"hi"}')
    const sse = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`
    expect(await streamedText(new Response(sse('{"reply":') + sse('"hi"}') + 'data: [DONE]\n\n'), 'openai')).toBe('{"reply":"hi"}')
    // a server that answers whole anyway
    expect(await streamedText(new Response(JSON.stringify({ choices: [{ message: { content: '{"a":1}' } }] })), 'openai')).toBe('{"a":1}')
    // an error in the middle of the stream
    await expect(streamedText(new Response(sse('{"re') + `data: ${JSON.stringify({ error: { message: 'overloaded' } })}\n\n`), 'openai')).rejects.toThrow('overloaded')
  })
})
