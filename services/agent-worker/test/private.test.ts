/**
 * Each person has their own conversation with a paper's agent: co-authors don't see it, and the
 * agent reads only the requester's. What the agent changes is in the paper for everyone.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import type { ModelSource, ModelSources } from '@inktrace/models'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { runEdit } from '../src/agent'
import { httpApi, yjsRuntime } from '../src/worker'

const WORKER = 'private-worker'
const SRC: ModelSource = { id: 'fake', kind: 'agent', name: 'Fake', vendor: 'Test Inc.', available: true, detail: 'test', models: [{ id: '', name: '' }], efforts: [''] }
const prompts: string[] = []
const answers: Array<(prompt: string) => unknown> = []
const models: ModelSources = {
  list: async () => [SRC],
  resolve: async () => ({ source: SRC, model: '' }),
  complete: async (_src, req) => {
    prompts.push(req.prompt)
    return { data: answers.shift()!(req.prompt), ms: 1 }
  },
}
const MAIN = '\\documentclass{article}\n\\begin{document}\nResults improved from 2019—2021 across sites.\n\nWe thank our colleagues.\n\\end{document}\n'

const store = new MemoryStore()
let app: ReturnType<typeof createApp>
let base = ''
let token = ''
async function api(p: string, body?: unknown) {
  const raw = body instanceof Uint8Array
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'accept-language': 'en', ...(raw ? {} : { 'content-type': 'application/json' }), authorization: 'Bearer ' + token },
    body: body === undefined ? undefined : raw ? (body as any) : JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) throw Object.assign(new Error(`${p}: ${r.status} ${j.error}`), { status: r.status })
  return j
}
async function work() {
  const task = (await httpApi(base, WORKER).claim())!
  return runEdit(httpApi(base, WORKER), yjsRuntime(base.replace('http', 'ws') + '/v1/rooms'), task, { stepMs: 0, models })
}
const said = async (docId: string) => ((await api(`/v1/docs/${docId}/chat`)).messages as any[]).filter((m) => m.role === 'user').map((m) => m.text)

describe('each person talks to the agent on their own', () => {
  beforeAll(async () => {
    app = createApp(store, { secret: 'priv', workerToken: WORKER, dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-priv-')), assetsDir: path.join(__dirname, '../../server/assets'), devLogin: true, models, log: () => {} })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  })
  afterAll(async () => {
    await app?.close()
  })

  it('keeps conversations apart, and the changes shared', async () => {
    const start = new Date(Date.now() - 1000).toISOString()
    const writer = await api('/v1/dev/login', { name: 'Writer' })
    const coauthor = await api('/v1/dev/login', { name: 'Coauthor' })
    token = writer.token
    const { project, document } = await api('/v1/projects/import?filename=paper.zip', zipSync({ 'paper/main.tex': strToU8(MAIN) }))
    const docId = document.id as string
    await store.addMember({ project_id: project.id, user_id: coauthor.user.id, role: 'editor', added_by: writer.user.id })

    // each asks for something
    answers.push(() => ({ reply: 'Replaced the dash.', edits: [{ path: 'main.tex', find: 'from 2019—2021 across', replace: 'from 2019 to 2021 across', why: 'no dash' }], files: [], decisions: [], remember: [] }))
    await api(`/v1/docs/${docId}/chat`, { text: 'I do not like dashes', mode: 'review' })
    await work()
    token = coauthor.token
    answers.push(() => ({ reply: 'Added the reviewers.', edits: [{ path: 'main.tex', find: 'We thank our colleagues.', replace: 'We thank our colleagues and the reviewers.', why: 'thanks' }], files: [], decisions: [], remember: [] }))
    await api(`/v1/docs/${docId}/chat`, { text: 'thank the reviewers too', mode: 'review' })
    await work()

    // each sees only their own conversation; both see both proposals
    expect(await said(docId)).toEqual(['thank the reviewers too'])
    token = writer.token
    expect(await said(docId)).toEqual(['I do not like dashes'])
    const pending = ((await api(`/v1/docs/${docId}/proposals`)).proposals as any[]).filter((p) => p.status === 'pending')
    expect(pending.map((p) => p.after).sort()).toEqual([' and the reviewers', ' to '].sort())

    // the agent reads the requester's conversation only, and says whose each proposal is
    answers.push((prompt) => ({
      reply: 'Picked out your dash change.',
      edits: [],
      files: [],
      decisions: [{ ids: prompt.split('\n').filter((l) => /→ " to "/.test(l)).map((l) => l.split(' ')[0]), action: 'accept', comment: '' }],
      remember: [],
    }))
    await api(`/v1/docs/${docId}/chat`, { text: 'accept my dash change', mode: 'review' })
    await work()
    const asked = prompts[prompts.length - 1]
    const talk = asked.split('Conversation so far between Writer and you in this paper (oldest first):\n')[1]?.split('\n\n')[0] ?? ''
    expect(talk).toContain('I do not like dashes')
    expect(talk).not.toContain('thank the reviewers too')
    expect(asked).toMatch(/→ " and the reviewers" .*· asked for by Coauthor/)
    expect(asked).not.toMatch(/→ " to " .*asked for by/)

    // the card is in Writer's conversation: Coauthor neither sees nor confirms it
    const card = ((await api(`/v1/docs/${docId}/chat`)).messages as any[]).find((m) => m.data?.plan)
    expect(card.data.plan.items[0].ids).toHaveLength(1)
    token = coauthor.token
    expect(((await api(`/v1/docs/${docId}/chat`)).messages as any[]).some((m) => m.data?.plan)).toBe(false)
    await expect(api(`/v1/docs/${docId}/plans/${card.id}`, { action: 'confirm' })).rejects.toMatchObject({ status: 404 })
    token = writer.token
    expect((await api(`/v1/docs/${docId}/plans/${card.id}`, { action: 'confirm' })).message.data.plan).toMatchObject({ status: 'done', result: { accepted: 1 } })

    // "stop" in words stops one's own task, not a co-author's
    const queued = (await api(`/v1/docs/${docId}/chat`, { text: 'shorten everything', mode: 'review' })).messages[1].task_id
    token = coauthor.token
    await api(`/v1/docs/${docId}/chat`, { text: 'stop', command: 'stop' })
    expect(((await api(`/v1/docs/${docId}/tasks`)).tasks as any[]).find((t) => t.id === queued).status).toBe('queued')
    token = writer.token
    await api(`/v1/docs/${docId}/chat`, { text: 'stop', command: 'stop' })
    expect(((await api(`/v1/docs/${docId}/tasks`)).tasks as any[]).find((t) => t.id === queued).status).toBe('cancelled')

    // the briefing still says what co-authors asked for, without their words
    const brief = await api(`/v1/me/briefing?since=${encodeURIComponent(start)}`)
    expect(brief.papers.find((p: any) => p.doc_id === docId).others).toEqual([{ name: 'Coauthor', edits: 0, asked: 1 }])
  })
})
