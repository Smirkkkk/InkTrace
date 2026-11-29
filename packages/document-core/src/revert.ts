/**
 * Bounded revert of a change set (one operation or a whole agent task).
 *
 * Mechanical definition (spec v0.4, "打断 纠正与有边界的撤回"):
 *   - delete every item the change set inserted that is still visible;
 *   - re-insert, at its original relative position, the text the change set
 *     deleted;
 *   - never touch items created by anyone else. A collaborator's text C typed
 *     inside the agent's B survives, and the block is flagged "interleaved"
 *     because the mechanical result may need a three-way review.
 *
 * Requires the document to keep deleted content (Y.Doc({ gc: false })).
 * The revert is written as a new change under its own clientID, so history is
 * appended, never rewritten.
 */
import * as Y from 'yjs'
import { overlaps, type ChangeSet } from './changes'
import { blockId, getFragment } from './model'
import { firstItem } from './attribution'

export interface RevertReport {
  removedChars: number
  restoredChars: number
  removedBlocks: number
  /** Deleted objects that M0 cannot restore (whole blocks, embeds, formatting). */
  unsupported: number
  /** Block ids where someone else's text sits inside the reverted insertion. */
  interleaved: string[]
}

type Op =
  | { kind: 'del'; index: number; len: number; seq: number }
  | { kind: 'ins'; index: number; len: number; seq: number; text: string; attrs: Record<string, unknown> }

interface Target {
  parent: Y.XmlFragment | Y.XmlText
  block: string | null
  ops: Op[]
}

function isFormat(c: any): boolean {
  return c && typeof c.key === 'string' && 'value' in c && c.str === undefined
}

export function revertChangeSet(
  doc: Y.Doc,
  cs: ChangeSet,
  opts: { actorClient: number; origin?: unknown },
): RevertReport {
  const report: RevertReport = { removedChars: 0, restoredChars: 0, removedBlocks: 0, unsupported: 0, interleaved: [] }
  const targets: Target[] = []
  const frag = getFragment(doc)
  let seq = 0

  const scan = (parent: Y.XmlFragment | Y.XmlText, block: string | null, isText: boolean) => {
    const t: Target = { parent, block, ops: [] }
    let index = 0
    const attrs: Record<string, unknown> = {}
    let prevInserted: { client: number; end: number } | null = null
    let foreignSince = false
    let interleaved = false
    for (let it = firstItem(parent) as any; it; it = it.right) {
      const c = it.content
      if (isFormat(c)) {
        if (!it.deleted) {
          if (c.value === null) delete attrs[c.key]
          else attrs[c.key] = c.value
        }
        continue
      }
      const client: number = it.id.client
      const clock: number = it.id.clock
      const ins = overlaps(cs.inserted, client, clock, it.length)
      if (!it.deleted) {
        if (it.countable && ins.length) {
          // Same operation's text continues after someone else's visible text:
          // clocks are contiguous and no operation boundary starts here.
          if (
            prevInserted &&
            prevInserted.client === client &&
            prevInserted.end === clock &&
            foreignSince &&
            !(cs.inserted.get(client) ?? []).some(([c]) => c === clock)
          ) {
            interleaved = true
          }
          for (const [off, len] of ins) {
            t.ops.push({ kind: 'del', index: index + off, len, seq: seq++ })
            if (isText) report.removedChars += len
            else report.removedBlocks += len
          }
          prevInserted = { client, end: clock + it.length }
          foreignSince = false
        } else if (it.countable) {
          foreignSince = true
        }
        if (it.countable) index += it.length
      } else {
        if (ins.length) {
          // created and deleted inside the change set itself; nothing to restore,
          // but it still continues the inserted run for interleave detection.
          prevInserted = { client, end: clock + it.length }
          continue
        }
        const del = overlaps(cs.deleted, client, clock, it.length)
        if (!del.length || !it.countable) continue
        if (isText && typeof c.str === 'string') {
          for (const [off, len] of del) {
            t.ops.push({ kind: 'ins', index, len, seq: seq++, text: c.str.slice(off, off + len), attrs: { ...attrs } })
            report.restoredChars += len
          }
        } else {
          report.unsupported += 1
        }
      }
    }
    if (interleaved && block) report.interleaved.push(block)
    if (t.ops.length) targets.push(t)
  }

  // block level (inserted / deleted blocks), then every live text node
  scan(frag, null, false)
  for (const el of frag.toArray()) {
    if (!(el instanceof Y.XmlElement)) continue
    const id = blockId(el)
    for (const child of el.toArray()) {
      if (child instanceof Y.XmlText) scan(child, id, true)
    }
  }

  if (!targets.length) return report

  const prevClient = doc.clientID
  doc.clientID = opts.actorClient
  try {
    doc.transact(() => {
      for (const t of targets) {
        // descending index; at equal index delete first; equal-index inserts in reverse doc order
        t.ops.sort((a, b) => b.index - a.index || (a.kind === b.kind ? b.seq - a.seq : a.kind === 'del' ? -1 : 1))
        for (const op of t.ops) {
          if (op.kind === 'del') t.parent.delete(op.index, op.len)
          else (t.parent as Y.XmlText).insert(op.index, op.text, op.attrs as any)
        }
      }
    }, opts.origin ?? null)
  } finally {
    doc.clientID = prevClient
  }
  report.interleaved = [...new Set(report.interleaved)]
  return report
}
