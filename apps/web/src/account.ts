/** Account menu: who you are, face enrollment, password, logout. */
import { installApp, installedApp } from './install'
import { myModelsDialog } from './mymodels'
import { codesDialog } from './codes'
import { api, auth, ApiError } from './api'
import { captureFace } from './camera'
import { ago, esc, icon, initials, modal, toast, toggleMenu, userColor } from './ui'
import { bindLangSelect, langSelect, tr } from './i18n'

export interface Me {
  id: string
  name: string
  login: string | null
  email: string | null
  face_enrolled: boolean
  face_enrolled_at: string | null
  /** may manage the server's sign-up codes */
  admin?: boolean
}

let cached: Me | null = null
export async function loadMe(force = false): Promise<Me> {
  if (!cached || force) cached = await api<Me>('/v1/me')
  return cached
}

export const FACE_CONSENT =
  tr('人脸照片只用于确认签字、盖章的是你本人：登记时保存一张参考照片，每次签署再拍一张做比对。照片作为签署证据保存在服务器上，只有你本人和项目所有者可以查看，不会用于其他用途。')

/** Enrol (or re-enrol) the user's face. Resolves true when done. */
export async function enrollFace(): Promise<boolean> {
  const agreed = await new Promise<boolean>((resolve) => {
    const m = modal(
      tr('登记本人人脸'),
      `<p>${tr('签字和盖章必须由本人完成。登记一次本人人脸后，每次签署都会拍照和登记的人脸比对，比对通过才能签。')}</p>
       <p class="muted small">${esc(FACE_CONSENT)}</p>
       <label class="sig-check"><input type="checkbox" data-agree>  ${tr('我同意以上用途，登记我本人的人脸')}</label>`,
      `<button class="btn" data-close>${tr('取消')}</button><button class="btn primary" data-go disabled>${icon('camera')}${tr('打开摄像头')}</button>`,
    )
    const box = m.root.querySelector<HTMLInputElement>('[data-agree]')!
    const go = m.root.querySelector<HTMLButtonElement>('[data-go]')!
    box.onchange = () => (go.disabled = !box.checked)
    let answered = false
    go.onclick = () => {
      answered = true
      m.close()
      resolve(true)
    }
    new MutationObserver((_, obs) => {
      if (!m.root.isConnected) {
        obs.disconnect()
        if (!answered) resolve(false)
      }
    }).observe(document.body, { childList: true })
  })
  if (!agreed) return false
  for (;;) {
    const photo = await captureFace({ title: tr('登记本人人脸'), note: tr('正对摄像头，摘下口罩和墨镜。这张照片会作为你的参考照片。'), confirm: tr('登记') })
    if (!photo) return false
    try {
      await api('/v1/me/face', { photo, consent: true })
      await loadMe(true)
      toast(tr('已登记本人人脸。之后每次签字、盖章都会刷脸比对。'))
      return true
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err', 7000)
      if (!(err instanceof ApiError) || err.status !== 422) return false
    }
  }
}

function passwordDialog() {
  const m = modal(
    tr('修改密码'),
    `<div><label class="lbl">${tr('原密码')}</label><input class="field" type="password" data-old autocomplete="current-password"></div>
     <div><label class="lbl">${tr('新密码（至少 8 位，包含字母和数字）')}</label><input class="field" type="password" data-new autocomplete="new-password"></div>
     <p class="muted small" data-err style="margin:0"></p>`,
    `<button class="btn" data-close>${tr('取消')}</button><button class="btn primary" data-save>${tr('保存')}</button>`,
  )
  m.root.querySelector<HTMLButtonElement>('[data-save]')!.onclick = async () => {
    try {
      await api('/v1/me/password', { old: m.root.querySelector<HTMLInputElement>('[data-old]')!.value, password: m.root.querySelector<HTMLInputElement>('[data-new]')!.value })
      m.close()
      toast(tr('密码已修改'))
    } catch (err) {
      m.root.querySelector('[data-err]')!.textContent = err instanceof ApiError ? err.message : String(err)
    }
  }
}

export async function logout(go: (p: string) => void) {
  await api('/v1/auth/logout', {}).catch(() => {})
  auth.clear()
  cached = null
  go('/')
}

/** An avatar button that opens the account menu; mount it anywhere. */
export function accountButton(host: HTMLElement, go: (p: string) => void, opts: { compact?: boolean } = {}) {
  const me = auth.user!
  host.classList.add('dd', 'acct')
  host.innerHTML = `<button class="acct-btn" type="button" title="${tr('账户')}">${`<span class="avatar" style="--c:${userColor(me.id)}">${esc(initials(me.name))}</span>`}${opts.compact ? '' : `<span class="acct-name">${esc(me.name)}</span>`}</button><div class="menu acct-menu" hidden></div>`
  const menu = host.querySelector<HTMLElement>('.acct-menu')!
  const paint = (m: Me | null) => {
    menu.innerHTML = `
      <div class="acct-head"><strong>${esc(m?.name ?? me.name)}</strong><span class="muted small">${esc(m?.login ? '@' + m.login : '')}${m?.email ? ' · ' + esc(m.email) : ''}</span></div>
      <div class="m-sep"></div>
      <button data-a="face">${icon('camera')}<span><span class="m-t">${m?.face_enrolled ? tr('重新登记人脸') : tr('登记本人人脸')}</span><span class="m-d">${m?.face_enrolled ? `${tr('已登记 · {0}', esc(ago(m.face_enrolled_at!)))}` : tr('签字、盖章前必须登记')}</span></span></button>
      <div class="acct-lang">${icon('globe')}${langSelect('field lang-select sm')}</div>
      <button data-a="models">${icon('key')}<span><span class="m-t">${tr('我的连接')}</span><span class="m-d">${tr('agent 用的模型和 key，以及 GitHub')}</span></span></button>
      ${m?.admin ? `<button data-a="codes">${icon('send')}<span><span class="m-t">${tr('注册邀请码')}</span><span class="m-d">${tr('让别人注册这台服务器')}</span></span></button>` : ''}
      <button data-a="password">${icon('lock')}<span><span class="m-t">${tr('修改密码')}</span></span></button>
      ${installedApp() ? '' : `<button data-a="install">${icon('download')}<span><span class="m-t">${tr('安装为桌面应用')}</span><span class="m-d">${tr('单独的窗口和图标，像普通软件一样从程序坞或开始菜单打开')}</span></span></button>`}
      <div class="m-sep"></div>
      <button data-a="logout">${icon('logout')}<span><span class="m-t">${tr('退出登录')}</span></span></button>`
  }
  paint(cached)
  const bind = () => bindLangSelect(menu)
  bind()
  host.querySelector<HTMLButtonElement>('.acct-btn')!.onclick = async (e) => {
    e.stopPropagation()
    toggleMenu(menu)
    paint(await loadMe(true).catch(() => cached))
    bind()
  }
  menu.addEventListener('click', async (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a
    if (!a) return
    menu.hidden = true
    if (a === 'face') await enrollFace()
    if (a === 'password') passwordDialog()
    if (a === 'models') myModelsDialog()
    if (a === 'codes') codesDialog()
    if (a === 'install') {
      const r = await installApp()
      if (r === 'manual') toast(tr('这个浏览器不能直接安装：Chrome 或 Edge 里点地址栏右侧的“安装”图标；Safari 里选“文件 → 添加到程序坞”。'), 'info', 9000)
      else if (r === 'accepted') toast(tr('已安装。以后可以从程序坞或开始菜单直接打开 InkTrace。'))
    }
    if (a === 'logout') await logout(go)
  })
}
