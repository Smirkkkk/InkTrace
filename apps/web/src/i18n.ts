/** Interface language for the web app: pick, load, translate, switch. */
import { LANGS, SOURCE_LANG, bestLang, isRtl, translate, type Catalog } from '@inktrace/i18n'

const loaders = import.meta.glob<Catalog>('../../../packages/i18n/locales/*.json', { import: 'default' })
const KEY = 'inktrace.lang'
let dict: Catalog | null = null
let fallback: Catalog | null = null
export let lang = SOURCE_LANG

async function load(code: string): Promise<Catalog | null> {
  const entry = Object.entries(loaders).find(([path]) => path.endsWith(`/${code}.json`))
  return entry ? await entry[1]() : null
}

export function tr(source: string, ...params: unknown[]): string {
  return translate(source, params, dict, fallback)
}

export async function initI18n() {
  let saved: string | null = null
  try {
    saved = localStorage.getItem(KEY)
  } catch {
    /* private mode */
  }
  lang = saved && LANGS.some((l) => l.code === saved) ? saved : bestLang(navigator.languages?.length ? navigator.languages : [navigator.language])
  if (lang !== SOURCE_LANG) {
    dict = await load(lang)
    if (lang !== 'en') fallback = await load('en')
  }
  document.documentElement.lang = lang
  document.documentElement.dir = isRtl(lang) ? 'rtl' : 'ltr'
  // in the desktop app, its tray menu follows
  ;(window as unknown as { __TAURI__?: { core?: { invoke?: (c: string, a: object) => Promise<unknown> } } }).__TAURI__?.core?.invoke?.('set_lang', { lang }).catch(() => {})
}

export function setLang(code: string) {
  try {
    localStorage.setItem(KEY, code)
  } catch {
    /* private mode */
  }
  location.reload()
}

/** A <select> of every interface language; changing it reloads the page. */
export function langSelect(cls = 'field lang-select'): string {
  return `<select class="${cls}" data-lang aria-label="Language">${LANGS.map((l) => `<option value="${l.code}"${l.code === lang ? ' selected' : ''}>${l.name}${l.name !== l.english ? ' · ' + l.english : ''}</option>`).join('')}</select>`
}

export function bindLangSelect(root: ParentNode) {
  root.querySelectorAll<HTMLSelectElement>('select[data-lang]').forEach((s) => (s.onchange = () => setLang(s.value)))
}
