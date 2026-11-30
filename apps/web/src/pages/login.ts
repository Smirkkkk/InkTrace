import { api, auth, ApiError } from '../api'
import { esc, icon } from '../ui'
import { bindLangSelect, langSelect, tr } from '../i18n'

type Mode = 'login' | 'register'

/** `invite`: a project's invite link was opened; `code`: a sign-up link with the code in it */
export function renderLogin(app: HTMLElement, done: () => void, message = '', mode: Mode = 'login', invite: string | null = null, code: string | null = null) {
  app.innerHTML = `
  <div class="login-wrap">
    <section class="login-art">
      <a class="brand" href="/"><span class="brand-mark">I</span>InkTrace</a>
      <div>
        <h1>${tr('人和 agent，')}<br>${tr('在同一份 LaTeX 里协作。')}</h1>
        <p>${tr('云端源稿是 LaTeX：多人实时编辑、在线编译成 PDF；Word 文件可以导入，也能随时导出回 Word。agent 的每一处修改都记在指派它的人名下；合同和标书的每个签名、每个章都由本人刷脸确认，精确到秒，可以追溯。')}</p>
        <div class="redline-demo" aria-hidden="true">
          ${tr('我们提出一种基于操作回执的{0}{1}{2}{3}，使每一处修改都能定位到作者与任务。', `<del>${tr('方法')}</del>`, `<ins>${tr('分析')}</ins>`, `<span class="h">${tr('统一')}</span>`, `<ins>${tr('框架')}</ins>`)}
          <span class="tag">${tr('粉色：agent（作者A 指派）· 把“方法”替换为“分析框架”　青色：作者B')}</span>
        </div>
      </div>
      <p class="small">${tr('AGPL-3.0 开源 · M1 开发版')}</p>
    </section>
    <section class="login-form">
      <div class="login-lang">${icon('globe')}${langSelect()}</div>
      <form id="auth" novalidate>
        <div class="seg auth-tabs" role="tablist">
          <button type="button" role="tab" data-mode="login" aria-pressed="${mode === 'login'}">${tr('登录')}</button>
          <button type="button" role="tab" data-mode="register" aria-pressed="${mode === 'register'}">${tr('注册')}</button>
        </div>
        <h2>${mode === 'login' ? tr('登录 InkTrace') : tr('创建账户')}</h2>
        <p class="muted small">${mode === 'login' ? tr('用用户名或邮箱登录。') : tr('请用真实姓名：签字、盖章和修改记录都会显示它。')}</p>
        ${mode === 'register'
            ? `${invite ? '' : `<div class="code-field"${code ? '' : ' hidden'}><label class="lbl" for="code">${tr('邀请码')}</label>
               <input class="field mono" id="code" maxlength="20" placeholder="ABCDE-FGHJK" spellcheck="false" autocapitalize="characters" autocomplete="off" value="${esc(code ?? '')}"></div>`}
               <label class="lbl" for="name">${tr('真实姓名')}</label>
               <input class="field" id="name" autocomplete="name" maxlength="40" required placeholder="${tr('例如：李安')}">
               <label class="lbl" for="login">${tr('用户名')}</label>
               <input class="field" id="login" autocomplete="username" maxlength="32" required placeholder="${tr('小写字母、数字，3 到 32 位')}" spellcheck="false" autocapitalize="off">
               <label class="lbl" for="email">${tr('邮箱（可选，可用来登录）')}</label>
               <input class="field" id="email" type="email" autocomplete="email" maxlength="200" placeholder="name@example.com">
               <label class="lbl" for="password">${tr('密码')}</label>
               <input class="field" id="password" type="password" autocomplete="new-password" required placeholder="${tr('至少 8 位，包含字母和数字')}">
               <label class="lbl" for="password2">${tr('再输一次密码')}</label>
               <input class="field" id="password2" type="password" autocomplete="new-password" required>`
            : `<label class="lbl" for="login">${tr('用户名或邮箱')}</label>
               <input class="field" id="login" autocomplete="username" required spellcheck="false" autocapitalize="off">
               <label class="lbl" for="password">${tr('密码')}</label>
               <input class="field" id="password" type="password" autocomplete="current-password" required>`}
        <button class="btn primary" type="submit">${icon(mode === 'login' ? 'user' : 'plus')}${mode === 'login' ? tr('登录') : tr('注册并登录')}</button>
        <p class="auth-err" role="alert">${esc(message)}</p>
        <p class="muted small auth-foot">${icon('lock')}${tr('密码经过加盐哈希保存；连续输错 5 次会锁定 15 分钟。')}</p>
      </form>
    </section>
  </div>`
  bindLangSelect(app)
  const $ = <T extends HTMLElement = HTMLInputElement>(s: string) => app.querySelector<T>(s)
  const val0 = (id: string) => $(id)?.value ?? ''
  app.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => (b.onclick = () => renderLogin(app, done, '', b.dataset.mode as Mode, invite, code)))
  // invite-only servers: sign-up with a code from the admin or through a project's invite link (the very first account excepted)
  api<{ registration: string; first: boolean }>('/v1/auth/config')
    .then((c) => {
      if (c.registration === 'open' || c.first || invite) return
      const foot = app.querySelector<HTMLElement>('.auth-foot')
      if (c.registration === 'closed') {
        app.querySelector<HTMLElement>('[data-mode="register"]')?.remove()
        if (mode === 'register') return renderLogin(app, done, message, 'login', invite)
        return foot?.insertAdjacentHTML('beforebegin', `<p class="muted small">${tr('这台服务器不开放注册，请联系管理员。')}</p>`)
      }
      app.querySelector<HTMLElement>('.code-field')?.removeAttribute('hidden')
      if (mode === 'register' && !code && document.activeElement === $('#name') && !val0('#name')) $('#code')?.focus()
      foot?.insertAdjacentHTML('beforebegin', `<p class="muted small">${tr('这台服务器只接受受邀注册：请填写邀请码，或打开项目所有者发给你的邀请链接。')}</p>`)
    })
    .catch(() => {})
  $('#' + (mode === 'register' ? 'name' : 'login'))!.focus()
  const form = $<HTMLFormElement>('#auth')!
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const err = $<HTMLElement>('.auth-err')!
    const btn = form.querySelector<HTMLButtonElement>('button[type=submit]')!
    const val = (id: string) => $(id)?.value ?? ''
    try {
      if (mode === 'register' && val('#password') !== val('#password2')) throw new ApiError(400, tr('两次输入的密码不一样'))
      btn.disabled = true
      const r =
        mode === 'login'
          ? await api('/v1/auth/login', { login: val('#login').trim(), password: val('#password') })
          : await api('/v1/auth/register', { name: val('#name').trim(), login: val('#login').trim(), email: val('#email').trim(), password: val('#password'), ...(invite ? { invite } : val('#code').trim() ? { code: val('#code').trim() } : {}) })
      auth.save(r.token, r.user)
      done()
    } catch (e2) {
      btn.disabled = false
      err.textContent = e2 instanceof ApiError ? e2.message : String(e2)
    }
  })
}
