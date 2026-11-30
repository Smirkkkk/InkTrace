/**
 * Figures from data and code: the agent makes a figure (data.json and
 * plot.py), its version is built before it is used and sent back to the model
 * when the build fails, previews build from unsaved text, the PDF in the
 * project follows the files, a failing figure shows up as a compile message,
 * and reverting the agent's task removes the files it made.
 *
 * Needs Python with matplotlib (INKTRACE_FIGURE_PYTHON, scripts/setup-figures.sh);
 * skipped without it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PLOT_PY, formatFigure, sampleFigure, type FigureSpec } from '@inktrace/document-core'
import type { CompleteRequest, ModelSource, ModelSources } from '@inktrace/models'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { runEdit } from '../src/agent'
import { httpApi, yjsRuntime } from '../src/worker'

const PY = process.env.INKTRACE_FIGURE_PYTHON
const WORKER = 'fig-worker'
const SRC: ModelSource = { id: 'fake', kind: 'agent', name: 'Fake', vendor: 'Test Inc.', available: true, detail: 'test', models: [{ id: '', name: '' }], efforts: [''] }
const answers: Array<(req: any) => unknown> = []
const asked: any[] = []
const models: ModelSources = {
  list: async () => [SRC],
  resolve: async () => ({ source: SRC, model: '' }),
  complete: async (_id, req) => {
    asked.push(req)
    const f = answers.shift()
    if (!f) throw new Error('no answer queued')
    return { data: f(req), ms: 1 }
  },
}

let app: ReturnType<typeof createApp>
let base = ''
let token = ''
let runtime: ReturnType<typeof yjsRuntime>
beforeAll(async () => {
  if (!PY) return
  app = createApp(new MemoryStore(), {
    secret: 'fig',
    workerToken: WORKER,
    dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-fig-')),
    assetsDir: path.join(__dirname, '../../server/assets'),
    texBin: process.env.INKTRACE_TEXLIVE_BIN || null,
    figurePython: PY,
    devLogin: true,
    models,
    log: () => {},
  })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  runtime = yjsRuntime(base.replace('http', 'ws') + '/v1/rooms')
  token = (await api('/v1/dev/login', { name: '作者' })).token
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
/** what a person saving a file does */
async function put(docId: string, p: string, text: string) {
  const r = await fetch(`${base}/v1/docs/${docId}/files?path=${encodeURIComponent(p)}&overwrite=1`, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: text })
  expect(r.status).toBe(200)
}
const files = async (docId: string) => (await api(`/v1/docs/${docId}/files?content=1`)).files as Array<{ path: string; kind: string; text?: string; bytes: number }>

const DATA: FigureSpec = { ...sampleFigure('line'), x: { column: 'epoch', label: 'Epoch' }, columns: ['epoch', 'ours'], rows: [[1, 60], [2, 70], [3, 80]], series: [{ column: 'ours', label: 'Ours', marker: 'o' }] }

describe.skipIf(!PY)('figures', () => {
  it('the agent makes a figure from the numbers it was given, fixing its code when the build fails', async () => {
    const { document } = await api('/v1/projects', { template: 'sample' })
    const docId = document.id as string
    const main = (await files(docId)).find((f) => f.path === 'main.tex')!.text!
    const anchor = main.split('\n').find((l) => l.startsWith('\\maketitle'))!
    const broken = PLOT_PY + '\nraise ValueError("tick spacing went wrong")\n'
    answers.push(() => ({
      reply: '画好了。',
      edits: [{ path: 'main.tex', find: anchor, replace: anchor + '\n\\includegraphics[width=\\linewidth]{figures/acc/acc.pdf}', why: 'show it' }],
      files: [{ path: 'figures/acc/data.json', content: formatFigure(DATA), why: 'data' }, { path: 'figures/acc/plot.py', content: broken, why: 'code' }],
    }))
    answers.push((req: CompleteRequest) => {
      expect(req.prompt).toContain('figures/acc failed to build')
      expect(req.prompt).toContain('tick spacing went wrong')
      return {
        reply: '画好了（修好了代码）。',
        edits: [{ path: 'main.tex', find: anchor, replace: anchor + '\n\\includegraphics[width=\\linewidth]{figures/acc/acc.pdf}', why: 'show it' }],
        files: [{ path: 'figures/acc/data.json', content: formatFigure(DATA), why: 'data' }, { path: 'figures/acc/plot.py', content: PLOT_PY, why: 'code' }],
      }
    })
    await api(`/v1/docs/${docId}/chat`, { text: '画一张折线图：epoch 1 到 3，ours 是 60、70、80', mode: 'direct' })
    const task = (await httpApi(base, WORKER).claim())!
    // the standard plot.py was in the prompt, since the project had none
    const r = await runEdit(httpApi(base, WORKER), runtime, task, { stepMs: 0, models })
    expect(asked[0].prompt).toContain('The standard plot.py')
    expect(asked[0].system).toContain('figures/<name>/')
    expect(r.status).toBe('completed')
    const after = await files(docId)
    expect(after.find((f) => f.path === 'figures/acc/plot.py')!.text).toBe(PLOT_PY)
    const pdf = after.find((f) => f.path === 'figures/acc/acc.pdf')
    expect(pdf?.kind).toBe('blob')
    expect(pdf!.bytes).toBeGreaterThan(1000)
    expect(after.find((f) => f.path === 'main.tex')!.text).toContain('figures/acc/acc.pdf')

    // previews build from unsaved text: the editor's, before it is written
    const changed = formatFigure({ ...DATA, rows: [[1, 50], [2, 75], [3, 90], [4, 95]] })
    const pv = await api(`/v1/docs/${docId}/figures/acc/build`, { texts: { 'data.json': changed } })
    expect(pv.ok).toBe(true)
    expect(Buffer.from(pv.png, 'base64').subarray(1, 4).toString()).toBe('PNG')
    expect(pv.layout.series[0].points).toHaveLength(4)
    expect(pv.layout.axes.ylim[1]).toBeGreaterThan(90)
    expect(pv.saved).toBe(false) // never from unsaved text
    const bad = await api(`/v1/docs/${docId}/figures/acc/build`, { texts: { 'data.json': '{ "kind": ' } })
    expect(bad.ok).toBe(false)
    expect(bad.log).toMatch(/JSONDecodeError/)
    expect(bad.line).toBeGreaterThan(0)

    // reverting the task takes the figure away again
    const rv = await api(`/v1/tasks/${task.id}/revert`, {})
    expect(JSON.stringify(rv)).toContain('figures/acc/plot.py')
    const gone = await files(docId)
    expect(gone.some((f) => f.path === 'figures/acc/plot.py' || f.path === 'figures/acc/data.json')).toBe(false)
    expect(gone.find((f) => f.path === 'main.tex')!.text).not.toContain('figures/acc/acc.pdf')
  }, 120_000)

  it.skipIf(!process.env.INKTRACE_TEXLIVE_BIN)('brings figure PDFs up to date before compiling, and reports a figure that fails', async () => {
    const { document } = await api('/v1/projects', { template: 'sample' })
    const docId = document.id as string
    // a person adds a figure (as the editor does) and puts it in the text
    await put(docId, 'figures/bars/data.json', formatFigure(sampleFigure('bar')))
    await put(docId, 'figures/bars/plot.py', PLOT_PY)
    const c1 = (await api(`/v1/docs/${docId}/compile`, {})).compile
    expect(c1.issues.filter((i: any) => i.file?.startsWith('figures/'))).toEqual([])
    const pdf = (await files(docId)).find((f) => f.path === 'figures/bars/bars.pdf')
    expect(pdf?.kind).toBe('blob')
    // a broken data.json: the compile says which figure and why
    const f = (await files(docId)).find((x) => x.path === 'figures/bars/data.json')!
    await put(docId, 'figures/bars/data.json', f.text!.replace('"x": {"column": "dataset"', '"x": {"column": "datasets"'))
    const c2 = (await api(`/v1/docs/${docId}/compile`, {})).compile
    const issue = c2.issues.find((i: any) => i.file === 'figures/bars/plot.py')
    expect(issue.message).toContain('bars')
    expect(issue.message).toContain('dataset')
  }, 180_000)
})
