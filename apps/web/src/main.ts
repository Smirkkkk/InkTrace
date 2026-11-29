import './styles.css'
import { auth } from './api'
import { closeMenusOnOutsideClick, esc } from './ui'
import { renderLogin } from './pages/login'
import { renderProjects } from './pages/projects'
import { renderWorkspace } from './pages/workspace'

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
  if (!auth.token) return renderLogin(app, () => go(location.pathname === '/' ? '/' : location.pathname + location.search))
  const m = /^\/project\/([^/]+)$/.exec(location.pathname)
  try {
    if (m) {
      document.title = 'InkTrace'
      cleanup = await renderWorkspace(app, decodeURIComponent(m[1]), new URLSearchParams(location.search).get('doc'), go)
    } else {
      document.title = '项目 · InkTrace'
      await renderProjects(app, go)
    }
  } catch (err) {
    app.innerHTML = `<div class="canvas-msg"><div><h3>出错了</h3><p>${esc(err instanceof Error ? err.message : err)}</p><p><a href="/">回到项目列表</a></p></div></div>`
  }
}

addEventListener('popstate', route)
closeMenusOnOutsideClick()
route()
