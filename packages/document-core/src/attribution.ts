/**
 * Character-level attribution derived from Yjs item ids.
 *
 * Every inserted character carries (clientID, clock). The server assigns one
 * clientID per human session and per agent task, so "who wrote this" is a
 * walk over the visible items of a block. No separate trace store is needed
 * for inserts; deletions are attributed through the update log.
 */
import * as Y from 'yjs'
import { OBJECT_CHAR } from './model'

export interface Run {
  text: string
  client: number
  start: number
  end: number
}

interface ItemLike {
  id: { client: number; clock: number }
  deleted: boolean
  countable: boolean
  length: number
  right: ItemLike | null
  content: { str?: string }
}

export function firstItem(type: Y.AbstractType<any>): ItemLike | null {
  return ((type as any)._start as ItemLike | null) ?? null
}

export function textRuns(xt: Y.XmlText, base = 0): Run[] {
  const runs: Run[] = []
  let pos = base
  for (let it = firstItem(xt); it; it = it.right) {
    if (it.deleted || !it.countable) continue
    const len = it.length
    const text = typeof it.content.str === 'string' ? it.content.str : OBJECT_CHAR.repeat(len)
    const last = runs[runs.length - 1]
    if (last && last.client === it.id.client && last.end === pos) {
      last.text += text
      last.end += len
    } else {
      runs.push({ text, client: it.id.client, start: pos, end: pos + len })
    }
    pos += len
  }
  return runs
}

/** Runs for a whole block, offsets relative to the block's text. */
export function blockRuns(el: Y.XmlElement): Run[] {
  const runs: Run[] = []
  let base = 0
  for (const child of el.toArray()) {
    if (child instanceof Y.XmlText) {
      const r = textRuns(child, base)
      runs.push(...r)
      base += child.length
    } else {
      const item = (child as any)._item as ItemLike | null
      runs.push({ text: OBJECT_CHAR, client: item ? item.id.client : 0, start: base, end: base + 1 })
      base += 1
    }
  }
  return runs
}

export interface Contribution {
  client: number
  chars: number
}

/** Who wrote the visible characters in [start, end), most chars first. */
export function contributors(runs: Run[], start: number, end: number): Contribution[] {
  const by = new Map<number, number>()
  for (const r of runs) {
    const a = Math.max(start, r.start)
    const b = Math.min(end, r.end)
    if (b > a) by.set(r.client, (by.get(r.client) ?? 0) + (b - a))
  }
  return [...by.entries()].map(([client, chars]) => ({ client, chars })).sort((x, y) => y.chars - x.chars)
}

/** Every visible character id in the document's fragment, as "client:clock". */
export function visibleCharIds(doc: Y.Doc, fragmentName = 'prosemirror'): Set<string> {
  const ids = new Set<string>()
  const walk = (type: Y.AbstractType<any>) => {
    for (let it = firstItem(type); it; it = it.right) {
      if (it.deleted || !it.countable) continue
      const c: any = it.content
      if (typeof c.str === 'string') {
        for (let k = 0; k < it.length; k++) ids.add(it.id.client + ':' + (it.id.clock + k))
      } else if (c.type) {
        walk(c.type)
      }
    }
  }
  walk(doc.getXmlFragment(fragmentName))
  return ids
}
