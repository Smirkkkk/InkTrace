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
  // back from signing in on GitHub (?github=connected|denied|failed), and what to open next
  const q = new URLSearchParams(location.search)
  const ghResult = q.get('github')
  const next = q.get('next')
  if (ghResult || next) {
    q.delete('github')
    q.delete('next')
    const rest = q.toString()
    history.replaceState(null, '', location.pathname + (rest ? '?' + rest : ''))
  }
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
    if (ghResult) await afterGithub(ghResult, next)
  } catch (err) {
    app.innerHTML = `<div class="canvas-msg"><div><h3>${tr('出错了')}</h3><p>${esc(err instanceof Error ? err.message : err)}</p><p><a href="/">${tr('回到项目列表')}</a></p></div></div>`
  }
}

async function afterGithub(result: string, next: string | null) {
  const { api } = await import('./api')
  const { toast } = await import('./ui')
  if (result !== 'connected') return toast(result === 'denied' ? tr('你在 GitHub 上取消了授权') : tr('没能连上 GitHub，请再试一次'), 'err', 8000)
  const me = await api<{ github: { login: string } | null }>('/v1/me/github').catch(() => null)
  if (me?.github) toast(tr('已连接 GitHub：{0}', me.github.login))
  if (next === 'github-import') (await import('./github')).githubImportDialog((id) => go(`/project/${id}`))
  if (next === 'github') document.querySelector<HTMLButtonElement>('#gh-btn')?.click()
}

addEventListener('popstate', route)
closeMenusOnOutsideClick()
route()
