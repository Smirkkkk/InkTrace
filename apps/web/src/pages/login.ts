import { api, auth } from '../api'
import { esc } from '../ui'

export function renderLogin(app: HTMLElement, done: () => void, message = '') {
  app.innerHTML = `
  <div class="login-wrap">
    <section class="login-art">
      <a class="brand" href="/"><span class="brand-mark">I</span>InkTrace</a>
      <div>
        <h1>人和 agent，<br>在同一份 LaTeX 里协作。</h1>
        <p>云端源稿是 LaTeX：多人实时编辑、在线编译成 PDF；Word 文件可以导入，也能随时导出回 Word。agent 直接修改源稿，每一个字都能查到是谁、在哪个任务里写的，并且可以有边界地撤回。</p>
        <div class="redline-demo" aria-hidden="true">
          我们提出一种基于操作回执的<del>方法</del><ins>分析</ins><span class="h">统一</span><ins>框架</ins>，使每一处修改都能定位到作者与任务。
          <span class="tag">粉色：agent · 把“方法”替换为“分析框架”　青色：作者B</span>
        </div>
      </div>
      <p class="small">AGPL-3.0 开源 · M1 开发版</p>
    </section>
    <section class="login-form">
      <form id="login">
        <h2>进入 InkTrace</h2>
        <p class="muted">开发版只用名字区分成员，不需要密码。</p>
        <label class="lbl" for="name">你的名字</label>
        <input class="field" id="name" autocomplete="name" maxlength="40" required placeholder="例如：林老师">
        <button class="btn primary" type="submit">进入</button>
        ${message ? `<p style="color:var(--accent)">${esc(message)}</p>` : ''}
      </form>
    </section>
  </div>`
  const input = app.querySelector<HTMLInputElement>('#name')!
  input.focus()
  app.querySelector('#login')!.addEventListener('submit', async (e) => {
    e.preventDefault()
    try {
      const r = await api('/v1/dev/login', { name: input.value.trim() })
      auth.save(r.token, r.user)
      done()
    } catch (err) {
      renderLogin(app, done, err instanceof Error ? err.message : String(err))
    }
  })
}
