/**
 * The agent is each person's own: their API keys (kept sealed on the server,
 * used only for their requests) and the agent on their own computer (a
 * personal token that reaches only their tasks for "my computer").
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ModelSource, ModelSources } from '@inktrace/models'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { runEdit } from '../src/agent'
import { httpApi, yjsRuntime } from '../src/worker'

const WORKER = 'own-worker'
const S1 = '本文研究多人与 agent 共同编辑正式文档时的修改追踪问题。'
const S1b = '本文研究多人与 agent 协作编辑正式文档时如何追踪修改。'

// a stand-in for an OpenAI-compatible provider: checks the key, answers with one edit
const seen: Array<{ path: string; auth: string; body: any }> = []
const provider = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    seen.push({ path: req.url ?? '', auth: String(req.headers.authorization ?? ''), body: raw ? JSON.parse(raw) : null })
    if (req.headers.authorization !== 'Bearer sk-test-123456') return void res.writeHead(401).end('{}')
    res.setHeader('content-type', 'application/json')
    if (req.url?.endsWith('/models')) return void res.end(JSON.stringify({ data: [{ id: 'lab-model-a' }, { id: 'lab-model-b' }] }))
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ reply: '改好了', edits: [{ path: 'main.tex', find: S1, replace: S1b, why: 'shorter' }] }) } }] }))
  })
})

// the models on "this person's computer"
const LOCAL: ModelSource = { id: 'mine', kind: 'agent', name: 'My CLI', vendor: 'Somewhere', available: true, detail: '', models: [{ id: '', name: '' }, { id: 'm1', name: 'M1' }], efforts: [''] }
const localModels: ModelSources = {
  list: async () => [LOCAL],
  resolve: async () => ({ source: LOCAL, model: '' }),
  complete: async () => ({ data: { reply: '', edits: [{ path: 'main.tex', find: S1, replace: S1b, why: 'local' }] }, ms: 1 }),
}

let app: ReturnType<typeof createApp>
let base = ''
let providerUrl = ''
let runtime: ReturnType<typeof yjsRuntime>

beforeAll(async () => {
  await new Promise<void>((r) => provider.listen(0, '127.0.0.1', () => r()))
  providerUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`
  // no server models at all: everything here is people's own
  app = createApp(new MemoryStore(), { secret: 'own', workerToken: WORKER, dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-own-')), assetsDir: path.join(__dirname, '../../server/assets'), devLogin: true, models: null, allowPrivateModels: true, log: () => {} })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  runtime = yjsRuntime(base.replace('http', 'ws') + '/v1/rooms')
})
afterAll(async () => {
  await app?.close()
  provider.close()
})

async function call(p: string, body?: unknown, token?: string) {
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'accept-language': 'zh-CN', 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: r.status, body: await r.json() }
}
const person = async (name: string) => (await call('/v1/dev/login', { name })).body.token as string
async function sample(token: string) {
  return (await call('/v1/projects', { template: 'sample' }, token)).body.document.id as string
}

describe("a person's own API key", () => {
  it('is checked, kept sealed, used only for their requests, and never shown again', async () => {
    const me = await person('甲')
    const bad = await call('/v1/me/keys', { provider: 'compatible', base_url: providerUrl, key: 'sk-wrong-000000' }, me)
    expect(bad.status).toBe(400)
    const added = await call('/v1/me/keys', { provider: 'compatible', base_url: providerUrl, key: 'sk-test-123456', label: 'lab' }, me)
    expect(added.status).toBe(200)
    expect(added.body.key.models.map((m: any) => m.id)).toEqual(['lab-model-b', 'lab-model-a'])
    expect(JSON.stringify(added.body)).not.toContain('sk-test-123456')
    expect(added.body.key.last4).toBe('3456')
    const listed = await call('/v1/me/keys', undefined, me)
    expect(JSON.stringify(listed.body)).not.toContain('sk-test')

    const docId = await sample(me)
    const choice = `key:${added.body.key.id}:lab-model-a`
    const { body: chat } = await call(`/v1/docs/${docId}/chat`, { text: '精简摘要', mode: 'review', model: choice }, me)
    expect(chat.messages[1].text).toContain('OpenAI-compatible')
    const w = httpApi(base, WORKER)
    const task = (await w.claim())!
    expect(task.params).toMatchObject({ where: 'key', model: 'lab-model-a' })
    expect(JSON.stringify(task.params)).not.toContain('sk-test')
    const r = await runEdit(w, runtime, task, { stepMs: 0, models: localModels })
    expect(r.status).toBe('completed')
    const ask = seen.filter((s) => s.path.endsWith('/chat/completions')).at(-1)!
    expect(ask.auth).toBe('Bearer sk-test-123456')
    expect(ask.body.model).toBe('lab-model-a')
    expect(ask.body.response_format.type).toBe('json_schema')
    const props = (await call(`/v1/docs/${docId}/proposals`, undefined, me)).body.proposals
    expect(props.length).toBeGreaterThan(0)

    // someone else can't use it, and the credential goes only to the server's worker, only while the task runs
    const other = await person('乙')
    const theirDoc = await sample(other)
    const refused = await call(`/v1/docs/${theirDoc}/chat`, { text: '精简摘要', model: choice }, other)
    expect(refused.body.messages[1].text).toContain('这把 key 已经删除了')
    expect((await call(`/v1/tasks/${task.id}/credential`, undefined, WORKER)).status).toBe(403)
  })

  it('refuses addresses on private networks unless the server allows them', async () => {
    const strict = createApp(new MemoryStore(), { secret: 's', workerToken: 'x', dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-own2-')), assetsDir: tmpdir(), devLogin: true, models: null, log: () => {} })
    await new Promise<void>((r) => strict.server.listen(0, '127.0.0.1', () => r()))
    const b = `http://127.0.0.1:${(strict.server.address() as { port: number }).port}`
    const t = (await (await fetch(b + '/v1/dev/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '丙' }) })).json()).token
    for (const url of [providerUrl, 'https://10.0.0.5/v1', 'https://localhost/v1', 'http://example.org/v1']) {
      const r = await fetch(b + '/v1/me/keys', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t }, body: JSON.stringify({ provider: 'compatible', base_url: url, key: 'sk-test-123456' }) })
      expect(r.status).toBe(400)
    }
    await strict.close()
  })
})

describe('the agent on my computer', () => {
  it('takes only its own person\'s tasks for "my computer", with the models that computer reported', async () => {
    const me = await person('丁')
    const docId = await sample(me)
    // before it is running, a request for it says so
    const early = await call(`/v1/docs/${docId}/chat`, { text: '精简摘要', model: 'local:mine:m1' }, me)
    expect(early.body.messages[1].text).toContain('没有连上')

    const { body: issued } = await call('/v1/me/agent/token', {}, me)
    expect(issued.token).toMatch(/^itk_/)
    const mine = issued.token as string
    const beat = await fetch(base + '/v1/agent/heartbeat', { method: 'POST', headers: { authorization: 'Bearer ' + mine, 'content-type': 'application/json' }, body: JSON.stringify({ host: 'laptop', sources: [LOCAL] }) })
    expect(beat.status).toBe(200)
    expect((await call(`/v1/docs/${docId}/agent`, undefined, me)).body.mine.local).toMatchObject({ online: true, host: 'laptop' })

    const { body: chat } = await call(`/v1/docs/${docId}/chat`, { text: '精简摘要', mode: 'review', model: 'local:mine:m1' }, me)
    expect(chat.messages[1].text).toContain('从你的电脑')
    // the server's worker leaves it alone; someone else's agent can't take it
    expect(await httpApi(base, WORKER).claim()).toBeNull()
    const other = await person('戊')
    const otherToken = (await call('/v1/me/agent/token', {}, other)).body.token as string
    expect(await httpApi(base, otherToken).claim()).toBeNull()

    const local = httpApi(base, mine)
    const task = (await local.claim())!
    expect(task.params).toMatchObject({ where: 'local', local_source: 'mine', model: 'm1', host: 'laptop' })
    expect((await call(`/v1/tasks/${task.id}/credential`, undefined, mine)).status).toBe(403)
    const r = await runEdit(local, runtime, task, { stepMs: 0, models: localModels })
    expect(r.status).toBe('completed')
    expect((await call(`/v1/docs/${docId}/proposals`, undefined, me)).body.proposals.length).toBeGreaterThan(0)

    // a new token replaces the old one
    await call('/v1/me/agent/token', {}, me)
    expect((await fetch(base + '/v1/worker/claim', { method: 'POST', headers: { authorization: 'Bearer ' + mine } })).status).toBe(401)
  })

  it('"detect again" reaches the agent on the computer, and keeps "needs a newer Claude Code"', async () => {
    const me = await person('己')
    const docId = await sample(me)
    const token = (await call('/v1/me/agent/token', {}, me)).body.token as string
    const beat = async (body: Record<string, unknown>) =>
      (await fetch(base + '/v1/agent/heartbeat', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ host: 'laptop', ...body }) })).json()
    const stale = { ...LOCAL, models: [{ id: '', name: '' }, { id: 'm1', name: 'M1', available: false, detail: 'too old', needs: '2.1.280' }, { id: 'm2', name: 'M2', needs: '1; rm -rf' }] }
    const local = async (fresh = false) => (await call(`/v1/docs/${docId}/agent${fresh ? '?fresh=1' : ''}`, undefined, me)).body.mine.local

    // an agent that can't be asked (an older one): nothing is requested, the page says to restart it
    await beat({ sources: [stale] })
    let agent = await local(true)
    expect(agent).toMatchObject({ can_rescan: false, rescanning: false })
    expect(agent.sources[0].models[1]).toMatchObject({ available: false, needs: '2.1.280' })
    expect(agent.sources[0].models[2].needs).toBeUndefined()

    // one that can: the request goes out once, with its next claim
    expect(await beat({ sources: [stale], can_rescan: true })).toEqual({ ok: true })
    expect(await local(true)).toMatchObject({ can_rescan: true, rescanning: true })
    let asked = ''
    const api = httpApi(base, token, { onClaim: (r) => void (typeof r.rescan === 'string' && (asked = r.rescan)) })
    await api.claim()
    expect(asked).toMatch(/^r/)
    expect((await beat({ sources: [{ ...stale, checking: true }], can_rescan: true })).rescan).toBeUndefined()
    agent = await local(true)
    expect(agent.rescanning).toBe(true)
    expect(agent.sources[0].checking).toBe(true)

    // it reports back with the same request: done, with what it found
    await beat({ sources: [LOCAL], can_rescan: true, rescanned: asked })
    agent = await local()
    expect(agent.rescanning).toBe(false)
    expect(agent.sources[0].checking).toBeUndefined()
    expect(agent.sources[0].models[1]).toEqual({ id: 'm1', name: 'M1' })
  })
})
