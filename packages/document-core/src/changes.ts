/**
 * Change sets: which item ids a set of updates inserted and which it deleted.
 * Derived from the raw Yjs updates kept in the update log, so they survive
 * restarts and can be computed per operation or per task.
 */
import * as Y from 'yjs'

/** client -> list of [clock, len] */
export type Ranges = Map<number, Array<[number, number]>>

export interface ChangeSet {
  inserted: Ranges
  deleted: Ranges
}

function push(r: Ranges, client: number, clock: number, len: number) {
  if (len <= 0) return
  let list = r.get(client)
  if (!list) r.set(client, (list = []))
  list.push([clock, len])
}

export function emptyChangeSet(): ChangeSet {
  return { inserted: new Map(), deleted: new Map() }
}

export function changeSetFromUpdates(updates: Uint8Array[]): ChangeSet {
  const cs = emptyChangeSet()
  for (const u of updates) {
    const { structs, ds } = Y.decodeUpdate(u)
    for (const s of structs) {
      if (s instanceof Y.Item) push(cs.inserted, s.id.client, s.id.clock, s.length)
    }
    ;(ds as any).clients.forEach((items: Array<{ clock: number; len: number }>, client: number) => {
      for (const d of items) push(cs.deleted, client, d.clock, d.len)
    })
  }
  return cs
}

/** Parts of [clock, clock+len) covered by the ranges, as [offset, length] pairs. */
export function overlaps(r: Ranges, client: number, clock: number, len: number): Array<[number, number]> {
  const list = r.get(client)
  if (!list) return []
  const out: Array<[number, number]> = []
  const end = clock + len
  for (const [c, l] of list) {
    const a = Math.max(c, clock)
    const b = Math.min(c + l, end)
    if (b > a) out.push([a - clock, b - a])
  }
  out.sort((x, y) => x[0] - y[0])
  // merge touching pieces
  const merged: Array<[number, number]> = []
  for (const p of out) {
    const last = merged[merged.length - 1]
    if (last && p[0] <= last[0] + last[1]) last[1] = Math.max(last[1], p[0] + p[1] - last[0])
    else merged.push([p[0], p[1]])
  }
  return merged
}

/** Item ids each update created, as [client, clock, len] triples (for receipts). */
export function insertedRanges(update: Uint8Array): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = []
  for (const s of Y.decodeUpdate(update).structs) {
    if (s instanceof Y.Item) out.push([s.id.client, s.id.clock, s.length])
  }
  return out
}
