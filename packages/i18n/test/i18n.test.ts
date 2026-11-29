import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LANGS, SOURCE_LANG, bestLang, format, isRtl, parseAcceptLanguage, translate, type Catalog } from '../src'

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../locales')
const load = (code: string): Catalog => JSON.parse(readFileSync(path.join(dir, code + '.json'), 'utf8'))

describe('language choice', () => {
  it('maps browser and header preferences to a supported language', () => {
    expect(bestLang(['zh-Hant-TW'])).toBe('zh-TW')
    expect(bestLang(['zh-HK', 'en'])).toBe('zh-TW')
    expect(bestLang(['zh'])).toBe('zh-CN')
    expect(bestLang(['pt-PT'])).toBe('pt-BR')
    expect(bestLang(['fr-CA', 'en'])).toBe('fr')
    expect(bestLang(['xx', 'de-AT'])).toBe('de')
    expect(bestLang([])).toBe('en')
    expect(parseAcceptLanguage('en;q=0.5, ja, *;q=0.1')).toEqual(['ja', 'en'])
    expect(isRtl('ar')).toBe(true)
    expect(isRtl('en')).toBe(false)
  })
})

describe('messages', () => {
  it('formats parameters and translates nested messages, falling back to English, then the source', () => {
    const ja = { '删除 {0}？': '{0} を削除しますか？', 别人: '他の人' }
    const en = { '删除 {0}？': 'Delete {0}?', 别人: 'someone else', 只在英文里: 'English only' }
    expect(translate('删除 {0}？', ['a.tex'], ja, en)).toBe('a.tex を削除しますか？')
    expect(translate('删除 {0}？', [{ key: '别人', params: [] }], ja, en)).toBe('他の人 を削除しますか？')
    expect(translate('只在英文里', [], ja, en)).toBe('English only')
    expect(translate('哪里都没有 {0}', [1], ja, en)).toBe('哪里都没有 1')
    expect(format('{1} {0} {2}', ['a', 'b'])).toBe('b a {2}')
  })

  it('has a complete catalog for every language, with the same parameters', () => {
    const source = load(SOURCE_LANG)
    const keys = Object.keys(source)
    expect(keys.length).toBeGreaterThan(400)
    const params = (s: string) => [...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort().join(',')
    const files = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))
    expect(files.sort()).toEqual(LANGS.map((l) => l.code).sort())
    for (const { code } of LANGS) {
      const cat = load(code)
      const bad = keys.filter((k) => typeof cat[k] !== 'string' || !cat[k].trim() || params(cat[k]) !== params(k))
      expect(bad, code).toEqual([])
    }
  })
})
