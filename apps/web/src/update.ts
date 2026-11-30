/**
 * A page left open keeps running the code it loaded (the desktop app often stays open for days).
 * When the server has a newer InkTrace, say so and offer a reload. "Newer" means the server's
 * index.html now names another entry script than the one this page runs. In development Vite
 * serves /src/main.ts, so there is nothing to compare.
 */
import { tr } from './i18n'
import { icon } from './ui'

const ENTRY = /<script[^>]*\stype="module"[^>]*\ssrc="([^"]+)"/
const EVERY_MS = 10 * 60_000

export function watchForUpdates() {
  const mine = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute('src') ?? ''
  if (!mine.startsWith('/assets/')) return
  let last = Date.now()
  let offered = ''
  const check = async () => {
    // when someone is looking, and at most once a minute
    if (document.hidden || Date.now() - last < 60_000) return
    last = Date.now()
    try {
      const html = await (await fetch('/', { cache: 'no-store' })).text()
      const now = ENTRY.exec(html)?.[1]
      if (now?.startsWith('/assets/') && now !== mine && now !== offered) {
        offered = now
        offer()
      }
    } catch {
      /* offline: the next check will see */
    }
  }
  setInterval(check, EVERY_MS)
  document.addEventListener('visibilitychange', check)
  window.addEventListener('focus', check)
}

function offer() {
  document.querySelector('.update-bar')?.remove()
  const bar = document.createElement('div')
  bar.className = 'toast update-bar'
  bar.setAttribute('role', 'status')
  bar.innerHTML = `<span>${tr('InkTrace 有新版本了')}</span>
    <button type="button" class="btn primary sm" data-reload>${icon('refresh')}<span>${tr('刷新')}</span></button>
    <button type="button" class="btn ghost sm" data-close aria-label="${tr('关闭')}" title="${tr('关闭')}">${icon('x')}</button>`
  bar.querySelector('[data-reload]')!.addEventListener('click', () => location.reload())
  bar.querySelector('[data-close]')!.addEventListener('click', () => bar.remove())
  document.body.appendChild(bar)
}
