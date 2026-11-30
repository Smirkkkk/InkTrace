import { describe, expect, it } from 'vitest'
import { diffLines, merge3, splitLines } from '../src/merge'

const lines = (n: number, tag = 'l') => Array.from({ length: n }, (_, i) => `${tag}${i}\n`).join('')

describe('line diff', () => {
  it('finds changed, inserted and deleted lines', () => {
    const a = splitLines('a\nb\nc\nd\n')
    const b = splitLines('a\nB\nc\nd\ne\n')
    expect(diffLines(a, b)).toEqual([
      { aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 },
      { aStart: 4, aEnd: 4, bStart: 4, bEnd: 5 },
    ])
    expect(diffLines(a, a)).toEqual([])
    expect(diffLines(splitLines('x\ny\n'), [])).toEqual([{ aStart: 0, aEnd: 2, bStart: 0, bEnd: 0 }])
  })
})

describe('three-way merge', () => {
  const base = lines(20)
  const edit = (s: string, i: number, to: string) => splitLines(s).map((l, k) => (k === i ? to : l)).join('')

  it('takes changes from both sides when they touch different lines', () => {
    const ours = edit(base, 2, 'OURS\n')
    const theirs = edit(edit(base, 15, 'THEIRS\n'), 18, 'MORE\n')
    const r = merge3(base, ours, theirs)
    expect(r.conflicts).toBe(0)
    expect(r.text).toBe(edit(edit(edit(base, 2, 'OURS\n'), 15, 'THEIRS\n'), 18, 'MORE\n'))
  })

  it('handles insertions and deletions on both sides', () => {
    const ours = base.replace('l3\n', 'l3\nnew-ours\n')
    const theirs = base.replace('l10\n', '').replace('l17\n', 'l17\nnew-theirs\n')
    const r = merge3(base, ours, theirs)
    expect(r.conflicts).toBe(0)
    expect(r.text).toBe(base.replace('l3\n', 'l3\nnew-ours\n').replace('l10\n', '').replace('l17\n', 'l17\nnew-theirs\n'))
  })

  it('keeps InkTrace\'s lines where both sides changed the same lines, and says where', () => {
    const ours = edit(base, 5, 'OURS\n')
    const theirs = edit(edit(base, 5, 'THEIRS\n'), 12, 'ELSEWHERE\n')
    const r = merge3(base, ours, theirs)
    expect(r.conflicts).toBe(1)
    expect(r.at).toEqual([{ line: 6 }])
    expect(r.text).toBe(edit(edit(base, 5, 'OURS\n'), 12, 'ELSEWHERE\n'))
  })

  it('agrees when both sides made the same change', () => {
    const both = edit(base, 7, 'SAME\n')
    expect(merge3(base, both, both)).toMatchObject({ text: both, conflicts: 0 })
    expect(merge3(base, edit(base, 7, 'SAME\n'), edit(edit(base, 7, 'SAME\n'), 1, 'X\n'))).toMatchObject({ conflicts: 0 })
  })
})

describe('lineEdits', () => {
  it('turns one text into another, touching only changed lines', async () => {
    const { lineEdits } = await import('../src/merge')
    const from = 'a\nb\nc\nd\ne\n'
    const to = 'a\nB\nc\nd\nE\nf\n'
    let s = from
    const edits = lineEdits(from, to)
    expect(edits.length).toBe(2)
    for (const e of edits) s = s.slice(0, e.start) + e.text + s.slice(e.end)
    expect(s).toBe(to)
    expect(lineEdits('x', 'x')).toEqual([])
    let t = ''
    for (const e of lineEdits('', 'new\n')) t = t.slice(0, e.start) + e.text + t.slice(e.end)
    expect(t).toBe('new\n')
  })
})
