/** Sentence ranges for the reading/review unit. Rebuildable, derived data. */

export interface Sentence {
  start: number
  end: number
  text: string
}

type SegmenterLike = { segment(s: string): Iterable<{ segment: string; index: number }> }

let segmenter: SegmenterLike | null | undefined

function getSegmenter(): SegmenterLike | null {
  if (segmenter === undefined) {
    const S = (Intl as any).Segmenter
    segmenter = S ? (new S('zh', { granularity: 'sentence' }) as SegmenterLike) : null
  }
  return segmenter
}

const FALLBACK = /[^。！？!?.;；]+[。！？!?.;；]*\s*/g

export function sentences(text: string): Sentence[] {
  const out: Sentence[] = []
  const seg = getSegmenter()
  if (seg) {
    for (const s of seg.segment(text)) out.push({ start: s.index, end: s.index + s.segment.length, text: s.segment })
  } else {
    for (const m of text.matchAll(FALLBACK)) out.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, text: m[0] })
  }
  return out
}

export function sentenceAt(text: string, offset: number): Sentence | null {
  const all = sentences(text)
  if (!all.length) return null
  for (const s of all) if (offset >= s.start && offset < s.end) return s
  return all[all.length - 1]
}
