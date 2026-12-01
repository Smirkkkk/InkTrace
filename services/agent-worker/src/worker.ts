/**
 * Deterministic agent over the LaTeX source (spec v0.5: test the protocol
 * with programmatic operations before plugging in a model).
 *
 * The worker holds no document state. Each operation:
 *   1. asks the server for a single-use operation session (refused once the
 *      task is stopped: the stop barrier);
 *   2. joins the room as a Yjs client with that session, so every character
 *      it writes is bound to this task and this operation;
 *   3. replaces the target in one transaction, after checking that the text
 *      at that position is still what it read;
 *   4. commits a receipt; the server records it as applied only if the room
 *      actually received the write.
 * Paragraphs someone is typing in are skipped and revisited later. Text in
 * comments, command names and arguments such as \label{}, \ref{}, \cite{},
 * \input{} or \begin{} is never touched.
 */
import * as Y from 'yjs'
import { createTextFile, fileById, fileByPath, paragraphRange, protectedMask, type Receipt } from '@inktrace/document-core'

export interface WorkerTask {
  id: string
  /** the paper; null for a person's own agent (kind "home"), which works across all their papers */
  doc_id: string
  kind: string
  title: string
  params: Record<string, unknown>
  epoch: number
  /** where a long task stood when its last worker stopped: it goes on from there */
  state?: Record<string, unknown> | null
}

/** What a person's own agent knows: their papers, its conversation with them, their preferences. */
export interface HomeContext {
  papers: Array<{ id: string; title: string; role: string | null; owner: string | null; updated_at: string; pending: number; last: { text: string; at: string } | null }>
  history: Array<{ at: string; who: 'person' | 'agent'; text: string; sent?: Array<{ paper: string; error: string | null; task: TaskContext['history'][number]['task'] }> }>
  preferences: string[]
}
/** a request handed to a paper, and the task it became there */
export interface Sent {
  doc_id: string
  task_id: string | null
  error: string | null
}

export interface Creds {
  session_id: string
  auth: string
}

export interface WorkerFile {
  id: string
  path: string
  kind: 'text' | 'blob'
  hash: string
  text?: string
}

export type Activity = Record<string, Array<{ offset: number; ago_ms: number }>>

export interface ProposeResult {
  created: number
  groups: number
  skipped: Array<{ path: string; reason: string }>
}

export interface EditSpec {
  path: string
  file_id?: string
  find: string
  replace: string
  why?: string
  /** an offset near the intended place, when `find` occurs more than once */
  near?: number
}

/** What the agent keeps in mind for a task besides the files (GET /v1/tasks/:id/context). */
export interface TaskContext {
  /** this project's conversation before the request, oldest first */
  history: Array<{
    at: string
    who: 'person' | 'agent'
    name?: string
    text: string
    /** what became of an agent task, with its last message */
    task?: { kind: string; status: string; mode: string | null; reverted: boolean; applied: number; proposed: number; accepted: number; rejected: number; pending: number; notes: Array<{ before: string; after: string; comment: string }> } | null
  }>
  /** what the requester wants in all their papers */
  preferences: string[]
  /** proposals still waiting, for decisions asked for in words */
  pending: Array<{ id: string; path: string; line: number | null; before: string; after: string; why: string | null; task: string; stale: boolean; by?: string }>
  pending_total: number
}
/** The draft typeset on a copy (POST /v1/tasks/:id/try). */
export interface TryResult {
  ok: boolean
  ms: number
  applied: number
  skipped: Array<{ path: string; find: string; reason: string }>
  pages: number | null
  errors: Array<{ file: string | null; line: number | null; message: string }>
  overfull: Array<{ file: string | null; line: number | null; message: string }>
  warnings: Array<{ file: string | null; line: number | null; message: string }>
  layout: Array<{ page: number; starts: string; ends: string; headings: string[]; captions: string[]; fill: number }> | null
}
export interface PlanItem {
  ids: string[]
  action: 'accept' | 'reject'
  comment: string | null
}

export interface WorkerApi {
  claim(): Promise<WorkerTask | null>
  /** the conversation, preferences and pending proposals for a task (null: a server without them) */
  context?(taskId: string): Promise<TaskContext | null>
  /** preferences the requester stated, kept for all their papers */
  remember?(taskId: string, items: string[]): Promise<void>
  /** decisions on proposals the requester asked for in words: a card to confirm (`text` goes with it) */
  plan?(taskId: string, items: PlanItem[], text: string): Promise<{ message: unknown | null } | null>
  /** typeset the draft on a copy of the project (nobody's text changes) */
  tryDraft?(taskId: string, edits: EditSpec[], files: Array<{ path: string; content: string }>): Promise<TryResult>
  /** one page of the last try, as text */
  tryPage?(taskId: string, page: number): Promise<{ page: number; pages: number; text: string }>
  /** review mode: hand edits to the server as proposals (refused once the task is stopped) */
  propose(taskId: string, epoch: number, edits: EditSpec[], revises?: string | null): Promise<ProposeResult | { denied: string }>
  /** a message from the agent in the project chat (a person's own agent: with the requests it handed on) */
  say(taskId: string, text: string, sent?: Sent[]): Promise<void>
  /** still at it: keeps the task from being taken over; says whether it still runs */
  beat?(taskId: string, epoch: number): Promise<{ status: string }>
  /** where a long task stands, to go on from after an interruption */
  saveState?(taskId: string, epoch: number, state: Record<string, unknown>): Promise<void>
  /** what the requester said to the task since it last asked */
  inbox?(taskId: string): Promise<Array<{ id: string; text: string; at: string }>>
  /** a person's own agent: their papers, its conversation with them, their preferences */
  home?(taskId: string): Promise<HomeContext>
  /** a person's own agent: the text files of one of their papers */
  paperFiles?(taskId: string, docId: string): Promise<{ main: string | null; files: WorkerFile[] }>
  /** a person's own agent: one paper's conversation */
  paperHistory?(taskId: string, docId: string): Promise<{ history: TaskContext['history']; pending: number }>
  /** a person's own agent: requests handed to papers, each done there by that paper's agent */
  dispatch?(taskId: string, epoch: number, requests: Array<{ doc_id: string; text: string }>): Promise<{ sent: Sent[] } | { denied: string }>
  /** a proposal and where it is now */
  proposal(id: string): Promise<any>
  /** the person's own key for a task that uses one (the server's worker only) */
  credential(taskId: string): Promise<{ provider: 'anthropic' | 'openai' | 'openrouter' | 'compatible'; apiKey: string; baseUrl: string | null }>
  files(docId: string): Promise<WorkerFile[]>
  activity(docId: string): Promise<Activity>
  opSession(taskId: string, opId: string, epoch: number): Promise<Creds | { denied: string } | { receipt: Receipt }>
  commit(taskId: string, opId: string, body: Record<string, unknown>): Promise<Receipt>
  progress(taskId: string, body: { status?: string; progress?: Record<string, unknown>; report?: Record<string, unknown> }): Promise<{ status: string }>
  /** build a figure (figures/<name>/plot.py), with unsaved texts over its files; `save` puts the PDF in the project */
  figure(docId: string, name: string, texts: Record<string, string>, save?: boolean): Promise<{ ok: boolean; log: string; line: number | null }>
}

export interface DocSession {
  text(fileId: string): string | null
  /** Replace [start, end) if it still reads `expected`. */
  replace(fileId: string, start: number, end: number, expected: string, text: string): { ok: boolean; code?: string }
  /** Create a text file, unless there is a file at that path already. */
  create(path: string, text: string): { ok: boolean; fileId?: string; code?: string }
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

/**
 * Positions of `find` in `text` that an agent may edit: not inside an
 * occurrence of `replace`, not in comments, command names or protected
 * arguments.
 */
export function occurrences(text: string, find: string, replace: string): number[] {
  const out: number[] = []
  const k = replace.indexOf(find)
  const mask = protectedMask(text)
  for (let i = text.indexOf(find); i >= 0; i = text.indexOf(find, i + Math.max(1, find.length))) {
    const inReplacement = k >= 0 && text.slice(i - k, i - k + replace.length) === replace
    if (inReplacement) continue
    let blocked = false
    for (let j = i; j < i + find.length; j++) if (mask[j]) blocked = true
    if (!blocked) out.push(i)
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
  const texts = async () => (await api.files(task.doc_id)).filter((f) => f.kind === 'text' && typeof f.text === 'string')
  const count = (fs: WorkerFile[]) => fs.reduce((s, f) => s + remainingOccurrences(f.text!, find, replace), 0)
  const total = count(await texts())
  let applied = 0
  let seq = 0
  let deferred = 0
  let conflicts = 0
  let waits = 0
  const skipped: Array<{ path: string; reason: string }> = []
  const failedAt = new Set<string>()

  await api.progress(task.id, { progress: { applied, total, current_path: null } })

  for (let guard = 0; guard < total * 4 + 20; guard++) {
    const files = await texts()
    const busy = await api.activity(task.doc_id)
    const candidates: Array<{ file: WorkerFile; index: number; busyAgo: number | null }> = []
    for (const f of files) {
      for (const i of occurrences(f.text!, find, replace)) {
        if (failedAt.has(`${f.id}:${i}:${f.hash}`)) continue
        const [a, b] = paragraphRange(f.text!, i)
        const near = (busy[f.id] ?? []).filter((e) => e.offset >= a && e.offset <= b)
        candidates.push({ file: f, index: i, busyAgo: near.length ? Math.min(...near.map((e) => e.ago_ms)) : null })
      }
    }
    if (!candidates.length) break
    const free = candidates.filter((c) => c.busyAgo === null || c.busyAgo >= activeMs)
    if (!free.length) {
      // everything left is where someone is typing: wait for them
      if (++waits > 60) break
      deferred++
      await api.progress(task.id, { progress: { applied, total, current_path: candidates[0].file.path, waiting: true } })
      await sleep(Math.max(300, activeMs - Math.max(...candidates.map((c) => c.busyAgo ?? 0))))
      continue
    }
    if (free.length < candidates.length) deferred++
    const { file, index } = free[0]
    const opId = `${task.id}.${++seq}`
    const granted = await api.opSession(task.id, opId, task.epoch)
    if ('denied' in granted) return finish(api, task, 'cancelled', { applied, total, reason: granted.denied, skipped })
    if ('receipt' in granted) continue
    await api.progress(task.id, { progress: { applied, total, current_path: file.path, current_file: file.id, current_offset: index } })

    let body: Record<string, unknown> = { session_id: granted.session_id, file_id: file.id, path: file.path, start: index, before: find, after: replace }
    let doc: DocSession | null = null
    try {
      doc = await runtime.open(task.doc_id, granted)
      const res = doc.replace(file.id, index, index + find.length, find, replace)
      body = res.ok ? { ...body, status: 'applied' } : { ...body, status: 'conflict', reason: res.code ?? 'stale_target' }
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
      failedAt.add(`${file.id}:${index}:${file.hash}`)
      skipped.push({ path: file.path, reason: receipt.reason ?? 'failed' })
    }
    if (conflicts > total * 3 + 10) break
  }

  const left = count(await texts())
  return finish(api, task, left === 0 ? 'completed' : 'partial', { applied, total, remaining: left, deferred, conflicts, skipped })
}

export async function finish(api: WorkerApi, task: WorkerTask, status: string, report: Record<string, unknown>) {
  const res = await api.progress(task.id, { status, report, progress: { applied: report.applied, total: report.total, current_path: null } })
  return { status: res.status, report }
}

/** `onClaim` sees the whole reply to each claim: the server can ask a person's agent to look at its models again */
export function httpApi(serverUrl: string, token: string, hooks: { onClaim?: (reply: Record<string, unknown>) => void } = {}): WorkerApi {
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
    claim: async () => {
      const reply = await call('/v1/worker/claim', {})
      hooks.onClaim?.(reply)
      return reply.task
    },
    propose: async (taskId, epoch, edits, revises) => call(`/v1/tasks/${taskId}/proposals`, { task_epoch: epoch, edits, revises: revises ?? null }),
    say: async (taskId, text, sent) => void (await call(`/v1/tasks/${taskId}/say`, { text, ...(sent?.length ? { sent } : {}) })),
    beat: async (taskId, epoch) => call(`/v1/tasks/${taskId}/beat`, { task_epoch: epoch }),
    saveState: async (taskId, epoch, state) => void (await call(`/v1/tasks/${taskId}/state`, { task_epoch: epoch, state })),
    inbox: async (taskId) => (await call(`/v1/tasks/${taskId}/inbox`)).messages,
    home: async (taskId) => call(`/v1/tasks/${taskId}/home`),
    paperFiles: async (taskId, docId) => call(`/v1/tasks/${taskId}/papers/${encodeURIComponent(docId)}/files`),
    paperHistory: async (taskId, docId) => call(`/v1/tasks/${taskId}/papers/${encodeURIComponent(docId)}/history`),
    dispatch: async (taskId, epoch, requests) => call(`/v1/tasks/${taskId}/dispatch`, { task_epoch: epoch, requests }),
    context: async (taskId) => call(`/v1/tasks/${taskId}/context`).catch(() => null),
    remember: async (taskId, items) => void (await call(`/v1/tasks/${taskId}/remember`, { items })),
    plan: async (taskId, items, text) => call(`/v1/tasks/${taskId}/plan`, { items, text }),
    tryDraft: async (taskId, edits, files) => call(`/v1/tasks/${taskId}/try`, { edits, files }),
    tryPage: async (taskId, page) => call(`/v1/tasks/${taskId}/try/pages/${page}`),
    proposal: async (id) => (await call(`/v1/proposals/${encodeURIComponent(id)}`)).proposal,
    credential: async (taskId) => call(`/v1/tasks/${taskId}/credential`),
    files: async (docId) => (await call(`/v1/docs/${docId}/files?content=1`)).files,
    activity: async (docId) => (await call(`/v1/docs/${docId}/activity`)).files,
    opSession: async (taskId, opId, epoch) => call(`/v1/tasks/${taskId}/ops`, { op_id: opId, task_epoch: epoch }),
    commit: async (taskId, opId, body) => (await call(`/v1/tasks/${taskId}/ops/${encodeURIComponent(opId)}/commit`, body)).receipt,
    progress: async (taskId, body) => (await call(`/v1/tasks/${taskId}/progress`, body)).task,
    figure: async (docId, name, texts, save) => call(`/v1/docs/${docId}/figures/${encodeURIComponent(name)}/build`, { texts, preview: false, save: !!save }),
  }
}

/**
 * DocRuntime over y-websocket: a fresh Y.Doc (fresh client id) per session,
 * synced from the room before any edit.
 */
export function yjsRuntime(wsUrl: string, opts: { syncTimeoutMs?: number } = {}): DocRuntime {
  return {
    async open(docId, creds) {
      const [{ WebsocketProvider }, { default: WebSocket }] = await Promise.all([import('y-websocket'), import('ws')])
      const doc = new Y.Doc({ gc: false })
      const provider = new WebsocketProvider(wsUrl, docId, doc, {
        params: { session: creds.session_id, auth: creds.auth },
        WebSocketPolyfill: WebSocket as any,
        connect: true,
        disableBc: true,
        maxBackoffTime: 1000,
      })
      provider.awareness.setLocalState(null)
      let closedWith: string | null = null
      provider.on('connection-close', (ev: any) => {
        if (ev?.code >= 4000) {
          closedWith = `${ev.code} ${ev.reason ?? ''}`.trim()
          provider.shouldConnect = false
        }
      })
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(closedWith ? 'room refused: ' + closedWith : 'sync timeout')), opts.syncTimeoutMs ?? 8000)
        const done = (synced: boolean) => {
          if (!synced) return
          clearTimeout(t)
          resolve()
        }
        if (provider.synced) done(true)
        provider.on('sync', done)
      }).catch((e) => {
        provider.destroy()
        doc.destroy()
        throw e
      })
      return {
        text(fileId) {
          return fileById(doc, fileId)?.text?.toString() ?? null
        },
        replace(fileId, start, end, expected, text) {
          if (closedWith) return { ok: false, code: 'session_closed' }
          const t = fileById(doc, fileId)?.text
          if (!t) return { ok: false, code: 'file_missing' }
          if (t.toString().slice(start, end) !== expected) return { ok: false, code: 'stale_target' }
          doc.transact(() => {
            if (end > start) t.delete(start, end - start)
            if (text) t.insert(start, text)
          })
          return { ok: true }
        },
        create(path, text) {
          if (closedWith) return { ok: false, code: 'session_closed' }
          if (fileByPath(doc, path)) return { ok: false, code: 'exists' }
          let fileId = ''
          doc.transact(() => (fileId = createTextFile(doc, path, text)))
          return { ok: true, fileId }
        },
        async close() {
          // let the update leave the socket before closing it
          const ws: any = (provider as any).ws
          for (let i = 0; i < 50 && ws && ws.readyState === 1 && ws.bufferedAmount > 0; i++) await new Promise((r) => setTimeout(r, 10))
          provider.destroy()
          doc.destroy()
        },
      }
    },
  }
}
