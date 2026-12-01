/**
 * End to end over the LaTeX workspace: projects from a template, a DOCX and a
 * .zip; agent edits through single-use Yjs sessions; a collaborator typing
 * inside the agent's text; bounded revert; stop barrier; per-operation
 * revert; compile to PDF and export to DOCX.
 *
 * Compile and conversion tests need TeX Live and pandoc
 * (INKTRACE_TEXLIVE_BIN, INKTRACE_PANDOC); they are skipped without them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { httpApi, occurrences, runReplaceTerm, yjsRuntime, type WorkerApi } from '../src/worker'

const WORKER = 'e2e-worker'
const ASSETS = path.join(__dirname, '../../server/assets')
let app: ReturnType<typeof createApp>
let base = ''
let runtime: ReturnType<typeof yjsRuntime>
let token = ''
let texOk = false

beforeAll(async () => {
  app = createApp(new MemoryStore(), {
    secret: 'e2e',
    workerToken: WORKER,
    dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-e2e-')),
    assetsDir: ASSETS,
    texBin: process.env.INKTRACE_TEXLIVE_BIN || null,
    pandoc: process.env.INKTRACE_PANDOC || 'pandoc',
    devLogin: true,
    // stand-in face model: the same photo always matches itself
    face: { analyze: async (img: Buffer) => ({ width: 640, height: 480, faces: [{ box: [200, 120, 220, 260], score: 0.97 }], embedding: Array.from({ length: 128 }, (_, i) => img[(i * 7) % img.length] - 128), sharpness: 60, brightness: 120 }) },
    log: () => {},
  })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  runtime = yjsRuntime(base.replace('http', 'ws') + '/v1/rooms')
  const v = await app.tex.version()
  texOk = !!(v.latexmk && v.pandoc)
  token = (await api('/v1/dev/login', { name: '作者A' })).token
}, 60_000)

afterAll(async () => {
  await app?.close()
})

async function api(p: string, body?: unknown, auth = token) {
  const raw = body instanceof Uint8Array
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'accept-language': 'zh-CN', ...(raw ? {} : { 'content-type': 'application/json' }), ...(auth ? { authorization: 'Bearer ' + auth } : {}) },
    body: body === undefined ? undefined : raw ? (body as any) : JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) throw new Error(`${p}: ${r.status} ${j.error}`)
  return j
}

type F = { id: string; path: string; kind: string; text?: string }
const files = async (docId: string): Promise<F[]> => (await api(`/v1/docs/${docId}/files?content=1`)).files
const allText = async (docId: string) => (await files(docId)).filter((f) => f.text !== undefined).map((f) => f.text).join('\n')
const docxXml = (buf: ArrayBuffer) => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'inktrace-x-')), 'out.docx')
  writeFileSync(file, Buffer.from(buf))
  return execFileSync('python3', ['-I', '-c', 'import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).read("word/document.xml").decode())', file]).toString()
}

async function sampleWithTask(find: string, replace: string) {
  const { document } = await api('/v1/projects', { template: 'sample' })
  const { task } = await api(`/v1/docs/${document.id}/tasks`, { kind: 'replace_term', find, replace })
  const w = httpApi(base, WORKER)
  const claimed = await w.claim()
  expect(claimed?.id).toBe(task.id)
  return { docId: document.id as string, task: claimed!, w }
}

describe('agent occurrences', () => {
  it('skips comments, command names and protected arguments', () => {
    const t = '方法 \\label{sec:方法} % 方法\n\\cite{方法2020} \\textbf{方法} \\方法'
    const at = occurrences(t, '方法', '框架')
    expect(at.map((i) => t.slice(Math.max(0, i - 8), i))).toEqual(['', '\\textbf{'])
  })
})

describe('LaTeX workspace end to end', () => {
  it('lets the agent replace every match across files, and reverts while keeping a collaborator edit', async () => {
    const { docId, task, w } = await sampleWithTask('方法', '分析框架')
    const before = await allText(docId)
    const total = (await files(docId)).reduce((s, f) => s + (f.text ? occurrences(f.text, '方法', '分析框架').length : 0), 0)
    expect(total).toBeGreaterThan(3)
    expect(before).toContain('\\label{sec:method}')

    const result = await runReplaceTerm(w, runtime, task, { stepMs: 0 })
    expect(result.status).toBe('completed')
    expect(result.report.applied).toBe(total)
    const after = await files(docId)
    for (const f of after) if (f.text) expect(occurrences(f.text, '方法', '分析框架')).toEqual([])

    // receipts are bound to single-use sessions and attributed to the agent
    const { receipts } = await api(`/v1/docs/${docId}/receipts?task=${task.id}`)
    expect(receipts.filter((r: any) => r.status === 'applied')).toHaveLength(total)
    expect(receipts[0].path).toMatch(/\.tex$/)
    const { actors } = await api(`/v1/docs/${docId}/actors`)
    expect(actors.filter((a: any) => a.kind === 'agent' && a.chars > 0).length).toBe(total)

    // a collaborator types inside the agent's text
    const target = after.find((f) => f.text?.includes('分析框架'))!
    const at = target.text!.indexOf('分析框架') + 2
    const human = await api(`/v1/docs/${docId}/sessions`, {})
    const hs = await runtime.open(docId, { session_id: human.session_id, auth: human.auth })
    expect(hs.replace(target.id, at, at, '', '统一').ok).toBe(true)
    await new Promise((r) => setTimeout(r, 200))
    await hs.close()
    await new Promise((r) => setTimeout(r, 200))
    expect(await allText(docId)).toContain('分析统一框架')

    const { report } = await api(`/v1/tasks/${task.id}/revert`, {})
    expect(report.interleaved).toContain(target.path)
    const reverted = await allText(docId)
    expect(reverted.includes('分析框架')).toBe(false)
    expect(reverted).toContain('方法统一')
    expect(reverted.replace('方法统一', '方法')).toBe(before)

    // history shows import, agent operations and the revert
    const { history } = await api(`/v1/docs/${docId}/history`)
    expect(history.map((h: any) => h.kind)).toEqual(expect.arrayContaining(['system', 'agent', 'human', 'revert']))
  }, 120_000)

  it('stops the agent: no write lands after the stop', async () => {
    const { docId, task, w } = await sampleWithTask('方法', 'METHOD')
    let issued = 0
    const stopping: WorkerApi = {
      ...w,
      opSession: async (t, op, epoch) => {
        if (++issued === 3) await api(`/v1/tasks/${task.id}/stop`, {})
        return w.opSession(t, op, epoch)
      },
    }
    const result = await runReplaceTerm(stopping, runtime, task, { stepMs: 0 })
    expect(result.status).toBe('cancelled')
    expect(result.report.applied).toBe(2)
    expect(((await allText(docId)).match(/METHOD/g) ?? []).length).toBe(2)
  }, 120_000)

  it('reverts a single operation and leaves the rest of the task', async () => {
    const { docId, task, w } = await sampleWithTask('方法', '框架')
    await runReplaceTerm(w, runtime, task, { stepMs: 0 })
    const { receipts } = await api(`/v1/docs/${docId}/receipts?task=${task.id}`)
    const first = receipts.find((r: any) => r.status === 'applied')
    const n0 = ((await allText(docId)).match(/方法/g) ?? []).length
    await api(`/v1/ops/${encodeURIComponent(first.op_id)}/revert`, {})
    const t = await allText(docId)
    expect((t.match(/方法/g) ?? []).length).toBe(n0 + 1)
    expect((t.match(/框架/g) ?? []).length).toBeGreaterThan(0)
  }, 120_000)

  it('runs the agent from the shared chat: replace, stop and revert by message', async () => {
    const { document } = await api('/v1/projects', { template: 'sample' })
    const docId = document.id as string
    const r1 = await api(`/v1/docs/${docId}/chat`, { text: '把“方法”替换为“分析框架”' })
    expect(r1.messages.map((m: any) => m.role)).toEqual(['user', 'agent'])
    expect(r1.messages[0].user_name).toBe('作者A')
    const taskId = r1.messages[1].task_id
    expect(taskId).toBeTruthy()
    const w = httpApi(base, WORKER)
    const task = (await w.claim())!
    expect(task.id).toBe(taskId)
    await runReplaceTerm(w, runtime, task, { stepMs: 0 })
    expect(await allText(docId)).not.toContain('方法')
    const r2 = await api(`/v1/docs/${docId}/chat`, { text: '撤回' })
    expect(r2.messages[1].text).toMatch(/^已撤回这个任务（把“方法”替换为“分析框架”）/)
    expect(await allText(docId)).not.toContain('分析框架')
    const r3 = await api(`/v1/docs/${docId}/chat`, { text: '帮我润色摘要' })
    expect(r3.messages[1].text).toContain('查找替换')
    const r4 = await api(`/v1/docs/${docId}/chat`, { text: '停止' })
    expect(r4.messages[1].text).toBe('现在没有正在进行的任务。')
    const { messages } = await api(`/v1/docs/${docId}/chat`)
    expect(messages).toHaveLength(8)
  }, 120_000)

  it('builds the outline across \\input files and exports the source as a zip', async () => {
    const { document } = await api('/v1/projects', { template: 'sample' })
    const { outline } = await api(`/v1/docs/${document.id}/outline`)
    expect(outline.map((o: any) => [o.path, o.title])).toEqual([
      ['sections/intro.tex', '引言'],
      ['sections/intro.tex', '研究问题'],
      ['sections/method.tex', '方法'],
      ['sections/conclusion.tex', '结论'],
    ])
    const r = await fetch(`${base}/v1/docs/${document.id}/export/zip?token=${encodeURIComponent(token)}`)
    expect(r.status).toBe(200)
    expect(Buffer.from(await r.arrayBuffer()).subarray(0, 2).toString()).toBe('PK')
  })
})

describe('TeX toolchain (compile, DOCX import and export)', () => {
  it('compiles the sample project to PDF and caches by content', async (ctx) => {
    if (!texOk) return ctx.skip()
    const { document } = await api('/v1/projects', { template: 'sample' })
    const { compile } = await api(`/v1/docs/${document.id}/compile`, {})
    expect(compile.errors).toBe(0)
    expect(compile.ok).toBe(true)
    expect(compile.pdf_bytes).toBeGreaterThan(10_000)
    const pdf = await fetch(base + compile.pdf_url + '?token=' + encodeURIComponent(token))
    expect(pdf.headers.get('content-type')).toBe('application/pdf')
    expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-')
    const again = (await api(`/v1/docs/${document.id}/compile`, {})).compile
    expect(again.cached).toBe(true)
    expect(again.hash).toBe(compile.hash)

    // SyncTeX: a point in the body of page 1 leads back to a file and line of the project
    const paths = (await files(document.id)).map((f) => f.path)
    const hit = await api(`/v1/docs/${document.id}/synctex?hash=${encodeURIComponent(compile.hash)}&page=1&x=300&y=420`)
    expect(hit.found).toBe(true)
    expect(paths).toContain(hit.path)
    expect(hit.line).toBeGreaterThan(0)
    // a page that does not exist has no source
    expect((await api(`/v1/docs/${document.id}/synctex?hash=${encodeURIComponent(compile.hash)}&page=99&x=100&y=100`)).found).toBe(false)
  }, 180_000)

  it('answers "pending" for a compile longer than the request waits, and the result when asked again', async (ctx) => {
    if (!texOk) return ctx.skip()
    const { document } = await api('/v1/projects', { template: 'sample' })
    // a hundredth of a second: shorter than any compile
    const first = await api(`/v1/docs/${document.id}/compile?wait=0.01`, {})
    expect(first).toMatchObject({ pending: true })
    expect(first.hash).toBeTruthy()
    let r = first
    for (let i = 0; i < 20 && r.pending; i++) r = await api(`/v1/docs/${document.id}/compile?hash=${encodeURIComponent(first.hash)}&wait=10`)
    expect(r.compile).toMatchObject({ ok: true, hash: first.hash })
    // an unknown hash: the last compile
    expect((await api(`/v1/docs/${document.id}/compile?hash=nope&wait=1`)).compile.hash).toBe(first.hash)
  }, 120_000)

  it('reports LaTeX errors with file and line', async (ctx) => {
    if (!texOk) return ctx.skip()
    const { document } = await api('/v1/projects', { template: 'blank', title: '错误示例' })
    const main = (await files(document.id)).find((f) => f.path === 'main.tex')!
    const s = await api(`/v1/docs/${document.id}/sessions`, {})
    const hs = await runtime.open(document.id, { session_id: s.session_id, auth: s.auth })
    const at = main.text!.indexOf('在这里开始写作。')
    expect(hs.replace(main.id, at, at, '', '\\undefinedcommand ').ok).toBe(true)
    await new Promise((r) => setTimeout(r, 200))
    await hs.close()
    const { compile } = await api(`/v1/docs/${document.id}/compile`, {})
    expect(compile.ok).toBe(false)
    const err = compile.issues.find((i: any) => i.level === 'error')
    expect(err).toMatchObject({ file: 'main.tex', line: main.text!.slice(0, at).split('\n').length })
    expect(err.message).toContain('Undefined control sequence')
    expect(compile.pdf_url).toBeTruthy() // -f: a PDF is still produced
  }, 180_000)

  it('imports a DOCX as LaTeX, compiles it, and exports DOCX with the original styles', async (ctx) => {
    if (!texOk) return ctx.skip()
    const bytes = readFileSync(path.join(ASSETS, 'sample.docx'))
    const { document } = await api('/v1/projects/import?filename=' + encodeURIComponent('协作写作.docx'), new Uint8Array(bytes))
    const fs = await files(document.id)
    const main = fs.find((f) => f.path === 'main.tex')!
    expect(main.text).toContain('\\documentclass[UTF8,a4paper,zihao=-4]{ctexart}')
    expect(main.text).toContain('\\begin{abstract}')
    expect(main.text).toContain('\\section{引言}')
    expect(main.text).not.toMatch(/\\section\{1 /)
    expect(main.text).not.toContain('\\label{ux')
    const { compile } = await api(`/v1/docs/${document.id}/compile`, {})
    expect(compile.errors).toBe(0)
    const r = await fetch(`${base}/v1/docs/${document.id}/export/docx?token=${encodeURIComponent(token)}`)
    expect(r.status).toBe(200)
    const xml = docxXml(await r.arrayBuffer())
    expect(xml).toContain('引言')
    expect(xml).toMatch(/w:pStyle w:val="Heading1"/)
    const src = await fetch(`${base}/v1/docs/${document.id}/source?token=${encodeURIComponent(token)}`)
    expect(Buffer.from(await src.arrayBuffer()).equals(bytes)).toBe(true)
  }, 180_000)

  it('finds signature spots in a contract, signs as the user, fills the date, compiles, and can unsign', async (ctx) => {
    if (!texOk) return ctx.skip()
    const { document } = await api('/v1/projects', { template: 'contract' })
    const docId = document.id as string
    const { spots } = await api(`/v1/docs/${docId}/signatures`)
    expect(spots.map((s: any) => [s.kind, s.label])).toEqual([
      ['seal', '甲方（盖章）'],
      ['sign', '法定代表人或授权代表（签字）'],
      ['date', '日期'],
      ['seal', '乙方（盖章）'],
      ['sign', '法定代表人或授权代表（签字）'],
      ['date', '日期'],
    ])
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAYAAADwdn+XAAAAFUlEQVR4nGNQUEj4TwlmGDVgOBgAABUWz4GWCOo/AAAAAElFTkSuQmCC'
    const target = spots[1]
    const face = 'data:image/png;base64,' + readFileSync(path.join(ASSETS, 'sample.docx')).subarray(0, 4000).toString('base64') // any bytes: the stand-in model only compares them
    const selfie = 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(2000, 7)]).toString('base64')
    await api('/v1/me/face', { photo: selfie, consent: true })
    expect(face).toBeTruthy()
    const r = await api(`/v1/docs/${docId}/sign`, { spot_id: target.id, image: png, photo: selfie })
    expect(r.dated).toBe(true)
    const signed = r.spots.find((s: any) => s.id === target.id)
    expect(signed).toMatchObject({ signed: true, signer: { name: '作者A' } })
    expect(r.spots.filter((s: any) => s.kind === 'date')).toHaveLength(1) // the first block's date is filled now
    const main = (await files(docId)).find((f) => f.path === 'main.tex')!.text!
    expect(main).toContain(`\\InkSign{${signed.image}}{作者A `)
    expect(main).toMatch(/日期：\\InkDate\{\d{4}年\d{1,2}月\d{1,2}日\}/)
    expect(main).toContain('\\providecommand{\\InkSign}')
    expect(main).toContain('\\providecommand{\\InkStamp}')
    // a seal goes in as a stamp
    const seal = r.spots.find((s: any) => s.kind === 'seal')
    const r2 = await api(`/v1/docs/${docId}/sign`, { spot_id: seal.id, image: png, photo: selfie })
    expect(r2.spots.find((s: any) => s.id === seal.id).signed).toBe(true)
    expect((await files(docId)).find((f) => f.path === 'main.tex')!.text).toContain('\\InkStamp{signatures/')
    expect((await files(docId)).some((f) => f.path === signed.image && f.kind === 'blob')).toBe(true)
    // signed text is attributed to the signer
    const { actors } = await api(`/v1/docs/${docId}/actors`)
    expect(actors.find((a: any) => a.kind === 'human' && a.chars > 0)?.user_name).toBe('作者A')
    const { compile } = await api(`/v1/docs/${docId}/compile`, {})
    expect(compile.errors).toBe(0)
    expect(compile.ok).toBe(true)
    await expect(api(`/v1/docs/${docId}/sign`, { spot_id: target.id, image: png, photo: selfie })).rejects.toThrow(/已经签过/)
    const u = await api(`/v1/docs/${docId}/unsign`, { spot_id: target.id, photo: selfie })
    expect(u.spots.find((s: any) => s.id === target.id).signed).toBe(false)
    expect(u.records.find((x: any) => x.spot_id === target.id && x.event === 'sign').removed_at).toBeTruthy()
    expect(u.chain.ok).toBe(true)
  }, 180_000)

  it('creates the bid template with its signature spots', async () => {
    const { document } = await api('/v1/projects', { template: 'bid' })
    const { spots } = await api(`/v1/docs/${document.id}/signatures`)
    expect(spots.filter((s: any) => s.kind !== 'date').map((s: any) => s.label)).toEqual([
      '投标人（盖章）',
      '法定代表人或其委托代理人（签字）',
      '投标人（盖章）',
      '法定代表人（签字）',
      '委托代理人（签字）',
    ])
  })

  it('imports a LaTeX .zip (one top folder, images as blobs) and compiles it', async (ctx) => {
    if (!texOk) return ctx.skip()
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
    const zip = zipSync({
      'paper/main.tex': strToU8('\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\section{Intro}\n\\input{body}\n\\includegraphics[width=1cm]{fig/dot.png}\n\\end{document}\n'),
      'paper/body.tex': strToU8('Hello from a zip.\n'),
      'paper/fig/dot.png': png,
      '__MACOSX/paper/._main.tex': strToU8('junk'),
    })
    const { document } = await api('/v1/projects/import?filename=paper.zip', zip)
    const fs = await files(document.id)
    expect(fs.map((f) => [f.path, f.kind])).toEqual([
      ['body.tex', 'text'],
      ['fig/dot.png', 'blob'],
      ['main.tex', 'text'],
    ])
    const { compile } = await api(`/v1/docs/${document.id}/compile`, {})
    expect(compile.errors).toBe(0)
    expect(compile.ok).toBe(true)
  }, 180_000)
})
