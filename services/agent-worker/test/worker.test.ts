import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listBlocks } from '@inktrace/document-core'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { httpApi, remainingOccurrences, runReplaceTerm } from '../src/worker'

const WORKER = 'w-token'
let app: ReturnType<typeof createApp>
let base = ''

beforeAll(async () => {
  app = createApp(new MemoryStore(), { secret: 's', workerToken: WORKER, activeEditMs: 200, log: () => {} })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
})
afterAll(() => app.close())

async function api(path: string, token: string, body?: unknown) {
  const r = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return r.json()
}

describe('remainingOccurrences', () => {
  it('ignores matches that are part of the replacement', () => {
    expect(remainingOccurrences('agent 与 AI agent', 'agent', 'AI agent')).toBe(1)
    expect(remainingOccurrences('方法与方法', '方法', '框架')).toBe(2)
  })
})

describe('deterministic agent end to end', () => {
  it('replaces every occurrence through the operation entry point and reports completed', async () => {
    const { token } = await api('/v1/dev/login', '', { name: 'gina' })
    const { doc } = await api('/v1/docs', token, { title: 'd', sample: true })
    await api(`/v1/docs/${doc.id}/tasks`, token, { kind: 'replace_term', find: '方法', replace: '框架' })
    const w = httpApi(base, WORKER)
    const task = await w.claim()
    expect(task).toBeTruthy()
    const result = await runReplaceTerm(w, task!, { stepMs: 0 })
    expect(result.status).toBe('completed')
    expect(result.report.applied).toBe(result.report.total)
    const text = listBlocks(app.rooms.loaded(doc.id)!.doc).map((b) => b.text).join('\n')
    expect(text.includes('方法')).toBe(false)
    expect(text.includes('框架')).toBe(true)
    const { receipts } = await api(`/v1/docs/${doc.id}/receipts?task=${task!.id}`, token)
    expect(receipts.filter((r: { status: string }) => r.status === 'applied').length).toBe(result.report.applied)
  })

  it('stops writing as soon as the task is stopped', async () => {
    const { token } = await api('/v1/dev/login', '', { name: 'hank' })
    const { doc } = await api('/v1/docs', token, { title: 'd', paragraphs: ['A A A A A A', 'A A A A'] })
    const { task: created } = await api(`/v1/docs/${doc.id}/tasks`, token, { kind: 'replace_term', find: 'A', replace: 'B' })
    const w = httpApi(base, WORKER)
    const task = (await w.claim())!
    expect(task.id).toBe(created.id)
    let ops = 0
    const counting = { ...w, op: async (d: string, r: any) => {
      ops++
      if (ops === 3) await api(`/v1/tasks/${task.id}/stop`, token, {})
      return w.op(d, r)
    } }
    const result = await runReplaceTerm(counting, task, { stepMs: 0 })
    expect(result.status).toBe('cancelled')
    const text = listBlocks(app.rooms.loaded(doc.id)!.doc).map((b) => b.text).join('|')
    expect((text.match(/B/g) ?? []).length).toBe(2)
  })
})
