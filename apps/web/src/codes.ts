/**
 * Sign-up codes, for the server's admin: make some, copy a code or its sign-up
 * link, see who signed up with each, revoke one.
 */
import { api, ApiError } from './api'
import { confirmDialog, esc, icon, modal, toast } from './ui'
import { lang, tr } from './i18n'

interface Code {
  code: string
  note: string | null
  max_uses: number
  uses: number
  used_by: Array<{ id: string; name: string; login: string | null }>
  created_at: string
  expires_at: string | null
  revoked_at: string | null
}
interface Codes {
  registration: 'open' | 'invite' | 'closed'
  codes: Code[]
  made?: string[]
}

/** opening it signs you up with the code filled in */
export const codeLink = (code: string) => `${location.origin}/?code=${encodeURIComponent(code)}`
const expired = (c: Code) => !!c.expires_at && c.expires_at < new Date().toISOString()
const live = (c: Code) => !c.revoked_at && !expired(c) && c.uses < c.max_uses
const day = (iso: string) => new Date(iso).toLocaleDateString(lang)
const names = (xs: string[]) => new Intl.ListFormat(lang, { type: 'conjunction' }).format(xs)

export function codesDialog() {
  const { root } = modal(tr('注册邀请码'), `<div class="codes"><p class="muted">${tr('加载中…')}</p></div>`)
  const box = root.querySelector<HTMLElement>('.codes')!
  let st: Codes | null = null
  let fresh = new Set<string>()
  let busy = false

  const row = (c: Code) => {
    const state = c.revoked_at
      ? `<span class="chip">${tr('已撤销')}</span>`
      : expired(c)
        ? `<span class="chip">${tr('已过期')}</span>`
        : c.uses >= c.max_uses
          ? `<span class="chip">${tr('已用完')}</span>`
          : `<span class="chip ok">${tr('可用')}</span>`
    const meta = [
      tr('已用 {0}/{1}', c.uses, c.max_uses),
      c.expires_at && live(c) ? tr('{0} 到期', esc(day(c.expires_at))) : '',
      c.note ? esc(c.note) : '',
      c.used_by.length ? tr('注册的人：{0}', names(c.used_by.map((u) => esc(u.name)))) : '',
    ].filter(Boolean)
    return `<li${fresh.has(c.code) ? ' class="new"' : ''}>
        <code class="code">${esc(c.code)}</code>${state}
        <span class="muted small">${meta.join(' · ')}</span>
        ${live(c) ? `<span class="gh-acts"><button class="link" data-copy="${esc(c.code)}">${tr('复制')}</button><button class="link" data-link="${esc(c.code)}">${tr('复制链接')}</button><button class="link" data-revoke="${esc(c.code)}">${tr('撤销')}</button></span>` : ''}
      </li>`
  }

  const paint = () => {
    if (!st) return
    const open = st.codes.filter(live)
    const done = st.codes.filter((c) => !live(c))
    const note =
      st.registration === 'open'
        ? `<p class="warn small">${tr('这台服务器开放注册，任何人都能注册，用不着邀请码。')}</p>`
        : st.registration === 'closed'
          ? `<p class="warn small">${tr('这台服务器不开放注册，邀请码也不能用。')}</p>`
          : `<p class="muted small">${tr('把邀请码或注册链接发给要注册的人。一个码的名额用完就失效；撤销不影响已经注册的账号。')}</p>`
    box.innerHTML = `${note}
      <form id="code-new" class="mine-add">
        <div class="code-form">
          <label class="lbl">${tr('生成几个')}<input class="field" name="count" type="number" min="1" max="50" value="5" required></label>
          <label class="lbl">${tr('每个码能注册几个账号')}<input class="field" name="uses" type="number" min="1" max="1000" value="1" required></label>
          <label class="lbl">${tr('有效期')}<select class="field" name="days"><option value="0">${tr('不过期')}</option>${[7, 30, 90].map((d) => `<option value="${d}">${tr('{0} 天', d)}</option>`).join('')}</select></label>
        </div>
        <label class="lbl">${tr('备注（可选）')}<input class="field" name="note" maxlength="80" placeholder="${tr('例如：实验室同学')}"></label>
        <button class="btn primary sm" type="submit">${icon('plus')}${tr('生成邀请码')}</button>
      </form>
      ${open.length
        ? `<div class="codes-head"><button class="btn sm" data-copy-all>${icon('check')}${tr('复制全部可用的（{0}）', open.length)}</button></div><ul class="code-list">${open.map(row).join('')}</ul>`
        : `<p class="muted small">${tr('还没有邀请码。')}</p>`}
      ${done.length ? `<details class="code-done"><summary class="muted small">${tr('已用完、过期或撤销的（{0}）', done.length)}</summary><ul class="code-list">${done.map(row).join('')}</ul></details>` : ''}`
  }

  const run = async (fn: () => Promise<Codes>, after?: (r: Codes) => void) => {
    if (busy) return
    busy = true
    box.classList.add('busy')
    try {
      st = await fn()
      paint()
      after?.(st)
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err', 8000)
    } finally {
      busy = false
      box.classList.remove('busy')
    }
  }
  const copy = async (text: string, said = tr('已复制')) => {
    await navigator.clipboard?.writeText(text).catch(() => {})
    toast(said)
  }

  box.addEventListener('submit', (e) => {
    const form = (e.target as HTMLElement).closest<HTMLFormElement>('#code-new')
    if (!form) return
    e.preventDefault()
    const f = new FormData(form)
    run(
      () => api<Codes>('/v1/admin/codes', { count: Number(f.get('count')), uses: Number(f.get('uses')), days: Number(f.get('days')), note: f.get('note') }),
      (r) => {
        fresh = new Set(r.made ?? [])
        paint()
        toast(tr('生成了 {0} 个邀请码', fresh.size))
      },
    )
  })
  box.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const c = t.closest<HTMLElement>('[data-copy]')
    if (c) return void copy(c.dataset.copy!)
    const l = t.closest<HTMLElement>('[data-link]')
    if (l) return void copy(codeLink(l.dataset.link!), tr('链接已复制'))
    if (t.closest('[data-copy-all]') && st) return void copy(st.codes.filter(live).map((x) => `${x.code}  ${codeLink(x.code)}`).join('\n'))
    const r = t.closest<HTMLElement>('[data-revoke]')
    if (r)
      void confirmDialog(tr('撤销这个邀请码？用它注册过的账号不受影响。'), tr('撤销')).then((ok) => {
        if (ok) run(() => api<Codes>(`/v1/admin/codes/${encodeURIComponent(r.dataset.revoke!)}/revoke`, {}))
      })
  })
  run(() => api<Codes>('/v1/admin/codes'))
}
