/**
 * How to set up a LaTeX document for a language: class, engine, babel and fonts.
 * Used for new blank projects (in the user's language) and for Word imports
 * (in the document's language). Chinese uses ctex on XeLaTeX, Japanese LuaTeX-ja,
 * Korean kotex; every other language LuaLaTeX with babel and a font that has
 * the script (fonts come with TeX Live, or scripts/setup-tex.sh for the rest).
 */
import type { Compiler } from '@inktrace/document-core'

export interface TexLang {
  /** BCP 47 code */
  code: string
  compiler: Compiler
  docclass: string
  classOptions: string
  /** preamble lines after \documentclass */
  preamble: string
}

interface Babel {
  name: string
  font?: string
  rtl?: boolean
  /** the script font has no Latin letters: Latin text switches to Noto Serif by character */
  noLatin?: boolean
}
// babel locale names (ini files); a font only where Latin Modern lacks the script
const BABEL: Record<string, Babel> = {
  en: { name: 'english' },
  de: { name: 'german' },
  fr: { name: 'french' },
  es: { name: 'spanish' },
  it: { name: 'italian' },
  pt: { name: 'portuguese' },
  'pt-BR': { name: 'brazilian' },
  nl: { name: 'dutch' },
  sv: { name: 'swedish' },
  da: { name: 'danish' },
  nb: { name: 'norwegian' },
  fi: { name: 'finnish' },
  pl: { name: 'polish' },
  cs: { name: 'czech' },
  ro: { name: 'romanian' },
  hu: { name: 'hungarian' },
  tr: { name: 'turkish' },
  id: { name: 'indonesian' },
  ms: { name: 'malay' },
  vi: { name: 'vietnamese', font: 'Noto Serif' },
  ru: { name: 'russian', font: 'Noto Serif' },
  uk: { name: 'ukrainian', font: 'Noto Serif' },
  el: { name: 'greek', font: 'Noto Serif' },
  ar: { name: 'arabic', font: 'Amiri', rtl: true },
  fa: { name: 'persian', font: 'Amiri', rtl: true },
  he: { name: 'hebrew', font: 'Noto Serif Hebrew', rtl: true, noLatin: true },
  hi: { name: 'hindi', font: 'Noto Serif Devanagari', noLatin: true },
  th: { name: 'thai', font: 'Noto Serif Thai', noLatin: true },
}

// pandoc writes \st, \ul and \hl (soul); on LuaLaTeX lua-ul does this for every script
const LUA_UL = '\\usepackage{luacolor,lua-ul}\n\\newcommand{\\st}[1]{\\strikeThrough{#1}}\n\\newcommand{\\ul}[1]{\\underLine{#1}}\n\\newcommand{\\hl}[1]{\\highLight{#1}}'

export function texLang(code: string): TexLang {
  const base = code.split('-')[0]
  if (base === 'zh') return { code, compiler: 'xelatex', docclass: 'ctexart', classOptions: 'UTF8,a4paper,zihao=-4', preamble: '' }
  if (base === 'ja') return { code, compiler: 'lualatex', docclass: 'ltjsarticle', classOptions: 'a4paper', preamble: '\\usepackage[haranoaji]{luatexja-preset}' }
  if (base === 'ko')
    return { code, compiler: 'lualatex', docclass: 'article', classOptions: '11pt,a4paper', preamble: '\\usepackage{kotex}\n\\setmainhangulfont{UnBatang}\n\\setsanshangulfont{UnDotum}' }
  const b = BABEL[code] ?? BABEL[base] ?? BABEL.en
  const lines = [b.rtl ? '\\usepackage[bidi=basic]{babel}' : '\\usepackage{babel}']
  if (b.noLatin) {
    lines.push(
      `\\babelprovide[import, main, onchar=ids fonts]{${b.name}}`,
      '\\babelprovide[import, onchar=ids fonts]{english}',
      '\\babelfont{rm}[Renderer=HarfBuzz]{Noto Serif}',
      `\\babelfont[${b.name}]{rm}[Renderer=HarfBuzz]{${b.font}}`,
    )
  } else {
    lines.push(`\\babelprovide[import, main]{${b.name}}`)
    if (b.font) lines.push(`\\babelfont{rm}[Renderer=HarfBuzz]{${b.font}}`)
  }
  return { code, compiler: 'lualatex', docclass: 'article', classOptions: '11pt,a4paper', preamble: lines.join('\n') }
}

/** Preamble pieces pandoc's template needs for strike-through and highlight. */
export const strikePackages = (t: TexLang) => (t.compiler === 'lualatex' ? LUA_UL : '')

/**
 * The main language of a Word document: by the script most of its text is in;
 * for Latin script, by the language Word recorded (w:lang), most common first.
 */
export function docxLanguage(text: string, wordLangs: string[]): string {
  const count = (re: RegExp) => (text.match(re) ?? []).length
  const scripts: Array<[string, number]> = [
    ['ja', count(/[\u3040-\u30ff]/g) * 4],
    ['ko', count(/[\uac00-\ud7af]/g)],
    ['zh', count(/[\u4e00-\u9fff]/g)],
    ['ar', count(/[\u0600-\u06ff]/g)],
    ['he', count(/[\u0590-\u05ff]/g)],
    ['hi', count(/[\u0900-\u097f]/g)],
    ['th', count(/[\u0e00-\u0e7f]/g)],
    ['ru', count(/[\u0400-\u04ff]/g)],
    ['el', count(/[\u0370-\u03ff]/g)],
    ['latin', count(/[A-Za-z\u00c0-\u024f]/g) / 3],
  ]
  scripts.sort((a, b) => b[1] - a[1])
  const [top, n] = scripts[0]
  const tags = wordLangs.map((l) => l.trim()).filter(Boolean)
  const tagged = (prefix: string) => tags.find((t) => t.toLowerCase().startsWith(prefix))
  if (!n || top === 'latin') {
    const freq = new Map<string, number>()
    for (const t of tags) if (/^[a-z]{2}/i.test(t) && !/^(zh|ja|ko|ar|he|hi|th|ru|el|fa|uk)/i.test(t)) freq.set(t, (freq.get(t) ?? 0) + 1)
    const best = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
    if (!best) return 'en'
    const [l, r] = best.split('-')
    return r && `${l.toLowerCase()}-${r.toUpperCase()}` === 'pt-BR' ? 'pt-BR' : l.toLowerCase()
  }
  if (top === 'zh') return /zh-(tw|hk|mo|hant)/i.test(tagged('zh') ?? '') ? 'zh-TW' : 'zh-CN'
  if (top === 'ru') return tagged('uk') ? 'uk' : 'ru'
  if (top === 'ar') return tagged('fa') ? 'fa' : 'ar'
  return top
}
