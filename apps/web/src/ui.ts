/** Small DOM helpers, icons, toasts and modals (no framework). */
import { lang, tr } from './i18n'

export const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const ICONS: Record<string, string> = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/>',
  file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5"/><path d="M5 20h14"/>',
  download: '<path d="M12 4v12M7 11l5 5 5-5"/><path d="M5 20h14"/>',
  share: '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.2 10.9l7.6-3.8M8.2 13.1l7.6 3.8"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v4h4"/><path d="M12 8v4l3 2"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14.2a5 5 0 0 1 5.5 5.8"/>',
  spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  source: '<path d="M4 6h16M4 12h10M4 18h7"/><path d="M17 15l3 3-3 3"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
  locate: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  folder: '<path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  logout: '<path d="M15 4h4v16h-4"/><path d="M10 8l-4 4 4 4M6 12h10"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M15 8l2 2"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>',
  git: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10c0 4-6 3-11.2 7.6"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  chart: '<path d="M4 4v16h16"/><path d="M8 15l3-4 3 2 5-6"/>',
  chartLine: '<path d="M4 4v16h16"/><path d="M7 15l4-5 3 3 5-6"/><circle cx="7" cy="15" r="1.2"/><circle cx="11" cy="10" r="1.2"/><circle cx="14" cy="13" r="1.2"/><circle cx="19" cy="7" r="1.2"/>',
  chartScatter: '<path d="M4 4v16h16"/><circle cx="8" cy="15" r="1.4"/><circle cx="11" cy="11" r="1.4"/><circle cx="14" cy="13" r="1.4"/><circle cx="16" cy="8" r="1.4"/><circle cx="19" cy="10" r="1.4"/>',
  chartBar: '<path d="M4 4v16h16"/><path d="M7 20v-6h3v6M12 20V9h3v11M17 20v-8h3v8"/>',
  chartStack: '<path d="M4 4v16h16"/><path d="M7 20V12h3v8M12 20V7h3v13M17 20v-9h3v9"/><path d="M7 16h3M12 13h3M17 16h3"/>',
  chartArea: '<path d="M4 4v16h16"/><path d="M4 18l5-6 4 3 7-8v13H4z" fill="currentColor" fill-opacity=".25"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M3 3l18 18"/><path d="M10.6 5.1A11 11 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.1 4M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a10 10 0 0 0 4.4-1"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h3"/>',
  code: '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/>',
  down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  chevron: '<path d="M6 9l6 6 6-6"/>',
  chevronLeft: '<path d="M15 6l-6 6 6 6"/>',
  chevronRight: '<path d="M9 6l6 6-6 6"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  check: '<path d="M5 12l5 5L20 7"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  sample: '<path d="M4 5h16v14H4z"/><path d="M8 9h8M8 13h8M8 17h5"/>',
  tex: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/><path d="M9 13l-2 2 2 2M15 13l2 2-2 2"/>',
  book: '<path d="M5 4h10a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h10"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 17l-5-5-8 8"/>',
  folderOpen: '<path d="M3 7a1 1 0 0 1 1-1h5l2 2h8a1 1 0 0 1 1 1v2"/><path d="M3 7v11a1 1 0 0 0 1 1h14l3-8H7l-3 7"/>',
  play: '<path d="M7 5l12 7-12 7z"/>',
  star: '<path d="M12 4l2.4 5 5.6.8-4 3.9.9 5.5L12 16.6 7.1 19.2l.9-5.5-4-3.9 5.6-.8z"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
  pen: '<path d="M3 21c3-1 5-3 6-5"/><path d="M14.5 4.5l5 5L10 19l-6 1 1-6z"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  send: '<path d="M4 12l16-8-6 16-3-7z"/><path d="M11 13l9-9"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13M9 7V4h6v3"/>',
}

export const icon = (name: string) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] ?? ''}</svg>`

export function hueOf(s: string) {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return h % 360
}
// neon palette for people; hot pink is reserved for the agent
const PEOPLE = ['#05d9e8', '#b967ff', '#ff9a3c', '#fee440', '#3bffb0', '#4d9fff', '#ff7edb', '#7df9ff', '#c3ff4d']
export const userColor = (id: string) => PEOPLE[hueOf(id) % PEOPLE.length]
export const AGENT_COLOR = '#ff2a6d'
export const REVERT_COLOR = '#3bffb0'

/**
 * What an avatar shows: the initials of the first and last name ("Xuweiyi Chen" -> XC,
 * "Ana" -> A); for a Chinese, Japanese or Korean name written without spaces, its last
 * two characters (the given name: 李安然 -> 安然).
 */
export function initials(name: string) {
  const s = String(name || '').trim() || '?'
  if (!/\s/.test(s) && /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(s)) return Array.from(s).slice(-2).join('')
  const words = s.split(/\s+/)
  const first = (w: string) => Array.from(w)[0] ?? ''
  return (words.length > 1 ? first(words[0]) + first(words[words.length - 1]) : first(words[0])).toLocaleUpperCase()
}

export function ago(iso: string | number) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso)
  const s = Math.round((t - Date.now()) / 1000)
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
  const a = Math.abs(s)
  if (a < 45) return rtf.format(0, 'second')
  if (a < 3600) return rtf.format(Math.round(s / 60), 'minute')
  if (a < 86400) return rtf.format(Math.round(s / 3600), 'hour')
  if (a < 30 * 86400) return rtf.format(Math.round(s / 86400), 'day')
  return new Date(t).toLocaleDateString(lang)
}

let toastRoot: HTMLElement | null = null
export function toast(message: string, kind: 'info' | 'err' = 'info', ms = 4200) {
  if (!toastRoot) {
    toastRoot = document.createElement('div')
    toastRoot.className = 'toasts'
    toastRoot.setAttribute('role', 'status')
    document.body.appendChild(toastRoot)
  }
  const el = document.createElement('div')
  el.className = 'toast' + (kind === 'err' ? ' err' : '')
  el.textContent = message
  toastRoot.appendChild(el)
  setTimeout(() => el.remove(), ms)
}

const openModals = new Set<() => void>()
/** Close every open dialog. A dialog belongs to the page it was opened on: the router calls this when the page is left. */
export const closeModals = () => [...openModals].forEach((close) => close())

export function modal(title: string, bodyHtml: string, footerHtml = ''): { root: HTMLElement; close: () => void } {
  const scrim = document.createElement('div')
  scrim.className = 'scrim'
  scrim.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <header><h3>${esc(title)}</h3><button class="btn ghost sm" data-close aria-label="${tr('关闭')}">${icon('x')}</button></header>
    <div class="body">${bodyHtml}</div>${footerHtml ? `<footer>${footerHtml}</footer>` : ''}</div>`
  const close = () => {
    scrim.remove()
    document.removeEventListener('keydown', onKey)
    openModals.delete(close)
  }
  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close()
  document.addEventListener('keydown', onKey)
  scrim.addEventListener('click', (e) => {
    if (e.target === scrim || (e.target as HTMLElement).closest('[data-close]')) close()
  })
  document.body.appendChild(scrim)
  openModals.add(close)
  return { root: scrim, close }
}

/**
 * Ask before an action, in the page. window.confirm() is not used: in the desktop
 * app its WebKit view has no confirm panel and answers Cancel at once, without
 * showing anything. Resolves true when the person chooses `action`, false when
 * they cancel, press Escape or click outside. Escape closes only this dialog, not
 * one it was opened from.
 */
export function confirmDialog(question: string, action: string, tone: 'primary' | 'danger' = 'danger'): Promise<boolean> {
  return new Promise((resolve) => {
    const m = modal(action, `<p>${esc(question)}</p>`, `<button class="btn" data-close>${tr('取消')}</button><button class="btn ${tone}" data-ok>${esc(action)}</button>`)
    let answer = false
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      m.close()
    }
    window.addEventListener('keydown', onKey, true)
    const ok = m.root.querySelector<HTMLButtonElement>('[data-ok]')!
    ok.onclick = () => {
      answer = true
      m.close()
    }
    new MutationObserver((_, obs) => {
      if (m.root.isConnected) return
      obs.disconnect()
      window.removeEventListener('keydown', onKey, true)
      resolve(answer)
    }).observe(document.body, { childList: true })
    ok.focus()
  })
}

/** Close any open dropdown menus when clicking elsewhere. */
export function closeMenusOnOutsideClick() {
  document.addEventListener('click', (e) => {
    for (const m of document.querySelectorAll<HTMLElement>('.menu[data-open]')) {
      if (!m.parentElement?.contains(e.target as Node)) {
        m.removeAttribute('data-open')
        m.hidden = true
      }
    }
  })
}

export function toggleMenu(menu: HTMLElement) {
  const open = menu.hidden
  for (const m of document.querySelectorAll<HTMLElement>('.menu[data-open]')) {
    m.hidden = true
    m.removeAttribute('data-open')
  }
  menu.hidden = !open
  if (open) menu.setAttribute('data-open', '')
}
