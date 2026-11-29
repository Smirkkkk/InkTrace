/**
 * Deterministic agent for M0 (spec v0.4: test the operation protocol with
 * programmatic operations before plugging in a model).
 *
 * The worker holds no document state and no write lock. Each step reads the
 * current block, proposes one operation with content preconditions, and acts
 * on the receipt: applied, stale (re-read), someone typing (come back later),
 * or stopped (exit immediately).
 */
import type { BlockInfo, OpRequest, Receipt } from '@inktrace/document-core'

export interface WorkerTask {
  id: string
  doc_id: string
  kind: string
  title: string
  params: Record<string, unknown>
  epoch: number
}

export interface WorkerApi {
  claim(): Promise<WorkerTask | null>
  blocks(docId: string): Promise<BlockInfo[]>
  op(docId: string, req: OpRequest): Promise<Receipt>
  progress(taskId: string, body: { status?: string; progress?: Record<string, unknown>; report?: Record<string, unknown> }): Promise<{ status: string }>
}

export interface RunOptions {
  stepMs: number
  sleep?: (ms: number) => Promise<void>
  log?: (msg: string, extra?: Record<string, unknown>) => void
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Occurrences of `find` that are not inside an occurrence of `replace` (for validation). */
export function remainingOccurrences(text: string, find: string, replace: string): number {
  let n = 0
  for (let i = text.indexOf(find); i >= 0; i = text.indexOf(find, i + find.length)) {
    const inReplacement = replace.includes(find) && (() => {
      const k = replace.indexOf(find)
      return text.slice(i - k, i - k + replace.length) === replace
    })()
    if (!inReplacement) n++
  }
  return n
}

export async function runReplaceTerm(api: WorkerApi, task: WorkerTask, opts: RunOptions) {
  const sleep = opts.sleep ?? defaultSleep
  const log = opts.log ?? (() => {})
  const find = String(task.params.find ?? '')
  const replace = String(task.params.replace ?? '')
  const blocks0 = await api.blocks(task.doc_id)
  const total = blocks0.reduce((s, b) => s + remainingOccurrences(b.text, find, replace), 0)
  // per block: where to search from next (so replacements containing `find` are not re-matched)
  const cursor = new Map<string, number>()
  const queue = blocks0.filter((b) => b.text.includes(find)).map((b) => b.id)
  const waits = new Map<string, number>()
  let applied = 0
  let seq = 0
  let stale = 0
  let deferred = 0
  const skipped: Array<{ block_id: string; reason: string }> = []

  await api.progress(task.id, { progress: { applied, total, current_block: null } })

  while (queue.length) {
    const blockId = queue[0]
    const block = (await api.blocks(task.doc_id)).find((b) => b.id === blockId)
    if (!block) {
      queue.shift()
      skipped.push({ block_id: blockId, reason: 'target_missing' })
      continue
    }
    const from = cursor.get(blockId) ?? 0
    const index = block.text.indexOf(find, Math.min(from, block.text.length))
    if (index < 0) {
      queue.shift()
      continue
    }
    const opId = `${task.id}:${++seq}`
    const req: OpRequest = {
      op_id: opId,
      task_id: task.id,
      task_epoch: task.epoch,
      op: {
        kind: 'replace_text',
        block_id: blockId,
        expected_block_hash: block.hash,
        index,
        length: find.length,
        expected_text: find,
        text: replace,
      },
    }
    await api.progress(task.id, { progress: { applied, total, current_block: blockId, current_index: index } })
    let receipt: Receipt
    try {
      receipt = await api.op(task.doc_id, req)
    } catch (err) {
      // network trouble: retry the same op_id once, the server returns the original receipt if it already ran
      log('op request failed, retrying with the same op_id', { opId, err: String(err) })
      await sleep(500)
      receipt = await api.op(task.doc_id, req)
    }
    if (receipt.status === 'applied') {
      applied++
      cursor.set(blockId, index + replace.length)
      await sleep(opts.stepMs)
      continue
    }
    if (receipt.status === 'denied') {
      // stopped, superseded or not allowed: no further writes
      return finish(api, task, receipt.reason === 'stale_epoch' || receipt.reason === 'task_not_running' ? 'cancelled' : 'failed', {
        applied,
        total,
        reason: receipt.reason,
        skipped,
      })
    }
    if (receipt.status === 'conflict' && receipt.reason === 'active_editing') {
      const n = (waits.get(blockId) ?? 0) + 1
      waits.set(blockId, n)
      if (n > 20) {
        queue.shift()
        skipped.push({ block_id: blockId, reason: 'active_editing' })
        continue
      }
      deferred++
      // do other blocks first, come back to this one later
      queue.push(queue.shift()!)
      await sleep(queue.length === 1 ? Math.max(receipt.retry_after_ms ?? 500, 200) : opts.stepMs)
      continue
    }
    if (receipt.status === 'conflict' && (receipt.reason === 'stale_block' || receipt.reason === 'stale_range')) {
      stale++
      if (stale > 50) return finish(api, task, 'failed', { applied, total, reason: 'too many stale reads', skipped })
      continue // re-read and re-plan this block
    }
    queue.shift()
    skipped.push({ block_id: blockId, reason: receipt.reason ?? receipt.status })
  }

  // validation: what is left in the document now (people may have edited meanwhile)
  const left = (await api.blocks(task.doc_id)).reduce((s, b) => s + remainingOccurrences(b.text, find, replace), 0)
  return finish(api, task, left === 0 && !skipped.length ? 'completed' : 'partial', {
    applied,
    total,
    remaining: left,
    deferred,
    stale_reads: stale,
    skipped,
  })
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
    op: async (docId, req) => (await call(`/v1/docs/${docId}/ops`, req)).receipt,
    progress: async (taskId, body) => (await call(`/v1/tasks/${taskId}/progress`, body)).task,
  }
}
