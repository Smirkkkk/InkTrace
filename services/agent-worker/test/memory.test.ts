/**
 * The agent keeps the person's conversation and preferences in mind, and decides
 * on proposals when asked in words: a card to confirm, or at once when the person said so.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import type { ModelSource, ModelSources } from '@inktrace/models'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { runEdit, runRevise } from '../src/agent'
import { httpApi, yjsRuntime } from '../src/worker'

const WORKER = 'memory-worker'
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
const MAIN = '\\documentclass{article}\n\\begin{document}\nResults improved from 2019—2021 across sites.\n\nThe method—simple and fast—works well.\n\\end{document}\n'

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
/** the worker takes the next task and runs it with the scripted model */
async function work() {
  const task = (await httpApi(base, WORKER).claim())!
  const run = task.kind === 'revise' ? runRevise : runEdit
  return run(httpApi(base, WORKER), yjsRuntime(base.replace('http', 'ws') + '/v1/rooms'), task, { stepMs: 0, models })
}
const pending = async (docId: string) => ((await api(`/v1/docs/${docId}/proposals`)).proposals as any[]).filter((p) => p.status === 'pending')
/** the P numbers of the listed proposals whose new text matches */
const pick = (prompt: string, after: RegExp) =>
  prompt
    .split('\n')
    .map((l) => /^(P\d+) · .*→ "(.*)"/.exec(l))
    .filter((m) => m && after.test(m[2]))
    .map((m) => m![1])

describe('the agent remembers', () => {
  beforeAll(async () => {
    app = createApp(new MemoryStore(), { secret: 'mem', workerToken: WORKER, dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-mem-')), assetsDir: path.join(__dirname, '../../server/assets'), devLogin: true, models, log: () => {} })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
    token = (await api('/v1/dev/login', { name: 'Writer' })).token
  })
  afterAll(async () => {
    await app?.close()
  })

  it('keeps the conversation and preferences, and decides on proposals when asked in words', async () => {
    const { document } = await api('/v1/projects/import?filename=paper.zip', zipSync({ 'paper/main.tex': strToU8(MAIN) }))
    const docId = document.id as string

    // 1. a request: no dashes
    answers.push(() => ({
      reply: 'Replaced the dashes.',
      edits: [
        { path: 'main.tex', find: 'from 2019—2021 across', replace: 'from 2019 to 2021 across', why: 'no dash' },
        { path: 'main.tex', find: 'The method—simple and fast—works well.', replace: 'The method, simple and fast, works well.', why: 'no dash' },
      ],
      files: [],
      decisions: [],
      remember: [],
    }))
    await api(`/v1/docs/${docId}/chat`, { text: 'I do not like dashes, replace them all', mode: 'review' })
    await work()
    const first = await pending(docId)
    const range = first.find((p) => /to/.test(p.after))!
    expect(range).toBeTruthy()

    // 2. rejected with a note; the agent proposes it again and learns the preference
    answers.push(() => ({ reply: 'Used an en dash.', edits: [{ path: 'main.tex', find: '2019—2021', replace: '2019–2021', why: 'a range' }], files: [], decisions: [], remember: ['Year ranges take an en dash (–), not "to"'] }))
    await api(`/v1/proposals/${range.id}/reject`, { comment: 'this is a range: use an en dash, not "to"' })
    await work()
    expect((await api('/v1/me/memory')).memories).toMatchObject([{ text: 'Year ranges take an en dash (–), not "to"', source: 'learned' }])

    // 3. "accept the two in the second sentence": the prompt carries all of it; a card waits
    answers.push((prompt) => ({ reply: 'Picked out the two commas.', edits: [], files: [], decisions: [{ ids: pick(prompt, /^, $/), action: 'accept', comment: '' }], remember: [] }))
    await api(`/v1/docs/${docId}/chat`, { text: 'accept the two in the sentence about the method', mode: 'review' })
    await work()
    const asked = prompts[prompts.length - 1]
    expect(asked).toContain('Preferences of Writer (for all their papers):\n- Year ranges take an en dash (–), not "to"')
    expect(asked).toContain('Conversation so far between Writer and you in this paper (oldest first):')
    expect(asked).toContain('I do not like dashes, replace them all')
    expect(asked).toContain('with the note: this is a range: use an en dash, not "to"')
    expect(asked).toMatch(/Pending proposals \(decide on them only if the request asks to\):\nP1 · main\.tex:\d+ · /)
    expect(asked).not.toContain('accept the two in the sentence about the method\n\nConversation') // the request itself is not history
    const card = ((await api(`/v1/docs/${docId}/chat`)).messages as any[]).find((m) => m.data?.plan)
    expect(card.text).toBe('Picked out the two commas.')
    expect(card.data.plan).toMatchObject({ status: 'waiting', items: [{ action: 'accept' }] })
    expect(card.data.plan.items[0].ids).toHaveLength(2)
    expect(await pending(docId)).toHaveLength(3) // nothing decided yet

    // confirmed: both accepted, once
    const done = (await api(`/v1/docs/${docId}/plans/${card.id}`, { action: 'confirm' })).message
    expect(done.data.plan).toMatchObject({ status: 'done', by_name: 'Writer', result: { accepted: 2, rejected: 0, failed: 0 } })
    expect((await api(`/v1/docs/${docId}/files?content=1`)).files.find((f: any) => f.path === 'main.tex').text).toContain('The method, simple and fast, works well.')
    await expect(api(`/v1/docs/${docId}/plans/${card.id}`, { action: 'confirm' })).rejects.toMatchObject({ status: 409 })

    // 4. "go ahead" mode: rejected at once, the reason kept as a note, no redo started
    const tasksBefore = (await api(`/v1/docs/${docId}/tasks`)).tasks.length
    answers.push((prompt) => ({ reply: 'Rejected it.', edits: [], files: [], decisions: [{ ids: pick(prompt, /–/), action: 'reject', comment: 'keep it as it was' }], remember: [] }))
    await api(`/v1/docs/${docId}/chat`, { text: 'reject the en dash one, keep it as it was', mode: 'review', decide: 'auto' })
    await work()
    // the history says what became of the card, and leaves out "I've asked …"
    const later = prompts[prompts.length - 1]
    expect(later).toContain('Picked out the two commas. [a card of these decisions: confirmed; 2 accepted, 0 rejected]')
    expect(later).not.toContain("OK, I've asked")
    expect(await pending(docId)).toHaveLength(0)
    const all = (await api(`/v1/docs/${docId}/proposals`)).proposals as any[]
    expect(all.find((p) => p.after === '–')).toMatchObject({ status: 'rejected', comment: 'keep it as it was' })
    expect((await api(`/v1/docs/${docId}/tasks`)).tasks.length).toBe(tasksBefore + 1) // only the request itself
    const auto = ((await api(`/v1/docs/${docId}/chat`)).messages as any[]).filter((m) => m.data?.plan).pop()
    expect(auto.data.plan).toMatchObject({ status: 'done', result: { rejected: 1 } })
  })

  it('lets a person see, add and remove what it keeps in mind', async () => {
    const said = (await api('/v1/me/memory', { text: 'Keep claims cautious.' })).memories as any[]
    expect(said.map((m) => [m.text, m.source])).toContainEqual(['Keep claims cautious.', 'said'])
    // the same thing again is not kept twice
    expect((await api('/v1/me/memory', { text: 'keep claims cautious' })).memories).toHaveLength(said.length)
    const id = said.find((m) => m.text === 'Keep claims cautious.').id
    expect(((await api(`/v1/me/memory/${id}/delete`, {})).memories as any[]).some((m) => m.id === id)).toBe(false)
    // someone else's are theirs
    const mine = token
    token = (await api('/v1/dev/login', { name: 'Other' })).token
    expect((await api('/v1/me/memory')).memories).toEqual([])
    token = mine
  })
})
