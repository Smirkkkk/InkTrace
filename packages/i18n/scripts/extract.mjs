#!/usr/bin/env node
/**
 * Message catalog tool.
 *
 *   node packages/i18n/scripts/extract.mjs            write locales/zh-CN.json from the sources
 *   node packages/i18n/scripts/extract.mjs --check    also check every other catalog
 *   node packages/i18n/scripts/extract.mjs --refs F   write key -> [file:line] (context for translators)
 *   node packages/i18n/scripts/extract.mjs --lint     list Chinese string literals that are not translated
 *
 * Messages are the Chinese source text: `tr('…')` in the web app and `L('…')` in
 * the server. A catalog maps each source text to its translation; `{0}`, `{1}` …
 * are parameters and must survive translation.
 */
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '../../..')
const ts = createRequire(join(root, 'package.json'))('typescript')
const LOCALES = join(here, '../locales')
const SOURCES = [
  { dir: 'apps/web/src', fn: 'tr' },
  { dir: 'services/server/src', fn: 'L' },
  // the desktop app's own page and tray menu
  { dir: 'apps/desktop/frontend', fn: 'tr' },
]
const CJK = /[぀-ヿ㐀-鿿＀-￯]/

const args = process.argv.slice(2)
const walk = (d) =>
  readdirSync(d).flatMap((n) => {
    const p = join(d, n)
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []
  })

const refs = new Map() // key -> [file:line]
const loose = [] // untranslated Chinese literals
const dynamic = [] // tr(x) with a non-literal key
for (const { dir, fn } of SOURCES) {
  for (const file of walk(join(root, dir))) {
    const text = readFileSync(file, 'utf8')
    const keywordsFile = text.includes('@i18n-keywords') // words people type, in every language: not interface text
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const rel = relative(root, file)
    const at = (n) => `${rel}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`
    const visit = (n, inMsg) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === fn) {
        const a = n.arguments[0]
        if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) {
          if (!refs.has(a.text)) refs.set(a.text, [])
          refs.get(a.text).push(at(n))
        } else if (a) dynamic.push(at(n))
        n.arguments.slice(1).forEach((c) => visit(c, false))
        return
      }
      if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && CJK.test(n.text) && !inMsg && !keywordsFile) {
        const parent = n.parent
        // object keys, imports and regexes for matching user input are not UI text
        const skip = (parent && ts.isPropertyAssignment(parent) && parent.name === n) || (parent && ts.isImportDeclaration(parent))
        if (!skip) loose.push(`${at(n)}  ${JSON.stringify(n.text.slice(0, 60))}`)
      }
      ts.forEachChild(n, (c) => visit(c, inMsg))
    }
    visit(sf, false)
  }
}

const keys = [...refs.keys()].sort()
const source = Object.fromEntries(keys.map((k) => [k, k]))
writeFileSync(join(LOCALES, 'zh-CN.json'), JSON.stringify(source, null, 1) + '\n')
console.log(`${keys.length} messages -> locales/zh-CN.json`)
if (dynamic.length) console.log(`non-literal message keys (cannot be extracted):\n  ${dynamic.join('\n  ')}`)

const iRefs = args.indexOf('--refs')
if (iRefs >= 0) writeFileSync(args[iRefs + 1], JSON.stringify(Object.fromEntries(keys.map((k) => [k, refs.get(k)])), null, 1) + '\n')

if (args.includes('--lint')) console.log(`Chinese literals outside ${SOURCES.map((s) => s.fn + '()').join('/')}: ${loose.length}\n  ${loose.join('\n  ')}`)

if (args.includes('--check')) {
  const params = (s) => [...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort().join(',')
  let bad = 0
  for (const f of readdirSync(LOCALES).filter((f) => f.endsWith('.json') && f !== 'zh-CN.json')) {
    const cat = JSON.parse(readFileSync(join(LOCALES, f), 'utf8'))
    const missing = keys.filter((k) => typeof cat[k] !== 'string' || !cat[k].trim())
    const extra = Object.keys(cat).filter((k) => !(k in source))
    const wrongParams = keys.filter((k) => typeof cat[k] === 'string' && params(cat[k]) !== params(k))
    const html = keys.filter((k) => typeof cat[k] === 'string' && /<\/?[a-z]/i.test(cat[k]) !== /<\/?[a-z]/i.test(k))
    const problems = missing.length + wrongParams.length + html.length
    bad += problems
    console.log(`${f.padEnd(11)} ${problems ? 'FAIL' : 'ok  '}  missing ${missing.length}, extra ${extra.length}, params ${wrongParams.length}, markup ${html.length}`)
    for (const k of [...wrongParams, ...html].slice(0, 8)) console.log(`    ${JSON.stringify(k)} -> ${JSON.stringify(cat[k])}`)
    for (const k of missing.slice(0, 5)) console.log(`    missing ${JSON.stringify(k)}`)
  }
  if (!existsSync(join(LOCALES, 'en.json'))) console.log('en.json is missing: English is the fallback for every other language')
  process.exit(bad ? 1 : 0)
}
