/**
 * The LaTeX workspace room (spec v0.5): the only editable source of a project.
 *
 *   files: Y.Map<fileId, Y.Map>
 *     path: string                       "main.tex", "sections/intro.tex", "figures/a.png"
 *     text: Y.Text                       text files (.tex .bib .sty .cls ...)
 *     blob: { sha256, bytes, mime }      binary files; the bytes live in the blob store
 *   meta: Y.Map
 *     main: fileId                       root file for compile and export
 *     compiler: 'xelatex' | 'pdflatex' | 'lualatex'
 *
 * File ids are stable, so renaming a file keeps its history and attribution.
 * PDF, DOCX, the outline and search are derived from this and never written back.
 */
import * as Y from 'yjs'

export type Compiler = 'xelatex' | 'pdflatex' | 'lualatex'
export const COMPILERS: Compiler[] = ['xelatex', 'pdflatex', 'lualatex']

export interface BlobRef {
  sha256: string
  bytes: number
  mime: string
}

export interface FileEntry {
  id: string
  path: string
  map: Y.Map<any>
  text: Y.Text | null
  blob: BlobRef | null
}

export interface FileInfo {
  id: string
  path: string
  kind: 'text' | 'blob'
  bytes: number
  /** text files: content hash; blobs: sha256 */
  hash: string
  mime?: string
}

const TEXT_EXT = new Set([
  'tex', 'ltx', 'latex', 'bib', 'bbx', 'cbx', 'sty', 'cls', 'bst', 'clo', 'cfg', 'def', 'dtx', 'ins',
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'yaml', 'yml', 'xml', 'svg', 'tikz', 'pgf', 'lua', 'py',
  'r', 'm', 'gp', 'dat', 'latexmkrc', 'gitignore', 'bibtex', 'ist', 'gls', 'nlo',
])

export function extOf(path: string): string {
  const base = path.split('/').pop() ?? ''
  if (base === 'latexmkrc' || base === '.latexmkrc') return 'latexmkrc'
  const i = base.lastIndexOf('.')
  return i <= 0 ? '' : base.slice(i + 1).toLowerCase()
}

export function isTextPath(path: string): boolean {
  const ext = extOf(path)
  return ext === '' || TEXT_EXT.has(ext)
}

/**
 * A safe project-relative path, or null. No absolute paths, no "..", no
 * backslashes or control characters; NFC; at most 12 segments and 240 chars.
 */
export function normalizePath(input: string): string | null {
  if (typeof input !== 'string') return null
  let p = input.normalize('NFC').trim().replace(/^\.\/+/, '')
  if (!p || p.length > 240 || p.includes('\\') || p.startsWith('/') || /[\u0000-\u001f\u007f]/.test(p)) return null
  p = p.replace(/\/+/g, '/').replace(/\/$/, '')
  const segs = p.split('/')
  if (segs.length > 12) return null
  for (const s of segs) if (!s || s === '.' || s === '..' || s.length > 120 || /^\s|\s$/.test(s)) return null
  return p
}

export function filesMap(doc: Y.Doc): Y.Map<Y.Map<any>> {
  return doc.getMap('files')
}

export function metaMap(doc: Y.Doc): Y.Map<any> {
  return doc.getMap('meta')
}

function toEntry(id: string, m: unknown): FileEntry | null {
  if (!(m instanceof Y.Map)) return null
  const path = m.get('path')
  if (typeof path !== 'string') return null
  const text = m.get('text')
  const blob = m.get('blob')
  return {
    id,
    path,
    map: m,
    text: text instanceof Y.Text ? text : null,
    blob: blob && typeof blob === 'object' && typeof blob.sha256 === 'string' ? (blob as BlobRef) : null,
  }
}

/**
 * All files sorted by path. If two entries claim the same path (concurrent
 * creates), the one with the smaller id wins and the other is hidden.
 */
export function entries(doc: Y.Doc): FileEntry[] {
  const byPath = new Map<string, FileEntry>()
  for (const [id, m] of filesMap(doc)) {
    const e = toEntry(id, m)
    if (!e) continue
    const prev = byPath.get(e.path)
    if (!prev || e.id < prev.id) byPath.set(e.path, e)
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function fileById(doc: Y.Doc, id: string): FileEntry | null {
  return toEntry(id, filesMap(doc).get(id))
}

export function fileByPath(doc: Y.Doc, path: string): FileEntry | null {
  return entries(doc).find((e) => e.path === path) ?? null
}

export function textOf(t: Y.Text | null): string {
  return t ? t.toString() : ''
}

/** 53-bit string hash (cyrb53) plus length; a content precondition and change detector. */
export function textHash(str: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507)
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507)
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0)
  return n.toString(16).padStart(14, '0') + ':' + str.length
}

export function utf8Bytes(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

export function listFiles(doc: Y.Doc): FileInfo[] {
  return entries(doc).map((e) => {
    if (e.text) {
      const s = e.text.toString()
      return { id: e.id, path: e.path, kind: 'text' as const, bytes: utf8Bytes(s), hash: textHash(s) }
    }
    return { id: e.id, path: e.path, kind: 'blob' as const, bytes: e.blob?.bytes ?? 0, hash: e.blob?.sha256 ?? '', mime: e.blob?.mime }
  })
}

export function mainFile(doc: Y.Doc): FileEntry | null {
  const id = metaMap(doc).get('main')
  if (typeof id === 'string') {
    const e = fileById(doc, id)
    if (e?.text) return e
  }
  const all = entries(doc).filter((e) => e.text && extOf(e.path) === 'tex')
  return (
    all.find((e) => e.path === 'main.tex') ??
    all.find((e) => /\\documentclass\b/.test(e.text!.toString())) ??
    all[0] ??
    null
  )
}

export function compilerOf(doc: Y.Doc): Compiler {
  const c = metaMap(doc).get('compiler')
  return COMPILERS.includes(c) ? c : 'xelatex'
}

export interface Snapshot {
  main: string | null
  compiler: Compiler
  texts: Array<{ path: string; text: string }>
  blobs: Array<{ path: string; sha256: string }>
}

/** Everything a compile or export needs, read in one go. */
export function snapshot(doc: Y.Doc): Snapshot {
  const out: Snapshot = { main: mainFile(doc)?.path ?? null, compiler: compilerOf(doc), texts: [], blobs: [] }
  for (const e of entries(doc)) {
    if (e.text) out.texts.push({ path: e.path, text: e.text.toString() })
    else if (e.blob) out.blobs.push({ path: e.path, sha256: e.blob.sha256 })
  }
  return out
}

/** Hash over the whole snapshot: same hash, same compile output. */
export function snapshotHash(s: Snapshot): string {
  const parts = [s.main ?? '', s.compiler]
  for (const t of s.texts) parts.push('T' + t.path, textHash(t.text))
  for (const b of s.blobs) parts.push('B' + b.path, b.sha256)
  return textHash(parts.join('\u0000'))
}

// ---------------------------------------------------------------- writers
// Callers run these inside a transaction under the writing session's client id.

export function newFileId(): string {
  const r = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
  return 'f' + r
}

export function createTextFile(doc: Y.Doc, path: string, content = '', id = newFileId()): string {
  const m = new Y.Map<any>()
  const t = new Y.Text()
  if (content) t.insert(0, content)
  m.set('path', path)
  m.set('text', t)
  filesMap(doc).set(id, m)
  return id
}

export function createBlobFile(doc: Y.Doc, path: string, blob: BlobRef, id = newFileId()): string {
  const m = new Y.Map<any>()
  m.set('path', path)
  m.set('blob', { sha256: blob.sha256, bytes: blob.bytes, mime: blob.mime })
  filesMap(doc).set(id, m)
  return id
}

export function renameFile(doc: Y.Doc, id: string, path: string): void {
  fileById(doc, id)?.map.set('path', path)
}

export function deleteFile(doc: Y.Doc, id: string): void {
  filesMap(doc).delete(id)
}

export function setMain(doc: Y.Doc, id: string): void {
  metaMap(doc).set('main', id)
}

export function setCompiler(doc: Y.Doc, c: Compiler): void {
  metaMap(doc).set('compiler', c)
}

/** The file entry (id) that owns a Y.Text, if it is a workspace file. */
export function fileIdOfText(t: unknown): string | null {
  const item = (t as any)?._item
  const entry = item?.parent
  const entryItem = entry?._item
  if (!(entry instanceof Y.Map) || !entryItem || typeof entryItem.parentSub !== 'string') return null
  return entryItem.parentSub
}
