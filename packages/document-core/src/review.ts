/**
 * Review: an agent's edit, split into the smallest pieces a person can accept
 * or reject one by one. Words are found with Intl.Segmenter, so Chinese and
 * Japanese split into words too; neighbouring changes separated only by
 * spaces become one piece.
 */

export interface Hunk {
  /** offsets in the original text */
  start: number
  end: number
  before: string
  after: string
}

interface Tok {
  s: string
  at: number
}

const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter('und', { granularity: 'word' }) : null

export function wordTokens(text: string): Tok[] {
  if (segmenter) return [...segmenter.segment(text)].map((x) => ({ s: x.segment, at: x.index }))
  const out: Tok[] = []
  const re = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu
  for (let m; (m = re.exec(text)); ) out.push({ s: m[0], at: m.index })
  return out
}

const blank = (s: string) => /^\s+$/.test(s)

/**
 * The pieces that turn `before` into `after`. Offsets are into `before`; a
 * pure insertion has start === end. Applying every piece gives `after`.
 */
export function wordHunks(before: string, after: string, maxCells = 4_000_000): Hunk[] {
  if (before === after) return []
  const a = wordTokens(before)
  const b = wordTokens(after)
  // common ends first: most edits touch a few words in a long sentence
  let p = 0
  while (p < a.length && p < b.length && a[p].s === b[p].s) p++
  let q = 0
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q].s === b[b.length - 1 - q].s) q++
  const A = a.slice(p, a.length - q)
  const B = b.slice(p, b.length - q)
  const startOf = (toks: Tok[], i: number, text: string) => (i < toks.length ? toks[i].at : text.length)

  // ops over the middle: 0 equal, 1 delete A[i], 2 insert B[j]
  const ops: Array<[0 | 1 | 2, number, number]> = []
  if (A.length * B.length > maxCells) {
    for (let i = 0; i < A.length; i++) ops.push([1, i, -1])
    for (let j = 0; j < B.length; j++) ops.push([2, -1, j])
  } else {
    const n = A.length
    const m = B.length
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i].s === B[j].s ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && A[i].s === B[j].s) ops.push([0, i++, j++])
      else if (j < m && (i === n || L[i][j + 1] >= L[i + 1][j])) ops.push([2, i, j++])
      else ops.push([1, i++, j])
    }
  }

  // runs of changes, as offsets into before/after
  const aStart = (i: number) => startOf(a, p + i, before)
  const bStart = (j: number) => startOf(b, p + j, after)
  type Run = { a0: number; a1: number; b0: number; b1: number }
  const runs: Run[] = []
  let cur: Run | null = null
  let ai = 0
  let bj = 0
  for (const [k] of ops) {
    if (k === 0) {
      if (cur) runs.push(cur), (cur = null)
      ai++
      bj++
      continue
    }
    if (!cur) cur = { a0: ai, a1: ai, b0: bj, b1: bj }
    if (k === 1) cur.a1 = ++ai
    else cur.b1 = ++bj
  }
  if (cur) runs.push(cur)

  // join runs separated only by spaces: "new and novel" → "novel" is one piece
  const merged: Run[] = []
  for (const r of runs) {
    const last = merged[merged.length - 1]
    if (last && r.a0 - last.a1 === r.b0 - last.b1 && A.slice(last.a1, r.a0).every((t) => blank(t.s))) {
      last.a1 = r.a1
      last.b1 = r.b1
    } else merged.push({ ...r })
  }
  return merged.map((r) => {
    const start = aStart(r.a0)
    const end = aStart(r.a1)
    const after_ = after.slice(bStart(r.b0), bStart(r.b1))
    return { start, end, before: before.slice(start, end), after: after_ }
  })
}

/** Apply hunks (offsets into `text`) — for tests and previews. */
export function applyHunks(text: string, hunks: Hunk[]): string {
  let out = text
  for (const h of [...hunks].sort((x, y) => y.start - x.start)) out = out.slice(0, h.start) + h.after + out.slice(h.end)
  return out
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Where an edit's `find` text is: an exact match, else one where any run of
 * spaces and line breaks may stand for any other (models often re-wrap).
 * Several matches need `near` to choose; otherwise the edit is ambiguous.
 */
export function locateText(text: string, find: string, near: number | null = null): { at: number; match: string } | { error: 'not_found' | 'ambiguous' } {
  const hits: Array<[number, string]> = []
  if (find) for (let i = text.indexOf(find); i >= 0 && hits.length < 200; i = text.indexOf(find, i + 1)) hits.push([i, find])
  if (!hits.length && find.trim()) {
    const re = new RegExp(find.trim().split(/\s+/).map(escapeRe).join('\\s+'), 'g')
    for (let m; (m = re.exec(text)) && hits.length < 200; ) hits.push([m.index, m[0]])
  }
  if (!hits.length) return { error: 'not_found' }
  if (hits.length > 1 && near === null) return { error: 'ambiguous' }
  const [at, match] = near === null ? hits[0] : hits.reduce((b, h) => (Math.abs(h[0] - near) < Math.abs(b[0] - near) ? h : b))
  return { at, match }
}
