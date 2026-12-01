/**
 * Proposals on the PDF: the pending proposals applied to the text and typeset from snapshots must
 * be exactly what a whole compile gives once they are accepted. Needs real TeX
 * (INKTRACE_TEXLIVE_BIN), Linux and bubblewrap; skipped without them.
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
const WORKER = 'proposal-pdf-worker'
const SRC: ModelSource = { id: 'fake', kind: 'agent', name: 'Fake', vendor: 'Test Inc.', available: true, detail: 'test', models: [{ id: '', name: '' }], efforts: [''] }
const answers: Array<() => unknown> = []
const models: ModelSources = {
  list: async () => [SRC],
  resolve: async () => ({ source: SRC, model: '' }),
  complete: async () => ({ data: answers.shift()!(), ms: 1 }),
}

const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu'.split(' ')
const para = (i: number) => Array.from({ length: 90 }, (_, k) => words[(i * 7 + k * 3) % words.length] + (k % 13 === 12 ? '.' : '')).join(' ') + '.'
const body = Array.from({ length: 8 }, (_, s) => `\\section{Part ${s + 1}}\n${Array.from({ length: 6 }, (_, p) => (s === 5 && p === 1 ? 'The marked sentence stays short. ' : '') + para(s * 6 + p)).join('\n\n')}\n`).join('\n')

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

describe.skipIf(!ready)('proposals on the PDF', () => {
  beforeAll(async () => {
    app = createApp(new MemoryStore(), { secret: 'ppdf', workerToken: WORKER, dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-ppdf-')), assetsDir: path.join(__dirname, '../../server/assets'), texBin: texBin!, devLogin: true, models, fastPreview: true, log: () => {} })
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
    token = (await api('/v1/dev/login', { name: 'Reviewer' })).token
  }, 60_000)
  afterAll(async () => {
    await app?.close()
  })

  it('shows the pending proposals typeset, exactly as accepting them and compiling would', async () => {
    const zip = zipSync({ 'paper/main.tex': strToU8('% !TeX program = lualatex\n\\documentclass{article}\n\\begin{document}\n\\input{body}\n\\end{document}\n'), 'paper/body.tex': strToU8(body) })
    const { document } = await api('/v1/projects/import?filename=paper.zip', zip)
    const docId = document.id as string
    // nothing to show yet
    expect((await api(`/v1/docs/${docId}/proposals/preview`, {})).why).toBe('nothing')
    const first = (await api(`/v1/docs/${docId}/compile`, {})).compile
    expect(first.ok).toBe(true)

    // a review task proposes a longer sentence in part 6
    answers.push(() => ({ reply: 'Made it longer.', edits: [{ path: 'body.tex', find: 'The marked sentence stays short.', replace: 'The marked sentence is now a good deal longer, so that the lines after it move down a little.', why: 'test' }] }))
    await api(`/v1/docs/${docId}/chat`, { text: 'lengthen it', mode: 'review' })
    const task = (await httpApi(base, WORKER).claim())!
    expect((await runEdit(httpApi(base, WORKER), yjsRuntime(base.replace('http', 'ws') + '/v1/rooms'), task, { stepMs: 0, models })).status).toBe('completed')
    const pending = ((await api(`/v1/docs/${docId}/proposals`)).proposals as any[]).filter((p) => p.status === 'pending')
    expect(pending.length).toBeGreaterThan(0)

    const r = await api(`/v1/docs/${docId}/proposals/preview`, {})
    expect(r.preview).toBeTruthy()
    expect(r.applied).toBe(pending.length)
    expect(r.preview.pages.length).toBeGreaterThan(0)
    expect(r.preview.pages.every((p: any) => p.page > 1)).toBe(true)

    // nothing was written: the text still has the short sentence
    const files = (await api(`/v1/docs/${docId}/files?content=1`)).files as any[]
    expect(files.find((f) => f.path === 'body.tex').text).toContain('stays short')

    // accept them and compile: the same pages as the preview showed
    await api(`/v1/docs/${docId}/proposals/decide`, { ids: pending.map((p) => p.id), action: 'accept' })
    const after = (await api(`/v1/docs/${docId}/compile`, {})).compile
    expect(after.pages).toEqual(r.preview.fingerprints)
    expect(after.pages).not.toEqual(first.pages)
  }, 300_000)
})
