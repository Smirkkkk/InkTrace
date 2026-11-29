import { describe, expect, it } from 'vitest'
import { applyHunks, locateText, wordHunks } from '../src/review'

describe('word-level pieces of an edit', () => {
  it('splits an English sentence into separate pieces that rebuild the new text', () => {
    const a = 'In this paper we basically present a new and novel method that is used for the purpose of tracking changes.'
    const b = 'We present a novel method for tracking changes.'
    const h = wordHunks(a, b)
    expect(h.length).toBeGreaterThan(2)
    expect(applyHunks(a, h)).toBe(b)
    for (const x of h) expect(a.slice(x.start, x.end)).toBe(x.before)
  })

  it('splits Chinese into words, not the whole sentence', () => {
    const a = '我们提出了一种新的方法，用于跟踪多人协作时的修改。'
    const b = '我们提出一种分析框架，用于跟踪多人协作中的修改。'
    const h = wordHunks(a, b)
    expect(h.length).toBeGreaterThanOrEqual(2)
    expect(h.every((x) => x.before.length < 8)).toBe(true)
    expect(applyHunks(a, h)).toBe(b)
  })

  it('handles insertions, deletions and no change', () => {
    expect(wordHunks('A B C', 'A B C')).toEqual([])
    const ins = wordHunks('A B C', 'A X B C')
    expect(ins).toHaveLength(1)
    expect(ins[0].start).toBe(ins[0].end)
    expect(applyHunks('A B C', ins)).toBe('A X B C')
    expect(applyHunks('A B C', wordHunks('A B C', 'A C'))).toBe('A C')
  })
})

describe('finding an edit in the text', () => {
  it('finds exact text, or text whose spaces were re-wrapped', () => {
    const t = 'one two\n  three four'
    expect(locateText(t, 'two\n  three')).toEqual({ at: 4, match: 'two\n  three' })
    expect(locateText(t, 'two three')).toEqual({ at: 4, match: 'two\n  three' })
    expect(locateText(t, 'five')).toEqual({ error: 'not_found' })
  })
  it('needs a hint when the text occurs more than once', () => {
    const t = 'x a x b x'
    expect(locateText(t, 'x')).toEqual({ error: 'ambiguous' })
    expect(locateText(t, 'x', 5)).toEqual({ at: 4, match: 'x' })
  })
})
