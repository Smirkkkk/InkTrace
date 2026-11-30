#!/usr/bin/env node
/**
 * The app's own page (frontend/index.html and start.ts) into frontend-dist/,
 * with strings.json: for every interface language, the translations of the
 * messages that frontend/*.ts uses (tr('…')), taken from packages/i18n/locales.
 * The tray menu reads the same file.
 */
import { build } from 'esbuild'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const front = path.join(root, 'frontend')
const out = path.join(root, 'frontend-dist')
const locales = path.join(root, '../../packages/i18n/locales')
mkdirSync(out, { recursive: true })

const keys = new Set()
for (const f of readdirSync(front).filter((f) => f.endsWith('.ts')))
  for (const m of readFileSync(path.join(front, f), 'utf8').matchAll(/\btr\('((?:[^'\\]|\\.)*)'/g)) keys.add(m[1])
const strings = {}
for (const f of readdirSync(locales).filter((f) => f.endsWith('.json'))) {
  const cat = JSON.parse(readFileSync(path.join(locales, f), 'utf8'))
  const lang = f.replace(/\.json$/, '')
  strings[lang] = Object.fromEntries([...keys].map((k) => [k, cat[k] ?? k]))
}
const missing = [...keys].filter((k) => !JSON.parse(readFileSync(path.join(locales, 'en.json'), 'utf8'))[k])
if (missing.length) console.warn(`[frontend] not translated yet: ${missing.join(' | ')}`)
writeFileSync(path.join(out, 'strings.json'), JSON.stringify(strings))
copyFileSync(path.join(front, 'index.html'), path.join(out, 'index.html'))
await build({ entryPoints: [path.join(front, 'start.ts')], bundle: true, format: 'iife', target: 'es2020', outfile: path.join(out, 'start.js'), logLevel: 'warning' })
console.log(`[frontend] ${keys.size} messages in ${Object.keys(strings).length} languages`)
