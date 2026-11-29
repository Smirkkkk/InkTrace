/**
 * Character-level attribution derived from Yjs item ids.
 *
 * Every inserted character carries (clientID, clock). The room binds each
 * clientID to the authenticated session that first wrote with it, so "who
 * wrote this" is a walk over the visible items of a block's Y.Text.
 */
import * as Y from 'yjs'
import { OBJECT_CHAR, blockIdOf, blockTextType, storyBlocks } from './model'

export interface Run {
  text: string
  client: number
  start: number
  end: number
}

export interface ItemLike {
  id: { client: number; clock: number }
  deleted: boolean
  countable: boolean
  length: number
  right: ItemLike | null
  content: any
}

export function firstItem(type: Y.AbstractType<any>): ItemLike | null {
  return ((type as any)._start as ItemLike | null) ?? null
}

export function textRuns(t: Y.Text | null, base = 0): Run[] {
  const runs: Run[] = []
  if (!t) return runs
  let pos = base
  for (let it = firstItem(t); it; it = it.right) {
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

export function blockRuns(block: Y.Map<any>): Run[] {
  return textRuns(blockTextType(block))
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

/** Every visible character id in the main story, as "client:clock". */
export function visibleCharIds(doc: Y.Doc): Set<string> {
  const ids = new Set<string>()
  for (const b of storyBlocks(doc)) {
    for (let it = firstItem(blockTextType(b) as any); it; it = it.right) {
      if (it.deleted || !it.countable || typeof it.content.str !== 'string') continue
      for (let k = 0; k < it.length; k++) ids.add(it.id.client + ':' + (it.id.clock + k))
    }
  }
  return ids
}

/** Visible characters per client across the main story. */
export function charsByClient(doc: Y.Doc): Map<number, number> {
  const out = new Map<number, number>()
  for (const b of storyBlocks(doc)) for (const r of blockRuns(b)) out.set(r.client, (out.get(r.client) ?? 0) + (r.end - r.start))
  return out
}

export interface BlockAttribution {
  id: string
  runs: Run[]
}

export function attributeBlocks(doc: Y.Doc): BlockAttribution[] {
  return storyBlocks(doc).map((b) => ({ id: blockIdOf(b), runs: blockRuns(b) }))
}
