/**
 * The agent with a model, end to end over the server and real Yjs sessions,
 * with a stand-in model: review mode (proposals split into word runs, accept,
 * reject, reject with a comment and a revision, stale proposals, revert,
 * stop), direct mode, find and replace in review mode, and a selection that
 * bounds the edits.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { CompleteRequest, ModelSource, ModelSources } from '@inktrace/models'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { runEdit, runReplaceReview, runRevise } from '../src/agent'
import { httpApi, yjsRuntime } from '../src/worker'

const WORKER = 'review-worker'
const ASSETS = path.join(__dirname, '../../server/assets')
const SRC: ModelSource = { id: 'fake', kind: 'agent', name: 'Fake', vendor: 'Test Inc.', available: true, detail: 'test', models: [{ id: '', name: '' }], efforts: [''] }

/** A model that answers from a queue of functions, and records what it was asked. */
const answers: Array<(req: CompleteRequest) => unknown> = []
const asked: CompleteRequest[] = []
const models: ModelSources = {
  list: async () => [SRC],
  resolve: async (choice) => ({ source: SRC, model: choice?.includes(':') ? choice.slice(choice.indexOf(':') + 1) : '' }),
  complete: async (_id, req) => {
    asked.push(req)
    const f = answers.shift()
    if (!f) throw new Error('no answer queued')
    return { data: f(req), ms: 1 }
  },
}

let app: ReturnType<typeof createApp>
let base = ''
let runtime: ReturnType<typeof yjsRuntime>
let token = ''
const w = () => httpApi(base, WORKER)
const opts = () => ({ stepMs: 0, models })

beforeAll(async () => {
  app = createApp(new MemoryStore(), {
    secret: 'review',
    workerToken: WORKER,
    dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-review-')),
    assetsDir: ASSETS,
    texBin: null,
    devLogin: true,
    models,
    log: () => {},
  })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  runtime = yjsRuntime(base.replace('http', 'ws') + '/v1/rooms')
  token = (await api('/v1/dev/login', { name: '审稿人' })).token
}, 60_000)

afterAll(async () => {
  await app?.close()
})

async function api(p: string, body?: unknown, auth = token) {
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'accept-language': 'zh-CN', 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) throw Object.assign(new Error(`${p}: ${r.status} ${j.error}`), { status: r.status })
  return j
}
const mainText = async (docId: string) => ((await api(`/v1/docs/${docId}/files?content=1`)).files as any[]).find((f) => f.path === 'main.tex').text as string
const pending = async (docId: string) => ((await api(`/v1/docs/${docId}/proposals`)).proposals as any[]).filter((p) => p.status === 'pending')
async function sample() {
  const { document } = await api('/v1/projects', { template: 'sample' })
  return document.id as string
}
async function claim() {
  const t = await w().claim()
  expect(t).toBeTruthy()
  return t!
}

const S1 = '本文研究多人与 agent 共同编辑正式文档时的修改追踪问题。'
const S1b = '本文研究多人与 agent 协作编辑正式文档时如何追踪修改。'
const S2 = '该方法不依赖保存后的全文比较'
const S2b = '该方法无需比较保存后的全文'

describe('review mode', () => {
  it('turns edits into word-level proposals that wait for a person', async () => {
    const docId = await sample()
    const before = await mainText(docId)
    answers.push(() => ({ reply: '我精简了摘要的两处。', edits: [{ path: 'main.tex', find: S1, replace: S1b, why: '更直接' }, { path: 'main.tex', find: S2, replace: S2b, why: '更短' }] }))
    const { messages } = await api(`/v1/docs/${docId}/chat`, { text: '精简摘要', mode: 'review' })
    expect(messages[1].text).toContain('Fake')
    expect(messages[1].text).toContain('Test Inc.')
    const task = await claim()
    expect(task.kind).toBe('edit')
    expect(task.params.mode).toBe('review')
    const r = await runEdit(w(), runtime, task, opts())
    expect(r.status).toBe('completed')

    // the model saw the request, the files, and was asked to answer in the reader's language
    expect(asked.at(-1)!.prompt).toContain('精简摘要')
    expect(asked.at(-1)!.prompt).toContain('=== FILE main.tex ===')
    expect(asked.at(-1)!.system).toContain('Chinese')

    // nothing was written; the edits wait as pieces
    expect(await mainText(docId)).toBe(before)
    const list = await pending(docId)
    expect(list.length).toBeGreaterThanOrEqual(3)
    expect(new Set(list.map((p) => p.group_id)).size).toBe(2)
    expect(list.every((p) => !p.stale && p.start !== null)).toBe(true)
    for (const p of list) expect(before.slice(p.start, p.end)).toBe(p.before)
    const chat = (await api(`/v1/docs/${docId}/chat`)).messages as any[]
    expect(chat.some((m) => m.text === '我精简了摘要的两处。' && m.task_id === task.id)).toBe(true)

    // accept one piece: written as the agent's operation, accepted by the reviewer
    const [first, second, ...rest] = list
    const acc = (await api(`/v1/proposals/${first.id}/accept`, {})).proposal
    expect(acc.status).toBe('accepted')
    expect(acc.decided_by_name).toBe('审稿人')
    const t1 = await mainText(docId)
    expect(t1).not.toBe(before)
    expect(t1.slice(first.start, first.start + first.after.length)).toBe(first.after)
    const { receipts } = await api(`/v1/docs/${docId}/receipts?task=${task.id}`)
    expect(receipts.find((x: any) => x.op_id === 'p:' + first.id)?.status).toBe('applied')
    const { actors } = await api(`/v1/docs/${docId}/actors`)
    expect(actors.some((a: any) => a.kind === 'agent' && a.accepted_by === '审稿人')).toBe(true)
    await expect(api(`/v1/proposals/${first.id}/accept`, {})).rejects.toMatchObject({ status: 409 })

    // reject one: the text stays
    await api(`/v1/proposals/${second.id}/reject`, {})
    expect(await mainText(docId)).toBe(t1)

    // reject with a comment: the agent proposes that piece again
    const target = rest[0] ?? second
    if (rest.length) {
      answers.push((req) => {
        expect(req.prompt).toContain('请保留“问题”二字')
        return { reply: '按意见改了。', edits: [{ path: 'main.tex', find: S2, replace: '该方法无须比较保存后的全文', why: '按意见' }] }
      })
      const rj = await api(`/v1/proposals/${target.id}/reject`, { comment: '请保留“问题”二字' })
      expect(rj.task.kind).toBe('revise')
      const rt = await claim()
      expect(rt.id).toBe(rj.task.id)
      const rr = await runRevise(w(), runtime, rt, opts())
      expect(rr.status).toBe('completed')
      const again = (await pending(docId)).filter((p) => p.revises === target.id)
      expect(again.length).toBeGreaterThan(0)
    }

    // counts per task, and history shows who decided
    const { tasks } = await api(`/v1/docs/${docId}/tasks`)
    const tv = tasks.find((x: any) => x.id === task.id)
    expect(tv.review.accepted).toBe(1)
    expect(tv.review.rejected).toBeGreaterThanOrEqual(1)
    const h = await api(`/v1/docs/${docId}/history`)
    expect(h.history.some((x: any) => x.accepted_by === '审稿人')).toBe(true)
    expect(h.rejected.length).toBeGreaterThanOrEqual(1)

    // revert: the accepted piece comes out, pending ones are discarded
    await api(`/v1/tasks/${task.id}/revert`, {})
    expect(await mainText(docId)).toBe(before)
    expect((await pending(docId)).filter((p) => p.task_id === task.id)).toEqual([])
  })

  it('marks a proposal stale when its text changed, and refuses to accept it', async () => {
    const docId = await sample()
    // two tasks propose over the same words
    answers.push(() => ({ reply: '', edits: [{ path: 'main.tex', find: S2, replace: S2b, why: 'a' }] }))
    await api(`/v1/docs/${docId}/chat`, { text: '改一下', mode: 'review' })
    await runEdit(w(), runtime, await claim(), opts())
    answers.push(() => ({ reply: '', edits: [{ path: 'main.tex', find: S2, replace: '该方法并不比较保存后的全文', why: 'b' }] }))
    await api(`/v1/docs/${docId}/chat`, { text: '再改一下', mode: 'review' })
    await runEdit(w(), runtime, await claim(), opts())
    const list = await pending(docId)
    const [a, b] = [list.filter((p) => p.why === 'a'), list.filter((p) => p.why === 'b')]
    await api(`/v1/docs/${docId}/proposals/decide`, { ids: a.map((p) => p.id), action: 'accept' })
    const after = await pending(docId)
    const overlapping = after.filter((p) => b.some((x) => x.id === p.id) && p.stale)
    expect(overlapping.length).toBeGreaterThan(0)
    await expect(api(`/v1/proposals/${overlapping[0].id}/accept`, {})).rejects.toMatchObject({ status: 409 })
  })

  it('proposes every occurrence of a find and replace, and accepts them all at once', async () => {
    const docId = await sample()
    const { task } = await api(`/v1/docs/${docId}/tasks`, { kind: 'replace_term', find: '方法', replace: '分析框架', mode: 'review' })
    const t = await claim()
    expect(t.id).toBe(task.id)
    const r = await runReplaceReview(w(), t)
    expect(r.status).toBe('completed')
    const list = await pending(docId)
    expect(list.length).toBe(r.report.total)
    expect(list.every((p) => p.before === '方法' && p.after === '分析框架')).toBe(true)
    const res = await api(`/v1/docs/${docId}/proposals/decide`, { ids: list.map((p) => p.id), action: 'accept' })
    expect(res.done).toBe(list.length)
    const files = (await api(`/v1/docs/${docId}/files?content=1`)).files as any[]
    const left = files.filter((f) => f.text).map((f) => f.text as string).join('\n')
    expect(left).toContain('分析框架')
  })

  it('keeps edits inside a selection', async () => {
    const docId = await sample()
    const text = await mainText(docId)
    const at = text.indexOf(S2)
    answers.push(() => ({ reply: '', edits: [{ path: 'main.tex', find: S1, replace: S1b, why: 'outside' }, { path: 'main.tex', find: S2, replace: S2b, why: 'inside' }] }))
    const fileId = ((await api(`/v1/docs/${docId}/files?content=1`)).files as any[]).find((f) => f.path === 'main.tex').id
    await api(`/v1/docs/${docId}/chat`, { text: '改这一句', mode: 'review', scope: { file_id: fileId, start: at, end: at + S2.length } })
    const t = await claim()
    expect((t.params.scope as { text: string }).text).toBe(S2)
    await runEdit(w(), runtime, t, opts())
    const list = await pending(docId)
    expect(list.length).toBeGreaterThan(0)
    expect(list.every((p) => p.why === 'inside')).toBe(true)
  })

  it('takes a compile message from the log, and may answer without edits', async () => {
    const docId = await sample()
    answers.push((req) => {
      expect(req.prompt).toContain('compile warning')
      expect(req.prompt).toContain('[hyperref] Token not allowed')
      expect(req.prompt).toContain('appears 9 times')
      return { reply: '这条警告无害：书签里不能放公式，hyperref 会自动去掉。', edits: [] }
    })
    const issue = { level: 'warning', message: '[hyperref] Token not allowed in a PDF string', file: null, line: 18, count: 9 }
    await api(`/v1/docs/${docId}/chat`, { text: '请处理这条警告', mode: 'review', issue })
    const t = await claim()
    expect((t.params.issue as { count: number }).count).toBe(9)
    const r = await runEdit(w(), runtime, t, opts())
    expect(r.status).toBe('completed')
    expect(await pending(docId)).toEqual([])
    const chat = (await api(`/v1/docs/${docId}/chat`)).messages as any[]
    expect(chat.at(-1).text).toContain('无害')
  })

  it('refuses proposals after the task was stopped', async () => {
    const docId = await sample()
    answers.push(() => ({ reply: '', edits: [{ path: 'main.tex', find: S1, replace: S1b, why: 'x' }] }))
    await api(`/v1/docs/${docId}/chat`, { text: '精简', mode: 'review' })
    const t = await claim()
    await api(`/v1/tasks/${t.id}/stop`, {})
    const r = await runEdit(w(), runtime, t, opts())
    expect(r.status).toBe('cancelled')
    expect(await pending(docId)).toEqual([])
  })

  it('lets only members who may edit decide', async () => {
    const docId = await sample()
    answers.push(() => ({ reply: '', edits: [{ path: 'main.tex', find: S1, replace: S1b, why: 'x' }] }))
    await api(`/v1/docs/${docId}/chat`, { text: '精简', mode: 'review' })
    await runEdit(w(), runtime, await claim(), opts())
    const [p] = await pending(docId)
    const stranger = (await api('/v1/dev/login', { name: '路人' }, '')).token
    await expect(api(`/v1/proposals/${p.id}/accept`, {}, stranger)).rejects.toMatchObject({ status: 404 })
    await expect(api(`/v1/proposals/${p.id}/reject`, { comment: 'no' }, stranger)).rejects.toMatchObject({ status: 404 })
  })
})

describe('choosing the model', () => {
  it('uses the model a person picked for their request, and refuses one that is not there', async () => {
    const docId = await sample()
    answers.push(() => ({ reply: '', edits: [] }))
    await api(`/v1/docs/${docId}/chat`, { text: '精简摘要', mode: 'review', model: 'fake:bigger' })
    const t = await claim()
    expect(t.params.source).toBe('fake')
    expect(t.params.model).toBe('bigger')
    await runEdit(w(), runtime, t, opts())
    expect(asked.at(-1)!.model).toBe('bigger')
    const { messages } = await api(`/v1/docs/${docId}/chat`, { text: '精简摘要', mode: 'review', model: 'nowhere:x' })
    expect(messages[1].text).toContain('这个模型来源现在不可用')
    expect(await w().claim()).toBeNull()
  })
})

describe('direct mode', () => {
  it('writes each edit as one operation with a receipt', async () => {
    const docId = await sample()
    answers.push(() => ({ reply: '改好了。', edits: [{ path: 'main.tex', find: S1, replace: S1b, why: 'x' }, { path: 'main.tex', find: 'not in the file', replace: 'y', why: 'missing' }] }))
    await api(`/v1/docs/${docId}/chat`, { text: '精简', mode: 'direct' })
    const t = await claim()
    const r = await runEdit(w(), runtime, t, opts())
    expect(r.status).toBe('partial')
    expect(r.report.applied).toBe(1)
    expect(await mainText(docId)).toContain(S1b)
    expect(await pending(docId)).toEqual([])
    const { receipts } = await api(`/v1/docs/${docId}/receipts?task=${t.id}`)
    expect(receipts.filter((x: any) => x.status === 'applied').map((x: any) => x.after)).toEqual([S1b])
  })

  it('reports a model that fails', async () => {
    const docId = await sample()
    answers.push(() => {
      throw new Error('model is down')
    })
    await api(`/v1/docs/${docId}/chat`, { text: '精简', mode: 'direct' })
    const r = await runEdit(w(), runtime, await claim(), opts())
    expect(r.status).toBe('failed')
    expect(String(r.report.reason)).toContain('model is down')
  })
})
