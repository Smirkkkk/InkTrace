/**
 * The desktop app's own page: it opens the InkTrace server (inktrace.org unless
 * changed), and says so when it cannot reach it, with a field to change the
 * address. Its words come from the interface catalogs (see build-frontend.mjs).
 */
declare global {
  interface Window {
    __TAURI__: { core: { invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> } }
  }
}
const invoke = window.__TAURI__.core.invoke
// every language's words for this page and the tray, made by scripts/build-frontend.mjs
let catalogs: Record<string, Record<string, string>> = {}

let lang = 'en'
/** a message in the interface language; {0}, {1} … are filled in */
export function tr(source: string, ...params: unknown[]) {
  const s = catalogs[lang]?.[source] ?? catalogs.en?.[source] ?? source
  return s.replace(/\{(\d+)\}/g, (_, i) => String(params[Number(i)] ?? ''))
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

async function open() {
  if (!Object.keys(catalogs).length) catalogs = await fetch('strings.json').then((r) => r.json()).catch(() => ({}))
  const s = await invoke<{ server: string; lang: string }>('settings')
  lang = s.lang
  document.documentElement.lang = lang
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr'
  $('server-label').textContent = tr('服务器地址')
  $('go').textContent = tr('使用这个地址')
  $('retry').textContent = tr('重新连接')
  $<HTMLInputElement>('server').value = s.server
  const host = new URL(s.server).host
  $('wait-text').textContent = tr('正在连接 {0}…', host)
  $('wait').hidden = false
  $('fail').hidden = true
  $('form').hidden = true
  // from the tray's "change server": the address field, and a way back
  if (new URLSearchParams(location.search).has('change')) {
    $('wait').hidden = true
    $('fail-title').textContent = tr('更换服务器')
    $('fail-text').textContent = tr('自己搭了 InkTrace 服务器的话，填它的地址。')
    $('fail').hidden = false
    $('form').hidden = false
    $('retry').hidden = true
    $('cancel').hidden = false
    $('cancel').textContent = tr('取消')
    $<HTMLInputElement>('server').select()
    return
  }
  try {
    // any answer at all (no-cors) means the server is there
    await fetch(s.server.replace(/\/+$/, '') + '/healthz', { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(12_000) })
    location.replace(s.server)
  } catch {
    $('wait').hidden = true
    $('fail-title').textContent = tr('连不上 {0}', host)
    $('fail-text').textContent = tr('检查网络，或换一个服务器地址。')
    $('fail').hidden = false
    $('form').hidden = false
  }
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const v = $<HTMLInputElement>('server').value.trim()
  try {
    await invoke('set_server', { server: v })
  } catch (err) {
    $('fail-text').textContent = String(err)
    return
  }
  location.replace('index.html')
})
$('retry').addEventListener('click', () => open())
$('cancel').addEventListener('click', () => location.replace('index.html'))
open()
