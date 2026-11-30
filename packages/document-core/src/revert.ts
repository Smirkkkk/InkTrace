/**
 * Bounded revert, planned at the Yjs item level and executed as text edits.
 *
 * For each file's Y.Text the plan:
 *   - removes every character the change set inserted that is still visible;
 *   - re-inserts, at its original relative position, the text the change set
 *     deleted;
 *   - never touches characters anyone else wrote. Text a collaborator typed
 *     inside the agent's text survives, and the file is flagged
 *     "interleaved" for a three-way review.
 *
 * The plan is a list of replace-range edits on the file's *current* text.
 * The room computes and applies it in one synchronous step, so it cannot go
 * stale; expectedText is kept for verification and reports. Requires gc: false.
 */
import * as Y from 'yjs'
import { overlaps, type ChangeSet } from './changes'
import { entries, textOf } from './model'
import { firstItem } from './attribution'

export interface TextEdit {
  /** Replace [start, end) of the current file text with `text`. */
  start: number
  end: number
  text: string
}

export interface FileRevert {
  fileId: string
  path: string
  expectedText: string
  /** Edits in descending order of `start`; apply in order. */
  edits: TextEdit[]
  removed: number
  restored: number
  interleaved: boolean
}

export interface RevertPlan {
  files: FileRevert[]
  removedChars: number
  restoredChars: number
  /** Deleted things the plan cannot restore as text (embeds, whole files). */
  unsupported: number
  /** paths of files where someone else's text sits inside the reverted text */
  interleaved: string[]
  /** files the reverted sessions created, empty once reverted: they go away */
  removeFiles: Array<{ fileId: string; path: string }>
}

function isFormat(c: any): boolean {
  return c && typeof c.key === 'string' && 'value' in c && c.str === undefined
}

export function planTextRevert(t: Y.Text, cs: ChangeSet): Omit<FileRevert, 'fileId' | 'path'> & { unsupported: number } {
  const dels: Array<{ start: number; end: number }> = []
  const insAt = new Map<number, string>()
  let index = 0
  let removed = 0
  let restored = 0
  let unsupported = 0
  let prevInserted: { client: number; end: number } | null = null
  let foreignSince = false
  let interleaved = false

  for (let it = firstItem(t) as any; it; it = it.right) {
    const c = it.content
    if (isFormat(c)) continue
    const client: number = it.id.client
    const clock: number = it.id.clock
    const ins = overlaps(cs.inserted, client, clock, it.length)
    if (!it.deleted) {
      if (it.countable && ins.length) {
        // The same operation's text continues after someone else's visible
        // text: clocks are contiguous and no operation boundary starts here.
        if (
          prevInserted &&
          prevInserted.client === client &&
          prevInserted.end === clock &&
          foreignSince &&
          !(cs.inserted.get(client) ?? []).some(([c0]) => c0 === clock)
        ) {
          interleaved = true
        }
        for (const [off, len] of ins) {
          dels.push({ start: index + off, end: index + off + len })
          removed += len
        }
        prevInserted = { client, end: clock + it.length }
        foreignSince = false
      } else if (it.countable) {
        foreignSince = true
      }
      if (it.countable) index += it.length
    } else {
      if (ins.length) {
        prevInserted = { client, end: clock + it.length }
        continue
      }
      const del = overlaps(cs.deleted, client, clock, it.length)
      if (!del.length || !it.countable) continue
      if (typeof c.str === 'string') {
        for (const [off, len] of del) {
          insAt.set(index, (insAt.get(index) ?? '') + c.str.slice(off, off + len))
          restored += len
        }
      } else {
        unsupported += 1
      }
    }
  }

  // Deletions are disjoint and restore points never fall strictly inside one.
  // Sort both by position (a restore point before a deletion starting at the
  // same place) and fold touching pieces into single replace-range edits.
  const pieces: TextEdit[] = [
    ...dels.map((d) => ({ start: d.start, end: d.end, text: '' })),
    ...[...insAt.entries()].map(([at, text]) => ({ start: at, end: at, text })),
  ].sort((a, b) => a.start - b.start || a.end - b.end)
  const edits: TextEdit[] = []
  for (const p of pieces) {
    const cur = edits[edits.length - 1]
    if (cur && p.start <= cur.end) {
      cur.end = Math.max(cur.end, p.end)
      cur.text += p.text
    } else edits.push({ ...p })
  }
  edits.reverse()
  return { expectedText: textOf(t), edits, removed, restored, interleaved, unsupported }
}

export function planRevert(doc: Y.Doc, cs: ChangeSet): RevertPlan {
  const plan: RevertPlan = { files: [], removedChars: 0, restoredChars: 0, unsupported: 0, interleaved: [], removeFiles: [] }
  const created = (m: unknown) => {
    const id = (m as any)?._item?.id
    return !!id && (cs.inserted.get(id.client) ?? []).some(([c, n]) => id.clock >= c && id.clock < c + n)
  }
  for (const e of entries(doc)) {
    if (!e.text) continue
    const r = planTextRevert(e.text, cs)
    plan.unsupported += r.unsupported
    if (created(e.map) && !applyEditsToString(r.expectedText, r.edits)) plan.removeFiles.push({ fileId: e.id, path: e.path })
    if (!r.edits.length) continue
    plan.files.push({ fileId: e.id, path: e.path, expectedText: r.expectedText, edits: r.edits, removed: r.removed, restored: r.restored, interleaved: r.interleaved })
    plan.removedChars += r.removed
    plan.restoredChars += r.restored
    if (r.interleaved) plan.interleaved.push(e.path)
  }
  return plan
}

/** Apply text edits to a string (for verification and tests). */
export function applyEditsToString(text: string, edits: TextEdit[]): string {
  let out = text
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end)
  return out
}

/** Apply a file plan to its Y.Text (inside the caller's transaction). */
export function applyEditsToYText(t: Y.Text, edits: TextEdit[]): void {
  for (const e of edits) {
    if (e.end > e.start) t.delete(e.start, e.end - e.start)
    if (e.text) t.insert(e.start, e.text)
  }
}
