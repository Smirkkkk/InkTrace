/**
 * Deterministic agent (spec v0.4: test the protocol with programmatic
 * operations before plugging in a model).
 *
 * The worker holds no document state. Each operation:
 *   1. asks the server for a single-use operation session (refused once the
 *      task is stopped: the stop barrier);
 *   2. joins the room as a SuperDoc runtime with that session, so every
 *      character it writes is bound to this task and this operation;
 *   3. matches the target with the Document API and replaces it, guarded by
 *      the revision it read;
 *   4. commits a receipt; the server records it as applied only if the room
 *      actually received the write.
 * Blocks that someone is typing in are skipped and revisited later.
 */
import type { BlockInfo, Receipt } from '@inktrace/document-core'

export interface WorkerTask {
  id: string
  doc_id: string
  kind: string
  title: string
  params: Record<string, unknown>
  epoch: number
}

export interface Creds {
  session_id: string
  auth: string
}

export interface WorkerApi {
  claim(): Promise<WorkerTask | null>
  blocks(docId: string): Promise<BlockInfo[]>
  activity(docId: string): Promise<Record<string, number>>
  opSession(taskId: string, opId: string, epoch: number): Promise<Creds | { denied: string } | { receipt: Receipt }>
  commit(taskId: string, opId: string, body: Record<string, unknown>): Promise<Receipt>
  progress(taskId: string, body: { status?: string; progress?: Record<string, unknown>; report?: Record<string, unknown> }): Promise<{ status: string }>
}

export interface TextMatch {
  blockId: string
  start: number
  end: number
}

export interface DocSession {
  revision(): Promise<unknown>
  matches(pattern: string): Promise<TextMatch[]>
  replace(m: TextMatch, text: string, expectedRevision: unknown): Promise<{ ok: boolean; code?: string; message?: string }>
  close(): Promise<void>
}

export interface DocRuntime {
  open(docId: string, creds: Creds): Promise<DocSession>
}

export interface RunOptions {
  stepMs: number
  activeMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (msg: string, extra?: Record<string, unknown>) => void
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Positions of `find` in `text` that are not part of an occurrence of `replace`. */
export function occurrences(text: string, find: string, replace: string): number[] {
  const out: number[] = []
  const k = replace.indexOf(find)
  for (let i = text.indexOf(find); i >= 0; i = text.indexOf(find, i + Math.max(1, find.length))) {
    const inReplacement = k >= 0 && text.slice(i - k, i - k + replace.length) === replace
    if (!inReplacement) out.push(i)
  }
  return out
}

export const remainingOccurrences = (text: string, find: string, replace: string) => occurrences(text, find, replace).length

export async function runReplaceTerm(api: WorkerApi, runtime: DocRuntime, task: WorkerTask, opts: RunOptions) {
  const sleep = opts.sleep ?? defaultSleep
  const log = opts.log ?? (() => {})
  const activeMs = opts.activeMs ?? 2500
  const find = String(task.params.find ?? '')
  const replace = String(task.params.replace ?? '')
  const count = (bs: BlockInfo[]) => bs.reduce((s, b) => s + remainingOccurrences(b.text, find, replace), 0)
  const total = count(await api.blocks(task.doc_id))
  let applied = 0
  let seq = 0
  let deferred = 0
  let conflicts = 0
  let waits = 0
  const skipped: Array<{ block_id: string; reason: string }> = []
  const failedAt = new Set<string>()

  await api.progress(task.id, { progress: { applied, total, current_block: null } })

  for (let guard = 0; guard < total * 4 + 20; guard++) {
    const blocks = await api.blocks(task.doc_id)
    const busy = await api.activity(task.doc_id)
    const candidates: Array<{ block: BlockInfo; index: number }> = []
    for (const b of blocks) for (const i of occurrences(b.text, find, replace)) if (!failedAt.has(`${b.id}:${i}:${b.hash}`)) candidates.push({ block: b, index: i })
    if (!candidates.length) break
    const free = candidates.filter((c) => !(c.block.id in busy) || busy[c.block.id] >= activeMs)
    if (!free.length) {
      // everything left is where someone is typing: wait for them
      if (++waits > 60) break
      deferred++
      await api.progress(task.id, { progress: { applied, total, current_block: candidates[0].block.id, waiting: true } })
      await sleep(Math.max(300, activeMs - Math.min(...candidates.map((c) => busy[c.block.id] ?? 0))))
      continue
    }
    if (free.length < candidates.length) deferred++
    const { block, index } = free[0]
    const opId = `${task.id}.${++seq}`
    const granted = await api.opSession(task.id, opId, task.epoch)
    if ('denied' in granted) return finish(api, task, 'cancelled', { applied, total, reason: granted.denied, skipped })
    if ('receipt' in granted) continue
    await api.progress(task.id, { progress: { applied, total, current_block: block.id } })

    let body: Record<string, unknown> = { session_id: granted.session_id, block_id: block.id, start: index, before: find, after: replace }
    let doc: DocSession | null = null
    try {
      doc = await runtime.open(task.doc_id, granted)
      const rev = await doc.revision()
      const m = (await doc.matches(find)).find((x) => x.blockId === block.id && x.start === index)
      if (!m) {
        body = { ...body, status: 'conflict', reason: 'stale_target' }
      } else {
        const res = await doc.replace(m, replace, rev)
        body = res.ok ? { ...body, status: 'applied' } : { ...body, status: res.code === 'REVISION_MISMATCH' ? 'conflict' : 'failed', reason: res.code ?? res.message }
      }
    } catch (err: any) {
      body = { ...body, status: 'failed', reason: String(err?.code ?? err?.message ?? err) }
      log('operation failed', { opId, err: String(err?.message ?? err) })
    }
    const receipt = await api.commit(task.id, opId, body)
    await doc?.close().catch(() => {})
    if (receipt.status === 'applied') {
      applied++
      await sleep(opts.stepMs)
      continue
    }
    if (receipt.status === 'denied') {
      return finish(api, task, receipt.reason === 'stopped' ? 'cancelled' : 'failed', { applied, total, reason: receipt.reason, skipped })
    }
    conflicts++
    if (receipt.status === 'failed') {
      failedAt.add(`${block.id}:${index}:${block.hash}`)
      skipped.push({ block_id: block.id, reason: receipt.reason ?? 'failed' })
    }
    if (conflicts > total * 3 + 10) break
  }

  const left = count(await api.blocks(task.doc_id))
  return finish(api, task, left === 0 ? 'completed' : 'partial', { applied, total, remaining: left, deferred, conflicts, skipped })
}

async function finish(api: WorkerApi, task: WorkerTask, status: string, report: Record<string, unknown>) {
  const res = await api.progress(task.id, { status, report, progress: { applied: report.applied, total: report.total, current_block: null } })
  return { status: res.status, report }
}

export function httpApi(serverUrl: string, token: string): WorkerApi {
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(serverUrl + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const j = await r.json()
    if (!r.ok) throw new Error(`${path}: ${r.status} ${j.error ?? ''}`)
    return j
  }
  return {
    claim: async () => (await call('/v1/worker/claim', {})).task,
    blocks: async (docId) => (await call(`/v1/docs/${docId}/blocks`)).blocks,
    activity: async (docId) => (await call(`/v1/docs/${docId}/activity`)).blocks,
    opSession: async (taskId, opId, epoch) => call(`/v1/tasks/${taskId}/ops`, { op_id: opId, task_epoch: epoch }),
    commit: async (taskId, opId, body) => (await call(`/v1/tasks/${taskId}/ops/${encodeURIComponent(opId)}/commit`, body)).receipt,
    progress: async (taskId, body) => (await call(`/v1/tasks/${taskId}/progress`, body)).task,
  }
}

const story = { kind: 'story', storyType: 'body' } as const

/** DocRuntime backed by the SuperDoc Node SDK (one host process per worker). */
export function superdocRuntime(wsUrl: string, user = { name: 'InkTrace Agent', email: 'agent@inktrace.local' }): DocRuntime & { dispose(): Promise<void> } {
  let clientP: Promise<any> | null = null
  const client = () => {
    if (!clientP) {
      clientP = (async () => {
        const mod: any = await import('@superdoc/sdk')
        const c = new mod.SuperDocClient({ user })
        await c.connect()
        return c
      })().catch((e) => {
        clientP = null
        throw e
      })
    }
    return clientP
  }
  return {
    async open(docId, creds) {
      const c = await client()
      const d = await c.open({
        collaboration: { providerType: 'y-websocket', url: wsUrl, documentId: docId, roomMode: 'join', params: { session: creds.session_id, auth: creds.auth } },
      })
      return {
        revision: async () => (await d.info())?.document?.revision,
        matches: async (pattern) => {
          const r = await d.query.match({ select: { type: 'text', pattern }, require: 'all' }).catch(() => ({ items: [] }))
          return (r.items ?? [])
            .filter((it: any) => it.target?.kind === 'selection' && it.target.start?.blockId === it.target.end?.blockId)
            .map((it: any) => ({ blockId: String(it.target.start.blockId), start: Number(it.target.start.offset), end: Number(it.target.end.offset) }))
        },
        replace: async (m, text, expectedRevision) => {
          const target = { kind: 'selection', start: { kind: 'text', blockId: m.blockId, offset: m.start, story }, end: { kind: 'text', blockId: m.blockId, offset: m.end, story }, story }
          try {
            const out = await d.replace({ target, text }, { changeMode: 'direct', ...(expectedRevision !== undefined ? { expectedRevision } : {}) })
            const rc = out?.receipt ?? out
            return rc?.success ? { ok: true } : { ok: false, code: rc?.failure?.code, message: rc?.failure?.message }
          } catch (err: any) {
            return { ok: false, code: err?.code ?? 'ERROR', message: String(err?.message ?? err) }
          }
        },
        close: () => d.close({ discard: true }),
      }
    },
    async dispose() {
      if (clientP) (await clientP).dispose().catch(() => {})
      clientP = null
    },
  }
}
