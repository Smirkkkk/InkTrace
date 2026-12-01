/**
 * Fast preview: a change to a LuaTeX document typeset from page snapshots must give exactly the
 * pages a whole compile gives. The real-TeX part needs INKTRACE_TEXLIVE_BIN, Linux and bwrap.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Snapshot } from '@inktrace/document-core'
import { BlobStore } from '../src/blobs'
import { TexToolchain, changedRange, parseMeta, pickSnapshot } from '../src/tex'

const ASSETS = fileURLToPath(new URL('../assets', import.meta.url))

describe('fast preview: choosing a snapshot', () => {
  const meta = (n: number, page: number, open: Array<[number, string]>, closed: string[] = []) => ({ n, page, open: open.map(([pos, p]) => ({ pos, path: p })), closed: new Set(closed) })
  const metas = [meta(0, 0, [[900, '/d/main.tex']]), meta(1, 2, [[950, '/d/main.tex'], [400, '/d/body.tex']]), meta(2, 4, [[980, '/d/main.tex'], [1800, '/d/body.tex']]), meta(3, 6, [[1000, '/d/main.tex']], ['/d/body.tex'])]

  it('takes the newest snapshot that has not read the changed text yet', () => {
    expect(pickSnapshot(metas, [{ path: '/d/body.tex', a: 1500 }])?.page).toBe(2)
    expect(pickSnapshot(metas, [{ path: '/d/body.tex', a: 1799 }])?.page).toBe(4)
    expect(pickSnapshot(metas, [{ path: '/d/body.tex', a: 100 }])?.page).toBe(0)
    // a file not read yet anywhere: the last snapshot
    expect(pickSnapshot(metas, [{ path: '/d/later.tex', a: 0 }])?.page).toBe(6)
    // two files changed: the snapshot must suit both
    expect(pickSnapshot(metas, [{ path: '/d/body.tex', a: 1799 }, { path: '/d/main.tex', a: 960 }])?.page).toBe(2)
    // the preamble (before the first snapshot): none
    expect(pickSnapshot(metas, [{ path: '/d/main.tex', a: 10 }])).toBeNull()
  })

  it('reads what a snapshot wrote, and finds the changed bytes', () => {
    const m = parseMeta('snap 3\npage 7\nhash abc\nstate def\nopen 120 /d/main.tex\nopen 40 /d/a b.tex\nclosed /d/x.tex\n')
    expect(m).toMatchObject({ n: 3, page: 7, open: [{ pos: 120, path: '/d/main.tex' }, { pos: 40, path: '/d/a b.tex' }] })
    expect([...m!.closed]).toEqual(['/d/x.tex'])
    expect(parseMeta('nothing')).toBeNull()
    // UTF-8 byte offsets: "é" is two bytes
    expect(changedRange('café au lait', 'café noir')).toMatchObject({ a: 6, oldEnd: 13, newEnd: 10 })
    expect(changedRange('same', 'same')).toMatchObject({ a: 4, oldEnd: 4, newEnd: 4 })
  })
})

const texBin = process.env.INKTRACE_TEXLIVE_BIN
const ready = !!texBin && process.platform === 'linux' && existsSync('/usr/bin/bwrap')

describe.skipIf(!ready)('fast preview with LuaTeX', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'inktrace-fast-'))
  const blobs = new BlobStore(path.join(dataDir, 'blobs'))
  const tex = new TexToolchain({ texBin: texBin!, pandoc: 'pandoc', sandbox: 'bwrap', dataDir, assetsDir: ASSETS, fastPreview: true, snapEvery: 0, log: () => {} })
  afterAll(() => tex.close())

  // eight sections of distinct prose in their own file, a cross-reference, numbered equations
  const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu'.split(' ')
  const para = (i: number) => Array.from({ length: 90 }, (_, k) => words[(i * 7 + k * 3) % words.length] + (k % 13 === 12 ? '.' : '')).join(' ') + '.'
  const body = Array.from({ length: 8 }, (_, s) => `\\section{Part ${s + 1}}\\label{s${s}}\n${Array.from({ length: 6 }, (_, p) => para(s * 6 + p)).join('\n\n')}\n\\begin{equation}x_{${s}} = ${s} + y\\end{equation}\nSee Section~\\ref{s${(s + 1) % 8}}.\n`).join('\n')
  const doc = (b: string): Snapshot => ({
    main: 'main.tex',
    compiler: 'lualatex',
    texts: [
      { path: 'main.tex', text: '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n\\input{body}\n\\end{document}\n' },
      { path: 'body.tex', text: b },
    ],
    blobs: [],
  })

  it('typesets a one-word change from the page before it, the same as a whole compile', async () => {
    expect(tex.fastPreview).toBe(true)
    const first = await tex.compile('d1', doc(body), blobs)
    expect(first.ok).toBe(true)
    expect(first.pages?.length).toBeGreaterThan(5)

    // one word, past the middle of the document: the pages before it are not typeset again
    const later = body.slice(0, body.length * 0.6) + body.slice(body.length * 0.6).replace(/golf/, 'GOLF')
    const p = await tex.quick('d1', doc(later))
    expect(p).not.toBeNull()
    expect(p!.from).toBeGreaterThan(0)
    expect(p!.pages.length).toBeGreaterThan(0)
    expect(p!.pages.length).toBeLessThan(first.pages!.length)
    expect(p!.pdf && existsSync(p!.pdf)).toBe(true)

    // the whole compile of the same text: every page the same as preview + unchanged pages
    const full = await tex.compile('d1', doc(later), blobs)
    expect(full.pages).toEqual(p!.fingerprints)
  }, 240_000)

  it('goes on past pages that only match because the change is still ahead', async () => {
    // snapshots so rare that only the one at \\begin{document} exists: the change is pages later
    const only = new TexToolchain({ texBin: texBin!, pandoc: 'pandoc', sandbox: 'bwrap', dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-fast-')), assetsDir: ASSETS, fastPreview: true, snapEvery: 1e6, log: () => {} })
    try {
      const first = await only.compile('d3', doc(body), blobs)
      const late = body.replace('\\section{Part 6}', '\\section{Part 6}\nA new first sentence for this part.')
      const p = await only.quick('d3', doc(late))
      expect(p?.from).toBe(0)
      expect(p!.pages.length).toBeGreaterThan(0)
      expect(p!.pages[0].page).toBeGreaterThan(2)
      const full = await only.compile('d3', doc(late), blobs)
      expect(full.pages).toEqual(p!.fingerprints)
      expect(first.pages).not.toEqual(full.pages)
    } finally {
      only.close()
    }
  }, 240_000)

  it('previews from the new snapshots after each compile, and refuses what it cannot do', async () => {
    const base = await tex.compile('d2', doc(body), blobs)
    expect(base.ok).toBe(true)
    // a sentence added: the paragraph grows
    const grown = body.replace('See Section~\\ref{s5}.', 'See Section~\\ref{s5}. One more sentence that makes this paragraph a line longer than it was before the change.')
    const p = await tex.quick('d2', doc(grown))
    expect(p).not.toBeNull()
    const full = await tex.compile('d2', doc(grown), blobs)
    expect(full.pages).toEqual(p!.fingerprints)
    // a change in the preamble: only a whole compile can do it
    const pre = doc(grown)
    pre.texts[0].text = pre.texts[0].text.replace('\\usepackage{amsmath}', '\\usepackage{amsmath,amssymb}')
    expect(await tex.quick('d2', pre)).toBeNull()
    // a definition next to the change: TeX may remember it in ways snapshots cannot compare
    expect(await tex.quick('d2', doc(grown.replace('See Section~\\ref{s2}.', '\\newcommand{\\zz}{z}See Section~\\ref{s2}.')))).toBeNull()
    // nothing changed: the cached compile answers
    expect(await tex.quick('d2', doc(grown))).toBeNull()
  }, 240_000)
})
