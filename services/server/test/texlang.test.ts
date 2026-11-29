import { describe, expect, it } from 'vitest'
import { docxLanguage, texLang } from '../src/texlang'

describe('document language', () => {
  it('reads the main language of a Word file from its script, then from w:lang', () => {
    expect(docxLanguage('每一处修改都能追溯到人', ['en-US', 'zh-CN'])).toBe('zh-CN')
    expect(docxLanguage('每一處修改都能追溯到人', ['zh-TW'])).toBe('zh-TW')
    expect(docxLanguage('すべての変更は人に結び付けられます', ['ja-JP'])).toBe('ja')
    expect(docxLanguage('كل تغيير يُنسب إلى شخص', ['ar-SA'])).toBe('ar')
    expect(docxLanguage('Jede Änderung lässt sich zuordnen', ['de-DE', 'de-DE', 'en-US'])).toBe('de')
    expect(docxLanguage('Cada alteração', ['pt-BR'])).toBe('pt-BR')
    expect(docxLanguage('Plain text', [])).toBe('en')
  })
  it('sets up each language with an engine and fonts that have its script', () => {
    expect(texLang('zh-CN')).toMatchObject({ compiler: 'xelatex', docclass: 'ctexart' })
    expect(texLang('ja')).toMatchObject({ compiler: 'lualatex', docclass: 'ltjsarticle' })
    expect(texLang('ko').preamble).toContain('kotex')
    expect(texLang('ar').preamble).toMatch(/bidi=basic[\s\S]*arabic[\s\S]*Amiri/)
    expect(texLang('hi').preamble).toMatch(/onchar=ids fonts\]\{hindi\}[\s\S]*Noto Serif Devanagari/)
    expect(texLang('de').preamble).toContain('\\babelprovide[import, main]{german}')
    expect(texLang('xx').preamble).toContain('{english}')
  })
})
