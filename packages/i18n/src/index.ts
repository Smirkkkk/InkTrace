/**
 * Interface languages. Messages are keyed by their Chinese source text
 * (gettext style), with {0}, {1}, ... for values. Each language is one JSON
 * file in ../locales mapping source -> translation; a missing entry falls
 * back to English, then to the source. Adding a language = adding a file and
 * a line below.
 */

export interface Lang {
  code: string
  /** the language's name in itself */
  name: string
  /** English name, for people who cannot read the script */
  english: string
  rtl?: boolean
}

export const SOURCE_LANG = 'zh-CN'

export const LANGS: Lang[] = [
  { code: 'zh-CN', name: '简体中文', english: 'Chinese (Simplified)' },
  { code: 'zh-TW', name: '繁體中文', english: 'Chinese (Traditional)' },
  { code: 'en', name: 'English', english: 'English' },
  { code: 'ja', name: '日本語', english: 'Japanese' },
  { code: 'ko', name: '한국어', english: 'Korean' },
  { code: 'es', name: 'Español', english: 'Spanish' },
  { code: 'fr', name: 'Français', english: 'French' },
  { code: 'de', name: 'Deutsch', english: 'German' },
  { code: 'it', name: 'Italiano', english: 'Italian' },
  { code: 'pt-BR', name: 'Português (Brasil)', english: 'Portuguese (Brazil)' },
  { code: 'ru', name: 'Русский', english: 'Russian' },
  { code: 'ar', name: 'العربية', english: 'Arabic', rtl: true },
  { code: 'hi', name: 'हिन्दी', english: 'Hindi' },
  { code: 'id', name: 'Bahasa Indonesia', english: 'Indonesian' },
  { code: 'vi', name: 'Tiếng Việt', english: 'Vietnamese' },
  { code: 'th', name: 'ไทย', english: 'Thai' },
  { code: 'tr', name: 'Türkçe', english: 'Turkish' },
]

export type Catalog = Record<string, string>

/** A message to show in the reader's language: source text plus values. */
export interface Msg {
  key: string
  /** values; a value may itself be a message, translated in the same language */
  params: Array<string | Msg>
}

export function format(text: string, params: ReadonlyArray<unknown>): string {
  return params.length ? text.replace(/\{(\d+)\}/g, (m, i) => (Number(i) < params.length ? String(params[Number(i)]) : m)) : text
}

/** Best supported language for a list of preferences (navigator.languages, Accept-Language). */
export function bestLang(prefs: ReadonlyArray<string>): string {
  const codes = LANGS.map((l) => l.code)
  for (const raw of prefs) {
    const p = raw.trim().replace('_', '-')
    if (!p) continue
    const exact = codes.find((c) => c.toLowerCase() === p.toLowerCase())
    if (exact) return exact
    const lower = p.toLowerCase()
    if (lower.startsWith('zh')) return /tw|hk|mo|hant/.test(lower) ? 'zh-TW' : 'zh-CN'
    if (lower.startsWith('pt')) return 'pt-BR'
    const base = codes.find((c) => c.split('-')[0] === lower.split('-')[0])
    if (base) return base
  }
  return 'en'
}

/** Parse an Accept-Language header into an ordered list. */
export function parseAcceptLanguage(h: string | undefined | null): string[] {
  return String(h ?? '')
    .split(',')
    .map((part) => {
      const [tag, q] = part.trim().split(';q=')
      return { tag, q: q === undefined ? 1 : Number(q) }
    })
    .filter((x) => x.tag && x.tag !== '*')
    .sort((a, b) => b.q - a.q)
    .map((x) => x.tag)
}

export function isRtl(code: string): boolean {
  return !!LANGS.find((l) => l.code === code)?.rtl
}

const isMsg = (v: unknown): v is Msg => !!v && typeof v === 'object' && typeof (v as Msg).key === 'string' && Array.isArray((v as Msg).params)

/** Look a message up in a catalog with an English fallback catalog; nested messages are translated too. */
export function translate(key: string, params: ReadonlyArray<unknown>, dict: Catalog | null, fallback: Catalog | null): string {
  const values = params.map((p) => (isMsg(p) ? translate(p.key, p.params, dict, fallback) : p))
  return format((dict && dict[key]) || (fallback && fallback[key]) || key, values)
}
