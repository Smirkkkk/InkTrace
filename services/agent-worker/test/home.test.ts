/**
 * A person's own agent works across all their papers: it reads them as that person may, hands
 * requests to the ones they may change (each done there by that paper's agent, as proposals),
 * and remembers what came of them. Long tasks go on after their worker stops, and hear what the
 * person says while they work.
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
import { runHome } from '../src/home'
import { httpApi, yjsRuntime, type WorkerApi } from '../src/worker'

const WORKER = 'home-worker'
const SRC: ModelSource = { id: 'fake', kind: 'agent', name: 'Fake', vendor: 'Test Inc.', available: true, detail: 'test', models: [{ id: '', name: '' }], efforts: [''] }
const prompts: string[] = []
const answers: Array<(prompt: string) => unknown> = []
const models: ModelSources = {
  list: async () => [SRC],
  resolve: async () => ({ source: SRC, model: '' }),
  complete: async (_src, req) => {
    prompts.push(req.prompt)
    return { data: await answers.shift()!(req.prompt), ms: 1 }
  },
}
const paper = (thanks: string) => `\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nSome text.\n\\section*{Acknowledgments}\n${thanks}\n\\end{document}\n`
const edit = (find: string, replace: string) => ({ reply: 'Added it.', edits: [{ path: 'main.tex', find, replace, why: 'grant' }], files: [], decisions: [], remember: [], actions: [] })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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
  if (!r.ok) throw new Error(`${p}: ${r.status} ${j.error}`)
  return j
}
const importPaper = async (name: string, text: string) => (await api(`/v1/projects/import?filename=${name}.zip`, zipSync({ [`${name}/main.tex`]: strToU8(text) }))) as { project: { id: string }; document: { id: string } }
/** the worker takes the next task and runs it with the scripted model */
async function work(w: WorkerApi = httpApi(base, WORKER)) {
  const task = (await w.claim())!
  expect(task).toBeTruthy()
  const opts = { stepMs: 0, models }
  const rt = yjsRuntime(base.replace('http', 'ws') + '/v1/rooms')
  if (task.kind === 'home') await runHome(w, task, opts)
  else if (task.kind === 'revise') await runRevise(w, rt, task, opts)
  else await runEdit(w, rt, task, opts)
  return task
}
const mainText = async (docId: string) => (await api(`/v1/docs/${docId}/files?content=1`)).files.find((f: any) => f.path === 'main.tex').text as string

describe("a person's own agent", () => {
  beforeAll(async () => {
    app = createApp(store, { secret: 'home', workerToken: WORKER, dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-home-')), assetsDir: path.join(__dirname, '../../server/assets'), devLogin: true, models, log: () => {}, taskStaleMs: 300 })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  })
  afterAll(async () => {
    await app?.close()
  })

  it('reads all their papers, hands requests to the ones they may change, and remembers what came of them', async () => {
    const start = new Date(Date.now() - 1000).toISOString()
    // a co-author's paper, shared with Writer to read only; and one Writer never sees
    const other = await api('/v1/dev/login', { name: 'Coauthor' })
    token = other.token
    const shared = await importPaper('shared', paper('We thank the shared funders.'))
    const hidden = await importPaper('hidden', paper('We thank nobody.'))
    // a request of theirs there (stopped before any worker takes it): the briefing counts it, without its words
    await api(`/v1/docs/${shared.document.id}/chat`, { text: 'thank the shared funders twice', mode: 'review' })
    await api(`/v1/docs/${shared.document.id}/chat`, { text: 'stop', command: 'stop' })
    const me = await api('/v1/dev/login', { name: 'Writer' })
    token = me.token
    await store.addMember({ project_id: shared.project.id, user_id: me.user.id, role: 'viewer', added_by: other.user.id })
    const A = await importPaper('chi', paper('We thank our colleagues.'))
    const B = await importPaper('tochi', paper('We thank the reviewers.'))

    const r = await api('/v1/home/chat', { text: 'add grant NSF-777 to the acknowledgements of all my papers' })
    expect(r.messages.map((m: any) => m.role)).toEqual(['user', 'agent'])

    // 1: it sees its papers (not the hidden one), and searches all of them
    answers.push((prompt) => {
      expect(prompt).toMatch(/D\d · "chi" · theirs · can edit/)
      expect(prompt).toMatch(/D\d · "tochi" · theirs · can edit/)
      expect(prompt).toMatch(/D\d · "shared" · shared with them by Coauthor \(viewer\) · read only/)
      expect(prompt).not.toContain('hidden')
      return { reply: 'Looking for the acknowledgements.', requests: [], remember: [], actions: [{ tool: 'search', paper: '', path: '', text: 'we thank', from: 0, to: 0 }] }
    })
    // 2: the hits in every paper it may read; it hands one request to each paper it may change
    let refs: Record<string, string> = {}
    answers.push(async (prompt) => {
      expect(prompt).toContain('search "we thank" in all papers:')
      expect(prompt).toMatch(/"chi": main\.tex:6: We thank our colleagues\./)
      expect(prompt).toMatch(/"shared": main\.tex:6: We thank the shared funders\./)
      expect(prompt).not.toContain('We thank nobody')
      refs = Object.fromEntries([...prompt.matchAll(/(D\d) · "(\w+)"/g)].map((m) => [m[2], m[1]]))
      // it cannot hand anything to a paper Writer may not change, nor see one they are not in
      const task = (await api('/v1/home')).tasks.find((t: any) => t.kind === 'home')
      const w = httpApi(base, WORKER)
      const tried = (await w.dispatch!(task.id, task.epoch, [{ doc_id: shared.document.id, text: 'x' }, { doc_id: hidden.document.id, text: 'x' }])) as any
      expect(tried.sent.map((x: any) => [x.task_id, !!x.error])).toEqual([[null, true], [null, true]])
      return {
        reply: 'I asked chi and tochi to add the grant; shared is read only.',
        requests: [
          { paper: refs.chi, text: 'In the acknowledgements, add: "Supported by NSF-777."' },
          { paper: refs.tochi, text: 'In the acknowledgements, add: "Supported by NSF-777."' },
          { paper: 'D99', text: 'nothing there' },
        ],
        remember: [],
        actions: [],
      }
    })
    const home = await work()
    expect(home.kind).toBe('home')
    expect(home.doc_id).toBeNull()

    const h = await api('/v1/home')
    const reply = h.messages.at(-1)
    expect(reply.text).toBe('I asked chi and tochi to add the grant; shared is read only.')
    expect(reply.data.sent.map((x: any) => x.doc_id).sort()).toEqual([A.document.id, B.document.id].sort())
    const subs = h.tasks.filter((t: any) => t.kind === 'edit')
    expect(subs.map((t: any) => [t.paper.title, t.status, t.params.parent]).sort()).toEqual([['chi', 'queued', home.id], ['tochi', 'queued', home.id]])
    expect(h.tasks.find((t: any) => t.id === home.id)).toMatchObject({ status: 'completed', report: { sent: 2, unknown: ['D99'] } })
    expect(h.tasks.find((t: any) => t.id === home.id).state).toBeUndefined()
    // the request is in the paper's own conversation, as the person's, from their agent
    const chat = (await api(`/v1/docs/${A.document.id}/chat`)).messages
    expect(chat.find((m: any) => m.role === 'user')).toMatchObject({ user_name: 'Writer', text: 'In the acknowledgements, add: "Supported by NSF-777."', data: { from_home: home.id } })

    // each paper's agent does it there, as proposals
    answers.push(() => edit('We thank our colleagues.', 'We thank our colleagues. Supported by NSF-777.'))
    answers.push(() => edit('We thank the reviewers.', 'We thank the reviewers. Supported by NSF-777.'))
    await work()
    await work()
    expect(await mainText(A.document.id)).toContain('We thank our colleagues.\n')
    const waiting = ((await api(`/v1/docs/${A.document.id}/proposals`)).proposals as any[]).filter((p) => p.status === 'pending')
    expect(waiting.length).toBeGreaterThan(0)
    await api(`/v1/proposals/${waiting[0].id}/accept`, {})

    // the next request: its conversation, with what came of each request it handed on
    answers.push((prompt) => {
      expect(prompt).toContain('Your conversation with Writer so far (oldest first):')
      expect(prompt).toContain('add grant NSF-777 to the acknowledgements of all my papers')
      expect(prompt).toMatch(/You: I asked chi and tochi to add the grant; shared is read only\.\n {2}→ handed to "chi": \[proposed \d+ piece\(s\): 1 accepted, 0 rejected, \d+ still pending\]/)
      expect(prompt).toMatch(/D\d · "tochi" .* · \d+ proposal\(s\) waiting for review/)
      return { reply: 'tochi still has the grant line waiting for you.', requests: [], remember: [], actions: [] }
    })
    await api('/v1/home/chat', { text: 'what is still waiting for me?' })
    await work()
    expect((await api('/v1/home')).messages.at(-1).text).toBe('tochi still has the grant line waiting for you.')

    // what happened since, counted: no model
    const brief = await api(`/v1/me/briefing?since=${encodeURIComponent(start)}`)
    const tochi = brief.papers.find((p: any) => p.doc_id === B.document.id)
    expect(tochi).toMatchObject({ title: 'tochi', finished: 1, failed: 0 })
    expect(tochi.waiting).toBeGreaterThan(0)
    expect(brief.papers.find((p: any) => p.doc_id === shared.document.id)).toMatchObject({ waiting: 0, others: [{ name: 'Coauthor' }] })
    expect(brief.home).toBe(2)
  })

  it('goes on where it stood when its worker stops, and hears what the person says meanwhile', async () => {
    token = (await api('/v1/dev/login', { name: 'Writer' })).token
    const P = await importPaper('long', paper('We thank everyone.'))
    const docId = P.document.id
    // the first worker: one step, then it stops answering (the machine went away)
    answers.push(() => ({ reply: 'Looking at the outline.', edits: [], files: [], decisions: [], remember: [], actions: [{ tool: 'outline', path: '', text: '', from: 0, to: 0, page: 0 }] }))
    let asked = () => {}
    const gone = new Promise<never>(() => {})
    answers.push(() => (asked(), gone))
    await api(`/v1/docs/${docId}/chat`, { text: 'shorten the intro', mode: 'review' })
    const first = new Promise<void>((r) => (asked = r))
    void work()
    await first
    // said while it works: it goes to that task, not a new one
    const said = await api(`/v1/docs/${docId}/chat`, { text: 'and keep the title as it is', mode: 'review' })
    expect(said.steered).toBeTruthy()
    expect((await api(`/v1/docs/${docId}/tasks`)).tasks).toHaveLength(1)

    // no word from it: another worker takes it over, with a new epoch, from step 2
    await sleep(450)
    answers.push((prompt) => {
      expect(prompt).toContain('Answer 1: Looking at the outline.')
      expect(prompt).toMatch(/outline:\nmain\.tex:3 {2}section: Intro/)
      expect(prompt).toContain('This is answer 2 of at most 8.')
      return edit('Some text.', 'Text.')
    })
    // it was about to finish, and hears what was said: once more, with it
    answers.push((prompt) => {
      expect(prompt).toContain('Writer said while you worked (it adds to or changes the request; follow it):')
      expect(prompt).toContain('and keep the title as it is')
      expect(prompt).toContain('(You were finishing; then Writer said more: see above.)')
      return edit('Some text.', 'Text.')
    })
    const again = await work()
    expect(again.epoch).toBe(2)
    expect(answers).toHaveLength(0)
    const t = (await api(`/v1/docs/${docId}/tasks`)).tasks[0]
    expect(t).toMatchObject({ status: 'completed' })
    expect(t.state).toBeUndefined()
    expect(t.report.steps.map((s: any) => s.step)).toEqual([1])
    expect(((await api(`/v1/docs/${docId}/proposals`)).proposals as any[]).some((p) => p.status === 'pending')).toBe(true)
  })

  it('turns what was said too late for a task into a task of its own', async () => {
    token = (await api('/v1/dev/login', { name: 'Writer' })).token
    const P = await importPaper('late', paper('We thank all.'))
    const docId = P.document.id
    await api(`/v1/docs/${docId}/chat`, { text: 'fix the intro', mode: 'review' })
    // a worker that does not listen (an older one): the message waits unheard
    const deaf: WorkerApi = { ...httpApi(base, WORKER), inbox: undefined }
    answers.push(async () => {
      await api(`/v1/docs/${docId}/chat`, { text: 'also cite Smith 2020', mode: 'review' })
      return edit('Some text.', 'Some better text.')
    })
    await work(deaf)
    const tasks = (await api(`/v1/docs/${docId}/tasks`)).tasks as any[]
    expect(tasks.map((x) => [x.status, x.params.instruction])).toEqual([
      ['queued', 'also cite Smith 2020'],
      ['completed', 'fix the intro'],
    ])
    const chat = (await api(`/v1/docs/${docId}/chat`)).messages as any[]
    expect(chat.at(-1)).toMatchObject({ role: 'agent', task_id: tasks[0].id })
    // and a person's own agent: stopped, its requests already handed on stay
    const r = await api('/v1/home/chat', { text: 'stop' })
    expect(r.messages).toHaveLength(2)
  })
})
