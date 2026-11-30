import './styles.css'
import './install'
import { initI18n, tr } from './i18n'

// load the interface language first: page modules build translated constants when they load
await initI18n()
const [{ auth }, { closeMenusOnOutsideClick, esc }, { renderLogin }, { renderProjects }, { renderWorkspace }] = await Promise.all([
  import('./api'),
  import('./ui'),
  import('./pages/login'),
  import('./pages/projects'),
  import('./pages/workspace'),
])
const { renderJoin } = await import('./share')

const app = document.getElementById('app')!
let cleanup: (() => void) | null = null

function go(path: string) {
  if (path !== location.pathname + location.search) history.pushState(null, '', path)
  route()
}

async function route() {
  cleanup?.()
  cleanup = null
  app.className = ''
  const join = /^\/join\/([\w-]+)$/.exec(location.pathname)
  // a sign-up link from the server's admin: /?code=ABCDE-FGHJK
  const code = location.pathname === '/' ? new URLSearchParams(location.search).get('code') : null
  if (!auth.token) return renderLogin(app, () => go(location.pathname === '/' ? '/' : location.pathname + location.search), join ? tr('登录或注册后即可加入项目。') : '', code ? 'register' : 'login', join ? join[1] : null, code)
  if (code) history.replaceState(null, '', '/')
  const m = /^\/project\/([^/]+)$/.exec(location.pathname)
  try {
    if (join) {
      document.title = tr('加入项目 · InkTrace')
      await renderJoin(app, join[1], go)
    } else if (m) {
      document.title = 'InkTrace'
      cleanup = await renderWorkspace(app, decodeURIComponent(m[1]), new URLSearchParams(location.search).get('doc'), go)
    } else {
      document.title = tr('项目 · InkTrace')
      await renderProjects(app, go)
    }
  } catch (err) {
    app.innerHTML = `<div class="canvas-msg"><div><h3>${tr('出错了')}</h3><p>${esc(err instanceof Error ? err.message : err)}</p><p><a href="/">${tr('回到项目列表')}</a></p></div></div>`
  }
}

addEventListener('popstate', route)
closeMenusOnOutsideClick()
route()
