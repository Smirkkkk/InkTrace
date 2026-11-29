/**
 * Server-side messages in the reader's language. L('源文 {0}', x) builds a
 * message; it prints as the Chinese source in logs, and is rendered per
 * request (lang query, x-inktrace-lang header, Accept-Language) in replies.
 */
import { existsSync, readFileSync } from 'node:fs'
import type http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { LANGS, SOURCE_LANG, bestLang, format, parseAcceptLanguage, translate, type Catalog, type Msg } from '@inktrace/i18n'

const localesDir = path.join(path.dirname(createRequire(import.meta.url).resolve('@inktrace/i18n/package.json')), 'locales')
const catalogs = new Map<string, Catalog | null>()
function catalog(code: string): Catalog | null {
  if (!catalogs.has(code)) {
    const file = path.join(localesDir, code + '.json')
    catalogs.set(code, existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Catalog) : null)
  }
  return catalogs.get(code)!
}

export class LocalMsg implements Msg {
  readonly params: Array<string | Msg>
  constructor(
    readonly key: string,
    params: unknown[],
  ) {
    this.params = params.map((p) => (p instanceof LocalMsg ? p : String(p)))
  }
  toString(): string {
    return format(this.key, this.params.map((p) => String(p)))
  }
  toJSON(): Msg {
    return { key: this.key, params: this.params.map((p) => (p instanceof LocalMsg ? p.toJSON() : p)) }
  }
}

/** An error whose message should reach the user in their language. */
export class MsgError extends Error {
  constructor(readonly msg: LocalMsg) {
    super(msg.toString())
  }
}

export const L = (key: string, ...params: unknown[]) => new LocalMsg(key, params)

/** Render a message (or a stored {key, params}) in a language. */
export function render(m: Msg | string, lang: string): string {
  if (typeof m === 'string') return lang === SOURCE_LANG ? m : translate(m, [], catalog(lang), lang === 'en' ? null : catalog('en'))
  if (lang === SOURCE_LANG) return translate(m.key, m.params, null, null)
  return translate(m.key, m.params, catalog(lang), lang === 'en' ? null : catalog('en'))
}

export function requestLang(req: http.IncomingMessage, query?: URLSearchParams): string {
  const explicit = query?.get('lang') || (req.headers['x-inktrace-lang'] as string | undefined)
  if (explicit && LANGS.some((l) => l.code === explicit)) return explicit
  return bestLang(parseAcceptLanguage(req.headers['accept-language'] as string | undefined))
}
