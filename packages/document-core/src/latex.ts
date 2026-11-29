/**
 * Light LaTeX reading for derived views (outline, paragraphs, agent context).
 * Not a TeX parser: it understands comments, braces and the common
 * structure commands, which is what navigation and agents need.
 */
import type * as Y from 'yjs'
import { entries, fileByPath, mainFile, type Compiler, type FileEntry } from './model'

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

// ------------------------------------------------------------------ engine

export interface Engine {
  compiler: Compiler
  /** the LaTeX pre-release format (`lualatex-dev`, `pdflatex-dev`, …) */
  dev: boolean
  /** why: the file's `% !TeX program` line, a package that needs this engine, or the project setting */
  source: 'magic' | 'required' | 'setting'
}

const MAGIC_PROGRAM = /^[ \t]*%[ \t]*!\s*TEX\s+(?:TS-)?program\s*=\s*([A-Za-z-]+)/im
const PROGRAMS: Record<string, Compiler> = { lualatex: 'lualatex', luatex: 'lualatex', xelatex: 'xelatex', xetex: 'xelatex', pdflatex: 'pdflatex', pdftex: 'pdflatex', latex: 'pdflatex' }
const LUA_ONLY = new Set(['luatexja', 'luatexja-preset', 'luatexja-fontspec', 'luacode', 'lua-ul', 'luamml', 'luatexko', 'luaotfload', 'lua-visual-debug', 'selnolig', 'luacolor', 'lualatex-math', 'ltjsarticle', 'ltjarticle', 'ltjsbook', 'ltjsreport'])
const XE_ONLY = new Set(['xecjk', 'xetexko', 'xeCJK', 'xunicode', 'xltxtra', 'bidi'])
const NOT_PDFTEX = new Set(['fontspec', 'unicode-math', 'ctex', 'ctexart', 'ctexrep', 'ctexbook', 'ctexbeamer', 'polyglossia', 'babel-fontspec'])

/** Packages and classes a preamble loads. */
function loaded(preamble: string): Set<string> {
  const out = new Set<string>()
  for (const m of preamble.matchAll(/\\(?:usepackage|RequirePackage|documentclass|LoadClass)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g))
    for (const p of m[1].split(',')) if (p.trim()) out.add(p.trim())
  return out
}

/**
 * Which engine compiles this main file. An explicit `% !TeX program = …` line wins
 * (it is what the author tested with); otherwise a package that only works on one
 * engine decides; otherwise the project setting.
 */
export function engineFor(main: string, setting: Compiler): Engine {
  const end = main.search(/\\begin\s*\{document\}/)
  const head = end >= 0 ? main.slice(0, end) : main.slice(0, 20000)
  const magic = MAGIC_PROGRAM.exec(head)
  if (magic) {
    const p = magic[1].toLowerCase()
    const base = p.replace(/-dev$/, '')
    if (PROGRAMS[base]) return { compiler: PROGRAMS[base], dev: p !== base, source: 'magic' }
  }
  const pre = maskComments(head)
  const pkgs = loaded(pre)
  const any = (set: Set<string>) => [...pkgs].some((p) => set.has(p))
  if (/\\RequireLuaTeX\b|\\directlua\b/.test(pre) || any(LUA_ONLY)) return { compiler: 'lualatex', dev: false, source: setting === 'lualatex' ? 'setting' : 'required' }
  if (/\\RequireXeTeX\b/.test(pre) || any(XE_ONLY)) return { compiler: 'xelatex', dev: false, source: setting === 'xelatex' ? 'setting' : 'required' }
  if (setting === 'pdflatex' && any(NOT_PDFTEX)) return { compiler: 'xelatex', dev: false, source: 'required' }
  return { compiler: setting, dev: false, source: 'setting' }
}

/** Pick the root file of an uploaded project: main.tex-like names first, samples and templates last. */
export function pickMain<T extends { path: string; text: string }>(files: T[]): T | null {
  const roots = files.filter((t) => /\.tex$/i.test(t.path) && /\\documentclass\b/.test(maskComments(t.text)))
  const rank = (t: T) => {
    const name = t.path.split('/').pop()!.toLowerCase()
    const depth = t.path.split('/').length
    const named = name === 'main.tex' ? 0 : /^(paper|thesis|manuscript|ms|article|report|root|document)\.tex$/.test(name) ? 1 : /^(sample|example|template|demo|test|acmguide|guide)/.test(name) ? 4 : 2
    return named * 1000 + (/\\begin\s*\{document\}/.test(t.text) ? 0 : 500) + depth * 10
  }
  return roots.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path))[0] ?? null
}

/**
 * The folder to compile in, relative to the project root: '' (the root) or the main file's folder.
 * Overleaf-style projects write paths from the root (\input{src/intro}, a Makefile running
 * `latexmk src/main.tex`); others write them from the main file's folder. Count which one the
 * main file's references actually resolve against.
 */
export function compileDir(main: string, mainText: string, paths: Iterable<string>): string {
  const dir = main.includes('/') ? main.slice(0, main.lastIndexOf('/')) : ''
  if (!dir) return ''
  const have = new Set(paths)
  const refs: Array<[string, string[]]> = []
  const text = maskComments(mainText)
  for (const m of text.matchAll(/\\(input|include|subfile|includegraphics|bibliography|addbibresource|documentclass|usepackage|bibliographystyle)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
    const ext = { input: ['', '.tex'], include: ['.tex'], subfile: ['', '.tex'], includegraphics: ['', '.pdf', '.png', '.jpg', '.jpeg', '.eps'], bibliography: ['.bib'], addbibresource: [''], documentclass: ['.cls'], usepackage: ['.sty'], bibliographystyle: ['.bst'] }[m[1]]!
    for (const name of m[2].split(',')) if (name.trim()) refs.push([name.trim().replace(/^\.\//, ''), ext])
  }
  let fromRoot = 0
  let fromDir = 0
  for (const [name, ext] of refs) {
    if (ext.some((e) => have.has(name + e))) fromRoot++
    if (ext.some((e) => have.has(dir + '/' + name + e))) fromDir++
  }
  return fromRoot > fromDir ? '' : dir
}
