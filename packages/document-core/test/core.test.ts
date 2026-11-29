import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  applyEditsToString,
  applyEditsToYText,
  changeSetFromUpdates,
  checkUpdateBinding,
  contributors,
  createTextFile,
  compileDir,
  engineFor,
  pickMain,
  entries,
  fileById,
  fileByPath,
  fileIdOfText,
  findSignSpots,
  signDate,
  docLocale,
  listFiles,
  locate,
  mainFile,
  maskComments,
  normalizePath,
  outline,
  paragraphRange,
  pdfText,
  planRevert,
  plainTitle,
  projectDocument,
  projectRange,
  renameFile,
  segments,
  sentenceAt,
  setMain,
  snapshot,
  snapshotHash,
  textHash,
  textRuns,
  visibleCharIds,
} from '../src'

const SYSTEM = 11
const HUMAN = 22
const AGENT = 33
const REVERT = 44

/** A LaTeX workspace room (see model.ts): one Y.Text per file, ids = paths here for readability. */
function workspace(files: Array<{ id: string; text: string; path?: string }>, client = SYSTEM) {
  const doc = new Y.Doc({ gc: false })
  doc.clientID = client
  doc.transact(() => {
    for (const f of files) createTextFile(doc, f.path ?? f.id + '.tex', f.text, f.id)
  })
  return doc
}

function sync(a: Y.Doc, b: Y.Doc) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)))
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)))
}

function replica(of: Y.Doc, client: number) {
  const d = new Y.Doc({ gc: false })
  d.clientID = client
  Y.applyUpdate(d, Y.encodeStateAsUpdate(of))
  return d
}

const yt = (doc: Y.Doc, id: string) => fileById(doc, id)!.text!
const text = (doc: Y.Doc, id: string) => yt(doc, id).toString()

/** What one agent operation does to the room: one replace, under its own client id. */
function agentReplace(doc: Y.Doc, id: string, find: string, replace: string, client = AGENT): Uint8Array {
  const t = yt(doc, id)
  const at = t.toString().indexOf(find)
  expect(at).toBeGreaterThanOrEqual(0)
  let update!: Uint8Array
  const h = (u: Uint8Array) => (update = u)
  doc.on('update', h)
  const prev = doc.clientID
  doc.clientID = client
  doc.transact(() => {
    t.delete(at, find.length)
    t.insert(at, replace)
  })
  doc.clientID = prev
  doc.off('update', h)
  return update
}

function revert(doc: Y.Doc, updates: Uint8Array[]) {
  const plan = planRevert(doc, changeSetFromUpdates(updates))
  const prev = doc.clientID
  doc.clientID = REVERT
  doc.transact(() => {
    for (const f of plan.files) {
      expect(text(doc, f.fileId)).toBe(f.expectedText)
      applyEditsToYText(yt(doc, f.fileId), f.edits)
    }
  })
  doc.clientID = prev
  return plan
}

describe('LaTeX workspace model', () => {
  it('lists files with paths, kinds and hashes; picks the main file', () => {
    const doc = workspace([
      { id: 'f1', path: 'sections/intro.tex', text: '\\section{引言}\n正文。' },
      { id: 'f2', path: 'main.tex', text: '\\documentclass{ctexart}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n' },
    ])
    expect(listFiles(doc).map((f) => [f.path, f.kind])).toEqual([
      ['main.tex', 'text'],
      ['sections/intro.tex', 'text'],
    ])
    expect(listFiles(doc)[1].hash).toBe(textHash('\\section{引言}\n正文。'))
    expect(mainFile(doc)?.id).toBe('f2')
    doc.transact(() => setMain(doc, 'f1'))
    expect(mainFile(doc)?.id).toBe('f1')
  })

  it('builds the outline in reading order through \\input, ignoring comments', () => {
    const doc = workspace([
      { id: 'm', path: 'main.tex', text: '\\documentclass{article}\n\\begin{document}\n\\section{Intro}\n% \\section{Hidden}\n\\input{b}\n\\section*{Conclusion \\label{c}}\n\\end{document}' },
      { id: 'b', path: 'b.tex', text: '\\subsection[short]{Method \\textbf{core}}\nText' },
    ])
    expect(outline(doc).map((o) => [o.path, o.level, o.title, o.line])).toEqual([
      ['main.tex', 1, 'Intro', 3],
      ['b.tex', 2, 'Method core', 1],
      ['main.tex', 1, 'Conclusion', 6],
    ])
  })

  it('normalizes paths and refuses unsafe ones', () => {
    expect(normalizePath('./figs//a.png')).toBe('figs/a.png')
    for (const bad of ['../x.tex', '/etc/passwd', 'a\\b.tex', 'a/../b', '', 'x\u0000']) expect(normalizePath(bad)).toBeNull()
  })

  it('masks comments but keeps escaped percent signs and offsets', () => {
    const src = '50\\% done % note\nnext'
    const m = maskComments(src)
    expect(m.length).toBe(src.length)
    expect(m).toBe('50\\% done       \nnext')
  })

  it('finds paragraph ranges separated by blank lines', () => {
    const t = 'one\ntwo\n\nthree\n  \nfour'
    expect(paragraphRange(t, 1)).toEqual([0, 7])
    expect(t.slice(...paragraphRange(t, 10))).toBe('three')
    expect(t.slice(...paragraphRange(t, t.length))).toBe('four')
  })

  it('cleans section titles', () => {
    expect(plainTitle('A \\emph{new} way~to \\LaTeX{}')).toBe('A new way to')
  })

  it('keeps history and attribution when a file is renamed', () => {
    const doc = workspace([{ id: 'f', path: 'old.tex', text: 'abc' }])
    agentReplace(doc, 'f', 'b', 'B')
    doc.transact(() => renameFile(doc, 'f', 'new.tex'))
    expect(fileByPath(doc, 'new.tex')?.id).toBe('f')
    expect(textRuns(yt(doc, 'f')).map((r) => r.client)).toEqual([SYSTEM, AGENT, SYSTEM])
    expect(fileIdOfText(yt(doc, 'f'))).toBe('f')
  })

  it('resolves two files claiming one path to the smaller id', () => {
    const doc = workspace([{ id: 'fb', path: 'x.tex', text: '1' }, { id: 'fa', path: 'x.tex', text: '2' }])
    expect(entries(doc).map((e) => e.id)).toEqual(['fa'])
  })

  it('hashes a snapshot so identical sources compile once', () => {
    const a = workspace([{ id: 'm', path: 'main.tex', text: 'x' }])
    const b = workspace([{ id: 'n', path: 'main.tex', text: 'x' }])
    expect(snapshotHash(snapshot(a))).toBe(snapshotHash(snapshot(b)))
    agentReplace(b, 'n', 'x', 'y')
    expect(snapshotHash(snapshot(a))).not.toBe(snapshotHash(snapshot(b)))
  })

  it('attributes characters to the client id that inserted them', () => {
    const doc = workspace([{ id: 'p', text: '原文ABC' }])
    agentReplace(doc, 'p', 'ABC', '新词')
    const runs = textRuns(yt(doc, 'p'))
    expect(runs.map((r) => [r.text, r.client])).toEqual([
      ['原文', SYSTEM],
      ['新词', AGENT],
    ])
    expect(contributors(runs, 0, 4)).toEqual([
      { client: SYSTEM, chars: 2 },
      { client: AGENT, chars: 2 },
    ])
  })

  it('finds the sentence around an offset in Chinese text', () => {
    expect(sentenceAt('第一句话。第二句话！第三句', 6)?.text).toBe('第二句话！')
  })
})

describe('client id binding', () => {
  const editFrom = (client: number) => {
    const d = new Y.Doc()
    d.clientID = client
    let u!: Uint8Array
    d.on('update', (x: Uint8Array) => (u = x))
    d.getText('t').insert(0, 'hi')
    return u
  }
  const owners = new Map<number, string>([[HUMAN, 's_alice']])
  const owner = (c: number) => owners.get(c) ?? null

  it('binds an unseen client id to the first session that writes with it', () => {
    expect(checkUpdateBinding(editFrom(777), 's_bob', owner, () => false)).toEqual({ ok: true, bind: [777] })
  })
  it('refuses a client id that belongs to another session', () => {
    expect(checkUpdateBinding(editFrom(HUMAN), 's_bob', owner, () => false)).toMatchObject({ ok: false, reason: 'foreign_client' })
    expect(checkUpdateBinding(editFrom(HUMAN), 's_alice', owner, () => false)).toEqual({ ok: true, bind: [] })
  })
  it('treats large client ids like any other, and refuses revoked ids', () => {
    expect(checkUpdateBinding(editFrom(2 ** 32 + 5), 's_bob', owner, () => false)).toEqual({ ok: true, bind: [2 ** 32 + 5] })
    expect(checkUpdateBinding(editFrom(HUMAN), 's_alice', owner, (c) => c === HUMAN)).toMatchObject({ ok: false, reason: 'revoked_client' })
  })
})

describe('bounded revert plan', () => {
  it('restores the original text and removes the agent text', () => {
    const doc = workspace([{ id: 'p', text: '我们提出一种新的方法，用于文档协作。' }, { id: 'q', text: '第二段保持不变。' }])
    const u = agentReplace(doc, 'p', '新的方法', '全新框架')
    const plan = revert(doc, [u])
    expect(text(doc, 'p')).toBe('我们提出一种新的方法，用于文档协作。')
    expect(text(doc, 'q')).toBe('第二段保持不变。')
    expect(plan).toMatchObject({ removedChars: 4, restoredChars: 4, interleaved: [] })
    expect(plan.files).toHaveLength(1)
  })

  it('keeps a collaborator edit typed inside the agent text (A -> B, then C inside B)', () => {
    const server = workspace([{ id: 'p', text: '结论：方法有效。' }])
    const u = agentReplace(server, 'p', '方法有效', '该方法显著有效')
    const human = replica(server, HUMAN)
    yt(human, 'p').insert(text(human, 'p').indexOf('显著'), '在小样本上')
    sync(server, human)
    expect(text(server, 'p')).toBe('结论：该方法在小样本上显著有效。')
    const plan = revert(server, [u])
    sync(server, human)
    expect(text(server, 'p')).toBe('结论：方法有效在小样本上。')
    expect(text(human, 'p')).toBe(text(server, 'p'))
    expect(plan.interleaved).toEqual(['p.tex'])
  })

  it('does not flag two separate replacements in one block as interleaved', () => {
    const doc = workspace([{ id: 'p', text: '甲方法与乙方法' }])
    const u1 = agentReplace(doc, 'p', '甲方法', '甲框架')
    const u2 = agentReplace(doc, 'p', '乙方法', '乙框架')
    const plan = revert(doc, [u1, u2])
    expect(text(doc, 'p')).toBe('甲方法与乙方法')
    expect(plan.interleaved).toEqual([])
  })

  it('reverts one operation (one session) and leaves the rest of the task', () => {
    const doc = workspace([{ id: 'p', text: '甲方法与乙方法' }])
    agentReplace(doc, 'p', '甲方法', '甲框架', AGENT)
    const u2 = agentReplace(doc, 'p', '乙方法', '乙框架', AGENT + 1)
    revert(doc, [u2])
    expect(text(doc, 'p')).toBe('甲框架与乙方法')
  })

  it('does not resurrect agent text a person already deleted', () => {
    const server = workspace([{ id: 'p', text: '旧词在这里' }])
    const u = agentReplace(server, 'p', '旧词', '新词汇')
    const human = replica(server, HUMAN)
    yt(human, 'p').delete(0, 3)
    sync(server, human)
    revert(server, [u])
    expect(text(server, 'p')).toBe('旧词在这里')
  })

  it('expresses the plan as edits on the current text', () => {
    const doc = workspace([{ id: 'p', text: 'AAA旧BBB' }])
    const u = agentReplace(doc, 'p', '旧', '新新')
    const plan = planRevert(doc, changeSetFromUpdates([u]))
    const b = plan.files[0]
    expect(b.expectedText).toBe('AAA新新BBB')
    expect(b.edits).toEqual([{ start: 3, end: 5, text: '旧' }])
    expect(applyEditsToString(b.expectedText, b.edits)).toBe('AAA旧BBB')
  })
})

// ---------------------------------------------------------------- simulation

function rng(seed: number) {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return () => (s = (s * 16807) % 2147483647) / 2147483647
}

describe('deterministic simulation: revert never removes human text', () => {
  const SEEDS = 150
  it(`holds for ${SEEDS} random interleavings`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = rng(seed)
      const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]
      const server = workspace([
        { id: 'a', text: '协作文档需要可追踪的修改记录。' },
        { id: 'b', text: 'agent 可以直接修改工作稿。' },
        { id: 'c', text: '撤回不能破坏他人的后续编辑。' },
      ])
      const humans = [101, 102].map((id) => replica(server, id))
      const toServer: Array<{ from: number; u: Uint8Array }> = []
      const toHuman: Array<Array<Uint8Array>> = [[], []]
      humans.forEach((h, i) =>
        h.on('update', (u: Uint8Array, origin: unknown) => {
          if (origin !== 'net') toServer.push({ from: i, u })
        }),
      )
      const agentUpdates: Uint8Array[] = []
      server.on('update', (u: Uint8Array, origin: any) => {
        if (origin === 'agent') agentUpdates.push(u)
        humans.forEach((_, i) => {
          if (!(origin && origin.from === i)) toHuman[i].push(u)
        })
      })
      const deliverOne = () => {
        const options: Array<() => void> = []
        if (toServer.length) options.push(() => {
          const m = toServer.shift()!
          Y.applyUpdate(server, m.u, { from: m.from })
        })
        toHuman.forEach((q, i) => {
          if (q.length) options.push(() => Y.applyUpdate(humans[i], q.shift()!, 'net'))
        })
        if (options.length) pick(options)()
      }
      for (let step = 0; step < 60; step++) {
        const x = r()
        if (x < 0.35) {
          const h = pick(humans)
          const t = yt(h, pick(['a', 'b', 'c']))
          const len = t.length
          if (r() < 0.6 || len < 2) t.insert(Math.floor(r() * (len + 1)), pick(['甲', '乙乙', '注', 'X']))
          else {
            const at = Math.floor(r() * (len - 1))
            t.delete(at, 1 + Math.floor(r() * Math.min(3, len - at - 1)))
          }
        } else if (x < 0.55) {
          const id = pick(['a', 'b', 'c'])
          const t = yt(server, id)
          const len = t.length
          if (len >= 2) {
            const at = Math.floor(r() * (len - 1))
            const n = 1 + Math.floor(r() * Math.min(4, len - at - 1))
            const prev = server.clientID
            server.clientID = AGENT
            server.transact(() => {
              t.delete(at, n)
              t.insert(at, pick(['新', '改写', 'AGENT']))
            }, 'agent')
            server.clientID = prev
          }
        } else {
          deliverOne()
        }
      }
      const drain = () => {
        let guard = 0
        while ((toServer.length || toHuman.some((q) => q.length)) && guard++ < 10000) deliverOne()
      }
      drain()
      const humanIds = (doc: Y.Doc) => [...visibleCharIds(doc)].filter((id) => id.startsWith('101:') || id.startsWith('102:'))
      const before = new Set(humanIds(server))
      const plan = planRevert(server, changeSetFromUpdates(agentUpdates))
      const prev = server.clientID
      server.clientID = REVERT
      server.transact(() => {
        for (const f of plan.files) applyEditsToYText(yt(server, f.fileId), f.edits)
      }, 'revert')
      server.clientID = prev
      drain()
      const after = new Set(humanIds(server))
      for (const id of before) expect(after.has(id), `seed ${seed}: human char ${id} lost`).toBe(true)
      const agentVisible = [...visibleCharIds(server)].filter((id) => id.startsWith(AGENT + ':'))
      expect(agentVisible, `seed ${seed}`).toEqual([])
      const restored = [...visibleCharIds(server)].filter((id) => id.startsWith(REVERT + ':')).length
      expect(restored, `seed ${seed}`).toBe(plan.restoredChars)
      for (const h of humans) {
        expect(snapshot(h).texts, `seed ${seed}: replicas diverged`).toEqual(snapshot(server).texts)
      }
    }
  })
})

describe('source → PDF text matching', () => {
  const doc = () =>
    workspace([
      {
        id: 'm',
        path: 'main.tex',
        text: '\\documentclass{ctexart}\n\\usepackage{amsmath}\n\\title{修改追踪}\n\\begin{document}\n\\maketitle\n% 注释不显示\n\\section{引言}\\label{sec:a}\n我们提出一种\\textbf{分析框架}，设 $A$ 为集合。\n\\input{b}\n\\end{document}\n',
      },
      { id: 'b', path: 'b.tex', text: '\\section{方法}\n方法如下：\\cite{x} 先读取，再写入。\n' },
    ])

  it('projects what a reader sees, in reading order through \\input', () => {
    const p = projectDocument(doc())
    expect(p.text).toBe('修改追踪引言我们提出一种分析框架，设为集合。方法方法如下：先读取，再写入。')
  })

  it('finds a source range in PDF text with context, ignoring layout differences', () => {
    const d = doc()
    const p = projectDocument(d)
    const src = fileById(d, 'm')!.text!.toString()
    const at = src.indexOf('分析框架')
    const range = projectRange(p, 'm', at, at + 4)!
    // pdf.js items: title, date, numbered headings, text split across lines
    const pdf = pdfText([['修改追踪', '2026 年 11 月 29 日', '1 引言', '我们提出一种分析', '框架，设 A 为集合。'], ['2 方法', '方法如下：[1] 先读取，再写入。', '1']])
    const hit = locate(p.text, pdf.text, range[0], range[1])!
    expect(pdf.text.slice(hit[0], hit[1])).toBe('分析框架')
    expect(segments(pdf, hit[0], hit[1])).toEqual([
      { page: 0, item: 3, from: 6, to: 8 },
      { page: 0, item: 4, from: 0, to: 2 },
    ])
  })

  it('picks the occurrence nearest to its context when the text repeats', () => {
    const d = doc()
    const p = projectDocument(d)
    const src = fileById(d, 'b')!.text!.toString()
    const at = src.indexOf('方法如下')
    const range = projectRange(p, 'b', at, at + 2)!
    const pdf = pdfText([['方法 方法如下：[1] 先读取，再写入。']])
    const hit = locate(p.text, pdf.text, range[0], range[1])!
    expect(hit[0]).toBe(2)
  })

  it('returns null for text that is not in the PDF', () => {
    const p = projectDocument(doc())
    const pdf = pdfText([['完全不同的内容']])
    expect(locate(p.text, pdf.text, 0, 4)).toBeNull()
  })
})

describe('signature spots in contracts and bids', () => {
  const contract = [
    '\\documentclass{ctexart}',
    '\\begin{document}',
    '甲方（委托方）：\\underline{\\hspace{6cm}}',
    '本合同自双方签字盖章之日起生效。',
    '% 乙方（盖章）：____ 这是注释',
    '甲方（盖章）：\\underline{\\hspace{4cm}}\\\\[1em]',
    '法定代表人或授权代表（签字）：\\underline{\\hspace{3cm}}\\\\',
    '日期：\\underline{\\hspace{3cm}}',
    '签订日期：2026年11月1日',
    '投标人（盖章）：\\_\\_\\_\\_\\_\\_',
    '委托代理人（签字）：',
    'Signature: \\rule{4cm}{0.4pt}',
    '\\end{document}',
  ].join('\n')

  it('finds sign, seal and date blanks and skips prose, comments and filled dates', () => {
    const doc = workspace([{ id: 'c', path: 'main.tex', text: contract }])
    const spots = findSignSpots(doc)
    expect(spots.map((s) => [s.kind, s.label, s.line])).toEqual([
      ['seal', '甲方（盖章）', 6],
      ['sign', '法定代表人或授权代表（签字）', 7],
      ['date', '日期', 8],
      ['seal', '投标人（盖章）', 10],
      ['sign', '委托代理人（签字）', 11],
      ['sign', 'Signature', 12],
    ])
    const src = contract
    const s = spots[1]
    expect(src.slice(s.blankStart, s.blankEnd)).toBe('\\underline{\\hspace{3cm}}')
    expect(src.slice(spots[3].blankStart, spots[3].blankEnd)).toBe('\\_\\_\\_\\_\\_\\_')
    expect(spots[4].blankStart).toBe(spots[4].blankEnd) // nothing drawn: insert at the end of the label
    expect(spots.every((x) => !x.signed)).toBe(true)
  })

  it('finds a blank placed on the line below its label', () => {
    const src = '法定代表人或授权代表（签字）：\\\\[0.6em]\n\\underline{\\hspace{6.5cm}}\\\\[1.6em]\n日期：\\underline{\\hspace{4cm}}'
    const doc = workspace([{ id: 'c', path: 'main.tex', text: src }])
    const [s, d] = findSignSpots(doc)
    expect(s).toMatchObject({ kind: 'sign', below: true })
    expect(src.slice(s.blankStart, s.blankEnd)).toBe('\\underline{\\hspace{6.5cm}}')
    expect(d).toMatchObject({ kind: 'date', below: false })
  })

  it('writes the signing date in the signing time zone', () => {
    const d = new Date('2026-11-29T18:06:50Z')
    expect(signDate(d, true, 'Asia/Shanghai')).toBe('2026年11月30日')
    expect(signDate(d, false, 'America/New_York')).toBe('2026-11-29')
  })

  it('reports a spot as signed once the blank holds \\InkSigned', () => {
    const doc = workspace([{ id: 'c', path: 'main.tex', text: '法定代表人（签字）：\\InkSigned{signatures/a.png}\\\\\n' }])
    const [s] = findSignSpots(doc)
    expect(s).toMatchObject({ kind: 'sign', signed: true, image: 'signatures/a.png' })
  })
})

describe('engine', () => {
  const chi = '% !TeX program = lualatex-dev\n\\DocumentMetadata{lang=en-US, tagging=on}\n\\RequirePackage{iftex}\n\\RequireLuaTeX\n\\documentclass[manuscript]{acmart}\n\\begin{document}x\\end{document}\n'
  it('follows the % !TeX program line, including -dev formats', () => {
    expect(engineFor(chi, 'pdflatex')).toEqual({ compiler: 'lualatex', dev: true, source: 'magic' })
    expect(engineFor('%!TEX TS-program = xelatex\n\\documentclass{article}', 'pdflatex').compiler).toBe('xelatex')
  })
  it('switches engine when a package needs one', () => {
    expect(engineFor('\\documentclass{article}\\RequireLuaTeX', 'pdflatex')).toMatchObject({ compiler: 'lualatex', source: 'required' })
    expect(engineFor('\\documentclass{ltjsarticle}', 'xelatex').compiler).toBe('lualatex')
    expect(engineFor('\\documentclass{article}\\usepackage{fontspec}', 'pdflatex').compiler).toBe('xelatex')
    expect(engineFor('\\documentclass{article}\\usepackage{fontspec}', 'lualatex').compiler).toBe('lualatex')
    expect(engineFor('\\documentclass{article}\n% \\usepackage{luacode}\n', 'pdflatex')).toMatchObject({ compiler: 'pdflatex', source: 'setting' })
  })
  it('picks the real root file of an upload', () => {
    const files = [
      { path: 'sample-sigconf.tex', text: '\\documentclass{acmart}\\begin{document}\\end{document}' },
      { path: 'acmguide.tex', text: '\\documentclass{ltxdoc}\\begin{document}\\end{document}' },
      { path: 'src/main.tex', text: '\\documentclass{acmart}\\begin{document}\\end{document}' },
      { path: 'src/intro.tex', text: '\\section{Intro}' },
    ]
    expect(pickMain(files)?.path).toBe('src/main.tex')
    expect(pickMain([files[0], files[3]])?.path).toBe('sample-sigconf.tex')
  })
})

describe('compile folder', () => {
  it('compiles from the root when the main file uses root-relative paths', () => {
    const main = '\\documentclass{acmart}\n\\begin{document}\\input{src/0_abs}\\input{src/1_intro}\\bibliography{src/reference}\\end{document}'
    expect(compileDir('src/main.tex', main, ['acmart.cls', 'src/main.tex', 'src/0_abs.tex', 'src/1_intro.tex', 'src/reference.bib'])).toBe('')
  })
  it('compiles in the main folder when paths are relative to it', () => {
    const main = '\\documentclass{article}\n\\begin{document}\\input{intro}\\includegraphics{fig/a}\\end{document}'
    expect(compileDir('paper/main.tex', main, ['paper/main.tex', 'paper/intro.tex', 'paper/fig/a.png'])).toBe('paper')
    expect(compileDir('main.tex', main, ['main.tex'])).toBe('')
  })
})

describe('signing in other languages', () => {
  const spots = (text: string) => findSignSpots(workspace([{ id: 'c', path: 'main.tex', text }]))
  it('finds signature, seal and date labels in many languages', () => {
    const t = [
      '甲方（蓋章）：\\underline{\\hspace{4cm}}\\\\',
      '署名：\\underline{\\hspace{4cm}}\\\\',
      '서명: \\underline{\\hspace{4cm}}\\\\',
      'Firma: \\underline{\\hspace{4cm}}\\\\',
      'Unterschrift: \\underline{\\hspace{4cm}}\\\\',
      'Подпись: \\underline{\\hspace{4cm}}\\\\',
      'التوقيع: \\underline{\\hspace{4cm}}\\\\',
      'Cachet : \\underline{\\hspace{4cm}}\\\\',
      'Datum: \\underline{\\hspace{3cm}}\\\\',
      'Tanda tangan: \\underline{\\hspace{4cm}}\\\\',
      'ลงนาม: \\underline{\\hspace{4cm}}\\\\',
    ].join('\n')
    expect(spots(t).map((s) => s.kind)).toEqual(['seal', 'sign', 'sign', 'sign', 'sign', 'sign', 'sign', 'seal', 'date', 'sign', 'sign'])
  })
  it('reads the document language and writes the date the way it is written there', () => {
    expect(docLocale('\\documentclass{article}\\usepackage[ngerman]{babel}\\begin{document}x')).toBe('de')
    expect(docLocale('\\documentclass{article}\\usepackage{polyglossia}\\setmainlanguage{french}\\begin{document}x')).toBe('fr')
    expect(docLocale('\\documentclass{ltjsarticle}\\begin{document}契約書です')).toBe('ja')
    expect(docLocale('\\documentclass{article}\\begin{document}계약서')).toBe('ko')
    expect(docLocale('\\documentclass{article}\\begin{document}Agreement')).toBe('en')
    const d = new Date('2026-11-29T20:00:00Z')
    expect(signDate(d, 'ko', 'Asia/Seoul')).toBe('2026년 11월 30일')
    expect(signDate(d, 'en', 'America/New_York')).toBe('November 29, 2026')
    expect(signDate(d, 'de', 'Europe/Berlin')).toBe('29. November 2026')
  })
  it('does not ask for a date that signing already filled in', () => {
    expect(spots('Date: \\InkDate{November 29, 2026}\\\\')).toEqual([])
    expect(spots('Date: \\underline{\\hspace{3cm}}\\\\').map((s) => s.kind)).toEqual(['date'])
  })
})
