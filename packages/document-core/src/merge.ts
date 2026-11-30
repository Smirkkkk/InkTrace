/**
 * Line diff (Myers) and a three-way merge, for syncing with GitHub: changes
 * made on GitHub and in InkTrace since the last sync come together; where both
 * sides changed the same lines, InkTrace's lines are kept and counted as a
 * conflict, for a person to decide.
 */

/** Base lines [aStart, aEnd) became the other side's lines [bStart, bEnd). */
export interface Region {
  aStart: number
  aEnd: number
  bStart: number
  bEnd: number
}

/** Lines, each keeping its line break. */
export const splitLines = (s: string) => (s ? s.split(/(?<=\n)/) : [])

/** Matching line pairs (Myers, O((N+M)D)); null when the difference is too large to trace. */
function matches(a: string[], b: string[], maxD = 3000): Array<[number, number]> | null {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, maxD)
  const off = n + m + 1
  const v = new Int32Array(2 * (n + m) + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) {
        // walk back through the trace, collecting the diagonals
        const out: Array<[number, number]> = []
        let cx = n
        let cy = m
        for (let dd = d; dd >= 0; dd--) {
          const t = trace[dd]
          const at = (kk: number) => t[kk + dd + 1]
          const kk = cx - cy
          const prevK = kk === -dd || (kk !== dd && at(kk - 1) < at(kk + 1)) ? kk + 1 : kk - 1
          const prevX = dd === 0 ? 0 : at(prevK)
          const prevY = prevX - prevK
          while (cx > prevX && cy > prevY) {
            cx--
            cy--
            out.push([cx, cy])
          }
          cx = prevX
          cy = prevY
        }
        return out.reverse()
      }
    }
  }
  return null
}

/** The regions where `b` differs from `a`, in order. */
export function diffLines(a: string[], b: string[]): Region[] {
  // common ends first
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let q = 0
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++
  const A = a.slice(p, a.length - q)
  const B = b.slice(p, b.length - q)
  if (!A.length && !B.length) return []
  const ms = matches(A, B) ?? []
  const out: Region[] = []
  let ai = 0
  let bi = 0
  for (const [x, y] of [...ms, [A.length, B.length] as [number, number]]) {
    if (x > ai || y > bi) out.push({ aStart: p + ai, aEnd: p + x, bStart: p + bi, bEnd: p + y })
    ai = x + 1
    bi = y + 1
  }
  return out
}

export interface MergeResult {
  text: string
  /** places where both sides changed the same lines; InkTrace's lines were kept */
  conflicts: number
  /** the base lines of each conflict, 1-based, for showing where */
  at: Array<{ line: number }>
}

/** Three-way merge of `ours` (InkTrace) and `theirs` (GitHub) from their common `base`. */
export function merge3(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs) return { text: ours, conflicts: 0, at: [] }
  if (base === ours) return { text: theirs, conflicts: 0, at: [] }
  if (base === theirs) return { text: ours, conflicts: 0, at: [] }
  const B = splitLines(base)
  const O = splitLines(ours)
  const T = splitLines(theirs)
  const ro = diffLines(B, O).map((r) => ({ ...r, side: 'o' as const }))
  const rt = diffLines(B, T).map((r) => ({ ...r, side: 't' as const }))
  const all = [...ro, ...rt].sort((x, y) => x.aStart - y.aStart || x.aEnd - y.aEnd)
  const out: string[] = []
  const at: Array<{ line: number }> = []
  let pos = 0
  // how far each side's line numbers have drifted from the base's, before the current cluster
  let dO = 0
  let dT = 0
  let i = 0
  while (i < all.length) {
    // a cluster: regions that touch or overlap
    const start = all[i].aStart
    let end = all[i].aEnd
    const cluster = [all[i]]
    i++
    while (i < all.length && all[i].aStart <= end) {
      end = Math.max(end, all[i].aEnd)
      cluster.push(all[i])
      i++
    }
    out.push(...B.slice(pos, start))
    const grow = (side: 'o' | 't') => cluster.filter((r) => r.side === side).reduce((n, r) => n + (r.bEnd - r.bStart) - (r.aEnd - r.aStart), 0)
    const gO = grow('o')
    const gT = grow('t')
    const oLines = O.slice(start + dO, end + dO + gO)
    const tLines = T.slice(start + dT, end + dT + gT)
    const hasO = cluster.some((r) => r.side === 'o')
    const hasT = cluster.some((r) => r.side === 't')
    if (!hasT) out.push(...oLines)
    else if (!hasO) out.push(...tLines)
    else if (oLines.join('') === tLines.join('')) out.push(...oLines)
    else {
      out.push(...oLines)
      at.push({ line: start + 1 })
    }
    dO += gO
    dT += gT
    pos = end
  }
  out.push(...B.slice(pos))
  return { text: out.join(''), conflicts: at.length, at }
}

/**
 * Edits that turn `from` into `to`, one per changed run of lines, last first
 * (ready for applyEditsToYText): lines that did not change keep their authors.
 */
export function lineEdits(from: string, to: string): Array<{ start: number; end: number; text: string }> {
  if (from === to) return []
  const A = splitLines(from)
  const B = splitLines(to)
  const offs = [0]
  for (const l of A) offs.push(offs[offs.length - 1] + l.length)
  return diffLines(A, B)
    .map((r) => ({ start: offs[r.aStart], end: offs[r.aEnd], text: B.slice(r.bStart, r.bEnd).join('') }))
    .reverse()
}
