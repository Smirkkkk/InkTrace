/**
 * The agent works in steps: it compiles its draft on a copy, reads what came out (pages,
 * overfull lines, what is on each page), searches and reads the files, and answers again until
 * it is done; only then is anything proposed. Needs real TeX (INKTRACE_TEXLIVE_BIN), Linux and
 * bubblewrap; skipped without them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import type { ModelSource, ModelSources } from '@inktrace/models'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { runEdit } from '../src/agent'
import { httpApi, yjsRuntime } from '../src/worker'

const texBin = process.env.INKTRACE_TEXLIVE_BIN
const ready = !!texBin && process.platform === 'linux' && existsSync('/usr/bin/bwrap')
const WORKER = 'loop-worker'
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
const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango'.split(' ')
const para = (i: number, n = 120) => Array.from({ length: n }, (_, k) => words[(i * 7 + k * 3) % words.length]).join(' ') + '.'
const LONG = para(99, 900)
const MAIN = `\\documentclass{article}\n\\begin{document}\n\\section{Intro}\n${para(1)}\n\n${para(2)}\n\n\\section{Method}\nThe marked sentence stays here.\n\n${LONG}\n\n${para(3)}\n\\end{document}\n`
const act = (tool: string, more: Record<string, unknown> = {}) => ({ tool, path: '', text: '', from: 0, to: 0, page: 0, ...more })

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
async function work() {
  const task = (await httpApi(base, WORKER).claim())!
  await runEdit(httpApi(base, WORKER), yjsRuntime(base.replace('http', 'ws') + '/v1/rooms'), task, { stepMs: 0, models })
  return task
}

describe.skipIf(!ready)('the agent works in steps', () => {
  beforeAll(async () => {
    app = createApp(new MemoryStore(), { secret: 'loop', workerToken: WORKER, dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-loop-')), assetsDir: path.join(__dirname, '../../server/assets'), texBin: texBin!, devLogin: true, models, log: () => {} })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
    token = (await api('/v1/dev/login', { name: 'Typesetter' })).token
  }, 60_000)
  afterAll(async () => {
    await app?.close()
  })

  it('compiles its draft on a copy, sees the pages, and proposes only when done', async () => {
    const { document } = await api('/v1/projects/import?filename=paper.zip', zipSync({ 'paper/main.tex': strToU8(MAIN) }))
    const docId = document.id as string
    let before = 0
    // 1: look first
    answers.push(() => ({ reply: 'Checking the page count first.', edits: [], files: [], decisions: [], remember: [], actions: [act('compile')] }))
    // 2: it sees the pages; drafts a cut, compiles it, and searches
    answers.push((prompt) => {
      before = Number(/compile: ok, (\d+) page\(s\)/.exec(prompt)?.[1])
      expect(before).toBeGreaterThan(1)
      expect(prompt).toMatch(/pages:\n {2}p1: starts "/)
      expect(prompt).toContain('This is answer 2 of at most 8.')
      return { reply: 'Cutting the long paragraph.', edits: [{ path: 'main.tex', find: LONG, replace: 'A short paragraph now.', why: 'fit' }], files: [], decisions: [], remember: [], actions: [act('compile'), act('search', { text: 'marked sentence' }), act('outline')] }
    })
    // 3: it sees the draft took effect, and finishes with the same draft
    answers.push((prompt) => {
      const after = Number([...prompt.matchAll(/compile: ok, (\d+) page\(s\)/g)].pop()?.[1])
      expect(after).toBeLessThan(before)
      expect(prompt).toContain('1 of your edits applied')
      expect(prompt).toMatch(/search "marked sentence":\nmain\.tex:\d+: The marked sentence stays here\./)
      expect(prompt).toMatch(/outline:\n.*main\.tex:3 {2}section: Intro/)
      expect(prompt).toContain('"replace":"A short paragraph now."')
      return { reply: `Cut the long paragraph: ${before} → ${after} pages.`, edits: [{ path: 'main.tex', find: LONG, replace: 'A short paragraph now.', why: 'fit' }], files: [], decisions: [], remember: [], actions: [] }
    })
    await api(`/v1/docs/${docId}/chat`, { text: 'make it shorter by a page', mode: 'review' })
    const task = await work()
    expect(answers).toHaveLength(0)

    // nothing written while it worked: the text is as it was, the change waits as a proposal
    expect((await api(`/v1/docs/${docId}/files?content=1`)).files.find((f: any) => f.path === 'main.tex').text).toContain(LONG)
    const pending = ((await api(`/v1/docs/${docId}/proposals`)).proposals as any[]).filter((p) => p.status === 'pending')
    expect(pending.length).toBeGreaterThan(0)
    // the steps it took are in the task's report
    const t = ((await api(`/v1/docs/${docId}/tasks`)).tasks as any[]).find((x) => x.id === task.id)
    expect(t.status).toBe('completed')
    expect(t.report.steps.map((s: any) => s.did.map((a: any) => a.tool))).toEqual([['compile'], ['compile', 'search', 'outline']])
    expect(t.report.steps[1].did[1]).toEqual({ tool: 'search', text: 'marked sentence' })
    expect(t.report.steps[0].saw).toMatchObject({ ok: true, pages: before, errors: 0 })
    expect(t.report.steps[1].saw.pages).toBeLessThan(before)
  }, 300_000)

  it('stops between steps when asked, and proposes nothing', async () => {
    const { document } = await api('/v1/projects/import?filename=stop.zip', zipSync({ 'stop/main.tex': strToU8(MAIN) }))
    const docId = document.id as string
    let taskId = ''
    answers.push(() => ({ reply: 'Looking.', edits: [], files: [], decisions: [], remember: [], actions: [act('outline')] }))
    answers.push(async () => {
      // someone presses stop while the model is thinking
      const t = ((await api(`/v1/docs/${docId}/tasks`)).tasks as any[])[0]
      taskId = t.id
      await api(`/v1/tasks/${taskId}/stop`, {})
      return { reply: 'Trying a cut.', edits: [{ path: 'main.tex', find: LONG, replace: 'Short.', why: 'fit' }], files: [], decisions: [], remember: [], actions: [act('compile')] }
    })
    await api(`/v1/docs/${docId}/chat`, { text: 'shorten it', mode: 'review' })
    await work()
    expect(answers).toHaveLength(0)
    expect(((await api(`/v1/docs/${docId}/proposals`)).proposals as any[]).length).toBe(0)
    expect(((await api(`/v1/docs/${docId}/tasks`)).tasks as any[]).find((x) => x.id === taskId).status).not.toBe('completed')
  }, 300_000)
})
