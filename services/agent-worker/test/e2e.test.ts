/**
 * End to end with the real SuperDoc runtime: DOCX import on the server, agent
 * edits through SDK sessions, a collaborator typing inside the agent's text,
 * bounded revert, stop barrier, per-operation revert and DOCX export.
 * Slow (a SuperDoc host process); skipped if the SDK cannot start.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { textSelection } from '../../server/src/superdoc'
import { httpApi, occurrences, runReplaceTerm, superdocRuntime, type WorkerApi } from '../src/worker'

const WORKER = 'e2e-worker'
let app: ReturnType<typeof createApp>
let base = ''
let runtime: ReturnType<typeof superdocRuntime>
let token = ''
let sdkOk = true

beforeAll(async () => {
  app = createApp(new MemoryStore(), {
    secret: 'e2e',
    workerToken: WORKER,
    dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-e2e-')),
    assetsDir: path.join(__dirname, '../../server/assets'),
    log: () => {},
  })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  runtime = superdocRuntime(base.replace('http', 'ws') + '/v1/rooms')
  sdkOk = await app.superdoc.available()
  token = (await api('/v1/dev/login', { name: '作者A' })).token
}, 120_000)

afterAll(async () => {
  await runtime?.dispose()
  await app?.close()
})

async function api(p: string, body?: unknown, auth = token) {
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) throw new Error(`${p}: ${r.status} ${j.error}`)
  return j
}

const allText = async (docId: string) => ((await api(`/v1/docs/${docId}/blocks`)).blocks as Array<{ text: string }>).map((b) => b.text).join('\n')

async function sampleWithTask(find: string, replace: string) {
  const { document } = await api('/v1/projects', { template: 'sample' })
  const { task } = await api(`/v1/docs/${document.id}/tasks`, { kind: 'replace_term', find, replace })
  const w = httpApi(base, WORKER)
  const claimed = await w.claim()
  expect(claimed?.id).toBe(task.id)
  return { docId: document.id as string, task: claimed!, w }
}

describe('SuperDoc end to end', () => {
  it('imports the DOCX, lets the agent replace every match, and reverts while keeping a collaborator edit', async (ctx) => {
    if (!sdkOk) return ctx.skip()
    const { docId, task, w } = await sampleWithTask('方法', '分析框架')
    const before = await allText(docId)
    const total = occurrences(before, '方法', '分析框架').length
    expect(total).toBeGreaterThan(3)

    const result = await runReplaceTerm(w, runtime, task, { stepMs: 0 })
    expect(result.status).toBe('completed')
    expect(result.report.applied).toBe(total)
    const after = await allText(docId)
    expect(occurrences(after, '方法', '分析框架')).toEqual([])

    // receipts are bound to single-use sessions and attributed to the agent
    const { receipts } = await api(`/v1/docs/${docId}/receipts?task=${task.id}`)
    expect(receipts.filter((r: any) => r.status === 'applied')).toHaveLength(total)
    const { actors } = await api(`/v1/docs/${docId}/actors`)
    expect(actors.filter((a: any) => a.kind === 'agent' && a.chars > 0).length).toBeGreaterThan(0)

    // a collaborator (a second SuperDoc session) types inside the agent's text
    const { blocks } = await api(`/v1/docs/${docId}/blocks`)
    const target = blocks.find((b: any) => b.text.includes('分析框架'))
    const at = target.text.indexOf('分析框架') + 2
    const human = await api(`/v1/docs/${docId}/sessions`, {})
    const hs = await runtime.open(docId, { session_id: human.session_id, auth: human.auth })
    const rev = await hs.revision()
    const ins = await hs.replace({ blockId: target.id, start: at, end: at }, '统一', rev)
    expect(ins.ok).toBe(true)
    await hs.close()
    await new Promise((r) => setTimeout(r, 400))
    expect((await allText(docId)).includes('分析统一框架')).toBe(true)

    const { report } = await api(`/v1/tasks/${task.id}/revert`, {})
    expect(report.interleaved).toContain(target.id)
    const reverted = await allText(docId)
    expect(reverted.includes('分析框架')).toBe(false)
    expect(reverted.includes('方法统一')).toBe(true)
    expect(occurrences(reverted, '方法', '分析框架').length).toBe(total)

    // export reflects the room, with the collaborator's text and the restored originals
    const r = await fetch(`${base}/v1/docs/${docId}/export?token=${encodeURIComponent(token)}`)
    expect(r.status).toBe(200)
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'inktrace-x-')), 'out.docx')
    writeFileSync(file, Buffer.from(await r.arrayBuffer()))
    const xml = execFileSync('python3', ['-c', 'import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).read("word/document.xml").decode())', file]).toString()
    expect(xml.includes('方法统一')).toBe(true)
    expect(xml.includes('Heading1')).toBe(true)
  }, 240_000)

  it('stops the agent: no write lands after the stop', async (ctx) => {
    if (!sdkOk) return ctx.skip()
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
  }, 240_000)

  it('reverts a single operation and leaves the rest of the task', async (ctx) => {
    if (!sdkOk) return ctx.skip()
    const { docId, task, w } = await sampleWithTask('方法', '框架')
    await runReplaceTerm(w, runtime, task, { stepMs: 0 })
    const { receipts } = await api(`/v1/docs/${docId}/receipts?task=${task.id}`)
    const first = receipts.find((r: any) => r.status === 'applied')
    const n0 = ((await allText(docId)).match(/方法/g) ?? []).length
    await api(`/v1/ops/${encodeURIComponent(first.op_id)}/revert`, {})
    const t = await allText(docId)
    expect((t.match(/方法/g) ?? []).length).toBe(n0 + 1)
    expect((t.match(/框架/g) ?? []).length).toBeGreaterThan(0)
  }, 240_000)

  it('exposes the selection helper used for SuperDoc targets', () => {
    expect(textSelection('00000001', 1, 3)).toMatchObject({ kind: 'selection', start: { blockId: '00000001', offset: 1 }, end: { offset: 3 } })
  })
})
