/**
 * Light LaTeX reading for derived views (outline, paragraphs, agent context).
 * Not a TeX parser: it understands comments, braces and the common
 * structure commands, which is what navigation and agents need.
 */
import type * as Y from 'yjs'
import { entries, fileByPath, mainFile, type FileEntry } from './model'

/** Same length as `text`, with comments (unescaped % to end of line) blanked. */
export function maskComments(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '\\' && i + 1 < text.length) {
      out += c + text[i + 1]
      i += 2
      continue
    }
    if (c === '%') {
      const nl = text.indexOf('\n', i)
      const end = nl < 0 ? text.length : nl
      out += ' '.repeat(end - i)
      i = end
      continue
    }
    out += c
    i++
  }
  return out
}

/** Index just past the brace group starting at `open` (text[open] === '{'), or -1. */
export function matchBrace(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i + 1
  }
  return -1
}

/** Display text of a LaTeX snippet: drop simple markup, keep words. */
export function plainTitle(s: string): string {
  let t = s.replace(/\\(?:label|index|cite[a-zA-Z]*|ref|eqref|footnote)\*?(?:\[[^\]]*\])?\{[^{}]*\}/g, '')
  for (let k = 0; k < 4; k++) t = t.replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?\{([^{}]*)\}/g, '$1')
  return t
    .replace(/\\[a-zA-Z@]+\*?/g, '')
    .replace(/[{}]/g, '')
    .replace(/~/g, ' ')
    .replace(/\\([%&#_$])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface OutlineItem {
  fileId: string
  path: string
  offset: number
  line: number
  level: number
  title: string
}

const LEVEL: Record<string, number> = { part: -1, chapter: 0, section: 1, subsection: 2, subsubsection: 3, paragraph: 4 }
const STRUCT = /\\(part|chapter|section|subsection|subsubsection|paragraph|input|include|subfile)\*?\s*(?:\[[^\]]*\]\s*)?\{/g

export function lineOf(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

function resolveInput(doc: Y.Doc, name: string): FileEntry | null {
  const n = name.trim().replace(/^\.\//, '')
  return fileByPath(doc, n) ?? fileByPath(doc, n + '.tex')
}

/**
 * Sections in reading order: start at the main file and follow \input,
 * \include and \subfile where they appear. Files not reached are listed
 * after, so nothing disappears from navigation.
 */
export function outline(doc: Y.Doc): OutlineItem[] {
  const out: OutlineItem[] = []
  const seen = new Set<string>()
  const walk = (e: FileEntry, depth: number) => {
    if (!e.text || seen.has(e.id) || depth > 16) return
    seen.add(e.id)
    const src = e.text.toString()
    const masked = maskComments(src)
    STRUCT.lastIndex = 0
    for (let m = STRUCT.exec(masked); m; m = STRUCT.exec(masked)) {
      const open = m.index + m[0].length - 1
      const close = matchBrace(masked, open)
      if (close < 0) continue
      const arg = src.slice(open + 1, close - 1)
      const cmd = m[1]
      if (cmd in LEVEL) {
        out.push({ fileId: e.id, path: e.path, offset: m.index, line: lineOf(src, m.index), level: LEVEL[cmd], title: plainTitle(arg) || '（无标题）' })
      } else {
        const child = resolveInput(doc, arg)
        if (child) walk(child, depth + 1)
      }
      STRUCT.lastIndex = close
    }
  }
  const main = mainFile(doc)
  if (main) walk(main, 0)
  for (const e of entries(doc)) if (e.text && e.path.endsWith('.tex')) walk(e, 0)
  return out
}

/** [start, end) of the paragraph (blank-line separated) around `offset`. */
export function paragraphRange(text: string, offset: number): [number, number] {
  const blank = /\n[ \t]*\n/g
  let start = 0
  let end = text.length
  for (let m = blank.exec(text); m; m = blank.exec(text)) {
    const a = m.index
    const b = m.index + m[0].length
    if (b <= offset) start = b
    else if (a >= offset) {
      end = a
      break
    } else {
      // offset sits inside the blank run itself
      start = b
    }
  }
  return [start, Math.max(start, end)]
}

/** Characters that suggest the document should use ctex (CJK typesetting). */
export function hasCJK(text: string): boolean {
  return /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/.test(text)
}

const PROTECTED_ARG =
  /\\(?:label|ref|eqref|autoref|cref|Cref|pageref|nameref|cite[a-zA-Z]*|nocite|input|include|subfile|includegraphics|includepdf|usepackage|RequirePackage|documentclass|bibliography|bibliographystyle|addbibresource|begin|end|newcommand|renewcommand|providecommand|newenvironment|renewenvironment|DeclareMathOperator|url|href|hypersetup|setlength|usetikzlibrary|tikzset|pgfplotsset)\*?\s*(?:\[[^\]]*\]\s*)*\{/g

/**
 * true where text must not be rewritten as prose: comments, command names
 * and the arguments of reference, file, package and definition commands.
 * (\href's first argument is a URL; its second, the link text, is prose.)
 */
export function protectedMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length)
  const masked = maskComments(text)
  // comments: maskComments blanks them (same length), so any changed char is in one
  for (let i = 0; i < text.length; i++) if (masked.charCodeAt(i) !== text.charCodeAt(i)) mask[i] = 1
  // a comment's own spaces are unchanged by masking: extend each range to the line end
  for (let i = 0; i < text.length; i++) {
    if (!mask[i] || (i > 0 && mask[i - 1])) continue
    const nl = text.indexOf('\n', i)
    mask.fill(1, i, nl < 0 ? text.length : nl)
  }
  const cmd = /\\(?:[a-zA-Z@]+|.)/g
  for (let m = cmd.exec(masked); m; m = cmd.exec(masked)) mask.fill(1, m.index, m.index + m[0].length)
  PROTECTED_ARG.lastIndex = 0
  for (let m = PROTECTED_ARG.exec(masked); m; m = PROTECTED_ARG.exec(masked)) {
    const open = m.index + m[0].length - 1
    const close = matchBrace(masked, open)
    if (close < 0) continue
    mask.fill(1, m.index, close)
    PROTECTED_ARG.lastIndex = close
  }
  // math is allowed (agents may fix notation), verbatim is not
  const verb = /\\begin\{(verbatim\*?|lstlisting|minted|comment)\}[\s\S]*?\\end\{\1\}|\\verb\*?(.)[^\n]*?\2/g
  for (let m = verb.exec(masked); m; m = verb.exec(masked)) mask.fill(1, m.index, m.index + m[0].length)
  return mask
}
