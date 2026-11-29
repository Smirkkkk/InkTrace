/**
 * Sharing a project: invite links (anyone who opens one while logged in joins with its role),
 * adding a registered person by username or email, and the member list.
 */
import { api, auth, ApiError } from './api'
import { tr } from './i18n'
import { ago, esc, icon, initials, modal, toast, userColor } from './ui'

export type Role = 'owner' | 'editor' | 'signer' | 'viewer'
export interface Member {
  user_id: string
  name: string
  login: string | null
  role: Role
}
interface Invite {
  id: string
  role: Role
  created_by_name: string | null
  created_at: string
  expires_at: string
  uses: number
}

export const roleLabel = (r: string) => ({ owner: tr('所有者'), editor: tr('编辑'), signer: tr('签署人'), viewer: tr('查看') })[r] ?? '—'
const roleHelp = (r: string) =>
  ({ owner: tr('管理成员、删除项目'), editor: tr('修改源稿、指派 agent'), signer: tr('查看，并在指定位置签字盖章'), viewer: tr('只能查看和下载') })[r] ?? ''

export async function shareDialog(projectId: string, title: string, myRole: Role | null, onMembers?: (m: Member[]) => void) {
  const own = myRole === 'owner'
  const me = auth.user!
  const base = `/v1/projects/${encodeURIComponent(projectId)}`
  let members: Member[] = (await api<{ members: Member[] }>(`${base}/members`).catch(() => ({ members: [] as Member[] }))).members
  let invites: Invite[] = own ? (await api<{ invites: Invite[] }>(`${base}/invites`).catch(() => ({ invites: [] as Invite[] }))).invites : []
  const roleOpts = (cur: string, roles: Role[]) => roles.map((r) => `<option value="${r}"${r === cur ? ' selected' : ''}>${roleLabel(r)}</option>`).join('')

  const m = modal(
    tr('分享「{0}」', title),
    `<div class="share">
      ${own
        ? `<section>
            <h4>${icon('share')}${tr('邀请链接')}</h4>
            <p class="muted small">${tr('把链接发给同事：对方登录或注册后打开，就以选定的角色加入。链接 14 天后失效，可以随时撤销。')}</p>
            <div class="share-row"><select class="field" data-inv-role>${roleOpts('editor', ['editor', 'signer', 'viewer'])}</select><button class="btn primary" data-inv-new>${icon('plus')}${tr('生成链接')}</button></div>
            <div class="share-row" data-inv-out hidden><input class="field" readonly data-inv-url><button class="btn" data-inv-copy>${icon('check')}${tr('复制')}</button></div>
            <ul class="invite-list"></ul>
          </section>
          <section>
            <h4>${icon('user')}${tr('直接添加已注册的人')}</h4>
            <div class="share-row"><input class="field" data-login placeholder="${tr('用户名或邮箱')}" spellcheck="false" autocapitalize="off"><select class="field" data-role>${roleOpts('editor', ['editor', 'signer', 'viewer', 'owner'])}</select><button class="btn" data-add>${icon('plus')}${tr('添加')}</button></div>
          </section>`
        : `<p class="muted small">${tr('只有所有者可以邀请别人或修改角色。')}</p>`}
      <section>
        <h4>${icon('users')}${tr('成员')}</h4>
        <ul class="member-list"></ul>
        <p class="muted small roles-help">${(['owner', 'editor', 'signer', 'viewer'] as const).map((r) => `<b>${roleLabel(r)}</b> · ${roleHelp(r)}`).join('<br>')}</p>
      </section>
      <p class="muted small" data-err role="alert" style="margin:0"></p>
    </div>`,
    `<button class="btn primary" data-close>${tr('完成')}</button>`,
  )
  const root = m.root
  const err = root.querySelector<HTMLElement>('[data-err]')!
  const list = root.querySelector<HTMLElement>('.member-list')!
  const invList = root.querySelector<HTMLElement>('.invite-list')

  const paintMembers = () => {
    list.innerHTML = members
      .map(
        (x) => `<li><span class="avatar" style="--c:${userColor(x.user_id)}">${esc(initials(x.name))}</span><span class="who"><b>${esc(x.name)}</b>${x.user_id === me.id ? tr('（你）') : ''}<span class="muted small"> @${esc(x.login ?? '')}</span></span>
          ${own && x.user_id !== me.id ? `<select class="field" data-set="${esc(x.user_id)}" data-login="${esc(x.login ?? '')}">${roleOpts(x.role, ['owner', 'editor', 'signer', 'viewer'])}</select><button class="btn ghost sm" data-remove="${esc(x.user_id)}" title="${tr('移出项目')}">${icon('x')}</button>` : `<span class="chip role-${x.role}">${roleLabel(x.role)}</span>`}</li>`,
      )
      .join('')
    onMembers?.(members)
  }
  const paintInvites = () => {
    if (!invList) return
    invList.innerHTML = invites
      .map(
        (i) => `<li><span class="chip role-${i.role}">${roleLabel(i.role)}</span><span class="muted small">${tr('{0} 创建 · {1} · 已用 {2} 次', esc(i.created_by_name ?? ''), esc(ago(i.created_at)), i.uses)}</span><button class="btn ghost sm" data-revoke="${esc(i.id)}">${tr('撤销')}</button></li>`,
      )
      .join('')
  }
  paintMembers()
  paintInvites()

  const run = async (fn: () => Promise<void>) => {
    try {
      await fn()
      err.textContent = ''
    } catch (e) {
      err.textContent = e instanceof ApiError ? e.message : String(e)
    }
  }
  const copy = async (text: string) => {
    await navigator.clipboard?.writeText(text).catch(() => {})
    toast(tr('链接已复制'))
  }

  root.querySelector<HTMLButtonElement>('[data-inv-new]')?.addEventListener('click', () =>
    run(async () => {
      const r = await api<{ path: string; invite: Invite }>(`${base}/invites`, { role: root.querySelector<HTMLSelectElement>('[data-inv-role]')!.value })
      const url = location.origin + r.path
      root.querySelector<HTMLElement>('[data-inv-out]')!.hidden = false
      root.querySelector<HTMLInputElement>('[data-inv-url]')!.value = url
      invites = [r.invite, ...invites]
      paintInvites()
      await copy(url)
    }),
  )
  root.querySelector<HTMLButtonElement>('[data-inv-copy]')?.addEventListener('click', () => copy(root.querySelector<HTMLInputElement>('[data-inv-url]')!.value))
  invList?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-revoke]')
    if (b) run(async () => (invites = (await api<{ invites: Invite[] }>(`${base}/invites/${encodeURIComponent(b.dataset.revoke!)}/revoke`, {})).invites, paintInvites()))
  })
  root.querySelector<HTMLButtonElement>('[data-add]')?.addEventListener('click', () =>
    run(async () => {
      const login = root.querySelector<HTMLInputElement>('[data-login]')!
      members = (await api<{ members: Member[] }>(`${base}/members`, { login: login.value.trim(), role: root.querySelector<HTMLSelectElement>('[data-role]')!.value })).members
      login.value = ''
      paintMembers()
    }),
  )
  list.addEventListener('change', (e) => {
    const sel = (e.target as HTMLElement).closest<HTMLSelectElement>('[data-set]')
    if (sel) run(async () => ((members = (await api<{ members: Member[] }>(`${base}/members`, { login: sel.dataset.login, role: sel.value })).members), paintMembers()))
  })
  list.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-remove]')
    if (b) run(async () => ((members = (await api<{ members: Member[] }>(`${base}/members/remove`, { user_id: b.dataset.remove })).members), paintMembers()))
  })
}

/** Confirm, then move a project to the trash. Resolves true when deleted. */
export function deleteProjectDialog(projectId: string, title: string): Promise<boolean> {
  return new Promise((resolve) => {
    const m = modal(
      tr('删除项目'),
      `<p>${tr('把「{0}」移到回收站？', `<strong>${esc(title)}</strong>`)}</p>
       <p class="muted small">${tr('所有成员会立刻失去访问；签字盖章的证据记录保留。你可以在“回收站”里恢复它。')}</p>`,
      `<button class="btn" data-close>${tr('取消')}</button><button class="btn danger" data-del>${icon('x')}${tr('删除')}</button>`,
    )
    let done = false
    m.root.querySelector<HTMLButtonElement>('[data-del]')!.onclick = async () => {
      try {
        await api(`/v1/projects/${encodeURIComponent(projectId)}/delete`, {})
        done = true
        m.close()
        toast(tr('已移到回收站'))
        resolve(true)
      } catch (e) {
        toast(e instanceof ApiError ? e.message : String(e), 'err')
      }
    }
    new MutationObserver((_, obs) => {
      if (!m.root.isConnected) {
        obs.disconnect()
        if (!done) resolve(false)
      }
    }).observe(document.body, { childList: true })
  })
}

/** The /join/<token> page: say what the link is for, then join. */
export async function renderJoin(app: HTMLElement, token: string, go: (p: string) => void) {
  app.innerHTML = `<div class="canvas-msg"><div class="join-card"><p class="muted">${tr('加载中…')}</p></div></div>`
  const card = app.querySelector<HTMLElement>('.join-card')!
  try {
    const info = await api<{ project: { id: string; title: string }; role: Role; invited_by: string | null }>(`/v1/invites/${encodeURIComponent(token)}`)
    card.innerHTML = `<h3>${tr('加入「{0}」', esc(info.project.title))}</h3>
      <p>${info.invited_by ? tr('{0} 邀请你以「{1}」的身份加入这个项目。', esc(info.invited_by), roleLabel(info.role)) : tr('你被邀请以「{0}」的身份加入这个项目。', roleLabel(info.role))}</p>
      <p class="muted small">${roleHelp(info.role)}</p>
      <div class="share-row"><button class="btn" data-go-home>${tr('回到项目列表')}</button><button class="btn primary" data-join>${icon('check')}${tr('加入项目')}</button></div>`
    card.querySelector<HTMLButtonElement>('[data-go-home]')!.onclick = () => go('/')
    card.querySelector<HTMLButtonElement>('[data-join]')!.onclick = async () => {
      try {
        const r = await api<{ project_id: string }>(`/v1/invites/${encodeURIComponent(token)}/accept`, {})
        go(`/project/${encodeURIComponent(r.project_id)}`)
      } catch (e) {
        toast(e instanceof ApiError ? e.message : String(e), 'err')
      }
    }
  } catch (e) {
    card.innerHTML = `<h3>${tr('无法加入')}</h3><p>${esc(e instanceof ApiError ? e.message : String(e))}</p><p><a href="/" data-home>${tr('回到项目列表')}</a></p>`
    card.querySelector<HTMLElement>('[data-home]')!.onclick = (ev) => (ev.preventDefault(), go('/'))
  }
}
