/**
 * Where source text shows up in the compiled PDF.
 *
 * The source is projected to the text a reader sees: files are followed
 * through \input/\include in reading order; comments, commands, protected
 * arguments, math, preamble and drawing code are dropped; whitespace is
 * ignored on both sides. A source range is then found in the PDF's text
 * (pdf.js text items) by searching for it with as much surrounding context
 * as still matches, nearest to where it should be. This is approximate by
 * design: it marks what it can find and skips what it cannot.
 */
import type * as Y from 'yjs'
import { fileByPath, mainFile, type FileEntry } from './model'
import { maskComments, matchBrace, protectedMask } from './latex'

export interface Projection {
  /** visible characters, whitespace removed */
  text: string
  /** fileId -> projection index for every source offset (-1 if not visible) */
  index: Map<string, Int32Array>
}

const INPUT = /\\(?:input|include|subfile)\s*\{/g
const HIDDEN_ENVS =
  /\\begin\{(equation\*?|align\*?|alignat\*?|gather\*?|multline\*?|eqnarray\*?|displaymath|math|tikzpicture|verbatim\*?|lstlisting|minted|comment|thebibliography)\}[\s\S]*?\\end\{\1\}/g
const INLINE_MATH = /\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\\])*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g
const OPT_ARG = /\\[a-zA-Z@]+\*?\s*(\[[^\]\n]*\])/g
const TABLE_SPEC = /\\begin\{(?:tabular\*?|tabularx|longtable|array)\}(?:\s*\{(?:[^{}]|\{[^{}]*\})*\})+/g
const SKIP_CHARS = /[\s{}~&$^_#]/

function visibleMask(src: string, isMain: boolean): Uint8Array {
  const hide = protectedMask(src)
  const masked = maskComments(src)
  const fill = (a: number, b: number) => hide.fill(1, a, b)
  for (const re of [HIDDEN_ENVS, INLINE_MATH, TABLE_SPEC]) {
    re.lastIndex = 0
    for (let m = re.exec(masked); m; m = re.exec(masked)) fill(m.index, m.index + m[0].length)
  }
  OPT_ARG.lastIndex = 0
  for (let m = OPT_ARG.exec(masked); m; m = OPT_ARG.exec(masked)) {
    const at = m.index + m[0].length - m[1].length
    fill(at, at + m[1].length)
  }
  if (isMain) {
    // the preamble prints nothing, except what \maketitle shows
    const begin = masked.indexOf('\\begin{document}')
    if (begin > 0) {
      const keep: Array<[number, number]> = []
      const meta = /\\(?:title|author|date)\s*\{/g
      for (let m = meta.exec(masked); m && m.index < begin; m = meta.exec(masked)) {
        const open = m.index + m[0].length - 1
        const close = matchBrace(masked, open)
        if (close > 0) keep.push([open + 1, close - 1])
      }
      const saved = keep.map(([a, b]) => hide.slice(a, b))
      fill(0, begin)
      keep.forEach(([a], i) => hide.set(saved[i], a))
    }
  }
  return hide
}

export function projectDocument(doc: Y.Doc): Projection {
  const out: string[] = []
  const index = new Map<string, Int32Array>()
  const seen = new Set<string>()
  const main = mainFile(doc)
  const walk = (e: FileEntry, depth: number) => {
    if (!e.text || seen.has(e.id) || depth > 16) return
    seen.add(e.id)
    const src = e.text.toString()
    const idx = new Int32Array(src.length).fill(-1)
    index.set(e.id, idx)
    const hide = visibleMask(src, e.id === main?.id)
    const masked = maskComments(src)
    const inputs: Array<[number, number, FileEntry | null]> = []
    INPUT.lastIndex = 0
    for (let m = INPUT.exec(masked); m; m = INPUT.exec(masked)) {
      const open = m.index + m[0].length - 1
      const close = matchBrace(masked, open)
      if (close < 0) continue
      const name = src.slice(open + 1, close - 1).trim().replace(/^\.\//, '')
      inputs.push([m.index, close, fileByPath(doc, name) ?? fileByPath(doc, name + '.tex')])
    }
    let k = 0
    for (let i = 0; i < src.length; i++) {
      if (k < inputs.length && i === inputs[k][0]) {
        const [, end, child] = inputs[k++]
        if (child) walk(child, depth + 1)
        i = end - 1
        continue
      }
      if (hide[i] || SKIP_CHARS.test(src[i])) continue
      idx[i] = out.length
      out.push(src[i])
    }
  }
  if (main) walk(main, 0)
  return { text: out.join(''), index }
}

/** Projection range [start, end) covering the visible characters of a source range, or null. */
export function projectRange(p: Projection, fileId: string, start: number, end: number): [number, number] | null {
  const idx = p.index.get(fileId)
  if (!idx) return null
  let a = -1
  let b = -1
  for (let i = Math.max(0, start); i < Math.min(end, idx.length); i++) {
    if (idx[i] < 0) continue
    if (a < 0) a = idx[i]
    b = idx[i]
  }
  return a < 0 ? null : [a, b + 1]
}

export interface PdfText {
  /** text of all pages, whitespace removed */
  text: string
  /** per character: page (0-based), item index within the page, offset within the item */
  page: Int32Array
  item: Int32Array
  offset: Int32Array
}

/** Join pdf.js text items (only items that carry text, in order) of every page. */
export function pdfText(pages: string[][]): PdfText {
  const chars: string[] = []
  const page: number[] = []
  const item: number[] = []
  const offset: number[] = []
  pages.forEach((items, p) =>
    items.forEach((s, i) => {
      for (let o = 0; o < s.length; o++) {
        if (/\s/.test(s[o])) continue
        chars.push(s[o])
        page.push(p)
        item.push(i)
        offset.push(o)
      }
    }),
  )
  return { text: chars.join(''), page: Int32Array.from(page), item: Int32Array.from(item), offset: Int32Array.from(offset) }
}

/**
 * Find projection range [a, b) in the PDF text. Tries long context first,
 * then shorter; among several hits takes the one nearest to where the
 * range should be proportionally. Returns a PDF text range or null.
 */
export function locate(proj: string, pdf: string, a: number, b: number): [number, number] | null {
  const frag = proj.slice(a, b)
  if (!frag || !pdf) return null
  const expected = (a / Math.max(1, proj.length)) * pdf.length
  for (const ctx of [24, 12, 6, 3, 0]) {
    const before = proj.slice(Math.max(0, a - ctx), a)
    const after = proj.slice(b, b + ctx)
    if (ctx > 0 && !before && !after) continue
    // context on both sides, then after only, then before only (layout can break either side)
    const variants: Array<[string, string]> = ctx > 0 ? [[before, after], ['', after], [before, '']] : [['', '']]
    for (const [pre, post] of variants) {
      if (ctx > 0 && !pre && !post) continue
      const pattern = pre + frag + post
      let best = -1
      let bestDist = Infinity
      let hits = 0
      for (let i = pdf.indexOf(pattern); i >= 0 && hits < 200; i = pdf.indexOf(pattern, i + 1), hits++) {
        const d = Math.abs(i + pre.length - expected)
        if (d < bestDist) {
          best = i
          bestDist = d
        }
      }
      if (best < 0) continue
      // without context a short fragment could be anywhere: only accept it close by
      if (ctx === 0 && (frag.length < 2 || bestDist > pdf.length * 0.15)) return null
      return [best + pre.length, best + pre.length + frag.length]
    }
  }
  return null
}

export interface PdfSegment {
  page: number
  item: number
  from: number
  to: number
}

/** Split a PDF text range into per-item character ranges. */
export function segments(t: PdfText, start: number, end: number): PdfSegment[] {
  const out: PdfSegment[] = []
  for (let i = start; i < end; i++) {
    const last = out[out.length - 1]
    if (last && last.page === t.page[i] && last.item === t.item[i] && last.to === t.offset[i]) last.to++
    else if (last && last.page === t.page[i] && last.item === t.item[i] && t.offset[i] > last.to) last.to = t.offset[i] + 1
    else out.push({ page: t.page[i], item: t.item[i], from: t.offset[i], to: t.offset[i] + 1 })
  }
  return out
}
