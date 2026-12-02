import { api, auth, uploadFile, withToken, ApiError } from '../api'
import { accountButton } from '../account'
import { ago, confirmDialog, esc, icon, initials, modal, toast, toggleMenu, userColor } from '../ui'
import { tr } from '../i18n'
import { deleteProjectDialog, shareDialog } from '../share'
import { githubImportDialog } from '../github'
import { mountHome } from '../home'

interface Project {
  id: string
  title: string
  owner_id: string | null
  owner_name: string | null
  documents: number
  main_doc_id: string | null
  role: 'owner' | 'editor' | 'signer' | 'viewer' | null
  updated_at: string
  created_at: string
  deleted_at?: string | null
}

type Filter = 'all' | 'mine' | 'shared' | 'trash'
export const ROLE_LABEL: Record<string, string> = { owner: tr('所有者'), editor: tr('编辑'), signer: tr('签署人'), viewer: tr('查看') }

/** `left` is aborted when the page is left: its listeners go with it, so a visit never adds to what an earlier one left behind. */
export async function renderProjects(mount: HTMLElement, go: (path: string) => void, left: AbortSignal) {
  const me = auth.user!
  let filter: Filter = 'all'
  let query = ''
  let projects: Project[] = []
  let trash: Project[] = []

  // the person's own agent beside the projects: open unless they closed it (this browser)
  const HOME = 'inktrace.home'
  const homeOpen = localStorage.getItem(HOME) !== '0' && !matchMedia('(max-width: 1100px)').matches
  mount.innerHTML = `
  <div class="dash${homeOpen ? ' has-home' : ''}">
    <aside class="dash-side">
      <a class="brand" href="/"><span class="brand-mark">I</span>InkTrace</a>
      <div class="new-wrap">
        <button class="btn primary" id="new">${icon('plus')}${tr('新建项目')}${icon('chevron')}</button>
        <div class="menu" id="new-menu" hidden style="left:0;top:46px">
          <button data-new="sample">${icon('sample')}<span><span class="m-t">${tr('示例项目')}</span><span class="m-d">${tr('一篇多文件的 LaTeX 论文，适合试用 agent')}</span></span></button>
          <button data-new="upload">${icon('upload')}<span><span class="m-t">${tr('上传…')}</span><span class="m-d">${tr('Word（转换为 LaTeX）、LaTeX 项目 .zip 或单个 .tex')}</span></span></button>
          <button data-new="github">${icon('git')}<span><span class="m-t">${tr('从 GitHub 导入…')}</span><span class="m-d">${tr('一个仓库（或其中一个文件夹），导入后可以继续拉取和推送')}</span></span></button>
          <button data-new="contract">${icon('pen')}<span><span class="m-t">${tr('合同（示例）')}</span><span class="m-d">${tr('技术服务合同，甲乙双方签字盖章处会自动高亮')}</span></span></button>
          <button data-new="bid">${icon('pen')}<span><span class="m-t">${tr('标书 · 投标函（示例）')}</span><span class="m-d">${tr('投标函与授权委托书，含盖章与签字位置')}</span></span></button>
          <button data-new="blank">${icon('file')}<span><span class="m-t">${tr('空白项目')}</span><span class="m-d">${tr('按界面语言设好文档类、字体和编译器')}</span></span></button>
        </div>
      </div>
      <nav aria-label="${tr('项目筛选')}">
        <button data-filter="all" aria-current="true">${icon('folder')}${tr('所有项目')}</button>
        <button data-filter="mine">${icon('user')}${tr('我创建的')}</button>
        <button data-filter="shared">${icon('users')}${tr('与我共享')}</button>
        <button data-filter="trash">${icon('x')}${tr('回收站')}</button>
      </nav>
      <div class="spacer"></div>
      <div class="me" id="me"></div>
    </aside>
    <main class="dash-main">
      <div class="dash-head">
        <h1 id="title">${tr('所有项目')}</h1>
        <label class="search"><span class="sr">${tr('搜索项目')}</span>${icon('search')}<input class="field" id="q" placeholder="${tr('搜索项目…')}"></label>
        <button class="btn home-toggle" id="home-toggle" aria-pressed="${homeOpen}">${icon('spark')}${tr('我的 agent')}</button>
      </div>
      <div class="table-wrap"><table class="projects">
        <thead><tr><th>${tr('标题')}</th><th>${tr('所有者')}</th><th>${tr('我的角色')}</th><th>${tr('最近修改')}</th><th style="text-align:right">${tr('操作')}</th></tr></thead>
        <tbody id="rows"><tr><td colspan="5" class="muted">${tr('加载中…')}</td></tr></tbody>
      </table></div>
      <input type="file" id="file" accept=".docx,.zip,.tex,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/zip" hidden>
    </main>
    <aside class="dash-home" id="home" aria-label="${tr('我的 agent')}"></aside>
  </div>`
  // the page's own element, not the shared root: work that finishes after the page was left (a compile, a reload)
  // then updates this detached markup, instead of finding nothing or touching the page that replaced it
  const app = mount.firstElementChild as HTMLElement

  const rows = app.querySelector<HTMLElement>('#rows')!
  const render = () => {
    if (filter === 'trash') return renderTrash()
    const visible = projects.filter((p) => {
      if (filter === 'mine' && p.role !== 'owner') return false
      if (filter === 'shared' && p.role === 'owner') return false
      return !query || p.title.toLowerCase().includes(query.toLowerCase())
    })
    app.querySelector('#title')!.textContent = { all: tr('所有项目'), mine: tr('我创建的'), shared: tr('与我共享') }[filter]
    if (!visible.length) {
      rows.innerHTML = `<tr><td colspan="5"><div class="empty"><h3>${projects.length ? tr('没有匹配的项目') : tr('还没有项目')}</h3>
        <p>${projects.length ? tr('换个关键词试试。') : tr('新建一个示例项目，看看 agent 如何修改、停止和撤回。')}</p>
        ${projects.length ? '' : `<button class="btn primary" data-new="sample">${icon('sample')}${tr('新建示例项目')}</button> <button class="btn" data-new="upload">${icon('upload')}${tr('上传 Word 或 LaTeX')}</button> <button class="btn" data-new="github">${icon('git')}${tr('从 GitHub 导入')}</button>`}</div></td></tr>`
      return
    }
    rows.innerHTML = visible
      .map((p) => {
        const owner = p.owner_id === me.id ? tr('你') : p.owner_name ?? '—'
        const doc = p.main_doc_id
        return `<tr>
          <td><a class="title" href="/project/${esc(p.id)}" data-go="/project/${esc(p.id)}">${esc(p.title)}</a></td>
          <td>${esc(owner)}</td>
          <td><span class="chip role-${esc(p.role ?? '')}">${esc(ROLE_LABEL[p.role ?? ''] ?? '—')}</span></td>
          <td class="muted" title="${esc(new Date(p.updated_at).toLocaleString())}">${esc(ago(p.updated_at))}</td>
          <td><div class="row-actions">
            ${doc ? `<a class="btn ghost sm" href="${esc(withToken(`/v1/docs/${doc}/export/pdf`))}" download title="${tr('下载 PDF')}">PDF</a>
            <a class="btn ghost sm" href="${esc(withToken(`/v1/docs/${doc}/export/docx`))}" download title="${tr('下载 Word（由 LaTeX 转换）')}">DOCX</a>
            <a class="btn ghost sm" href="${esc(withToken(`/v1/docs/${doc}/export/zip`))}" download title="${tr('下载 LaTeX 源码')}">${icon('download')}</a>` : ''}
            <button class="btn sm" data-go="/project/${esc(p.id)}">${tr('打开')}</button>
            <span class="dd"><button class="btn ghost sm" data-more="${esc(p.id)}" title="${tr('更多')}" aria-label="${tr('更多')}">⋯</button>
              <div class="menu row-menu" hidden>
                <button data-share="${esc(p.id)}">${icon('share')}<span><span class="m-t">${tr('分享')}</span></span></button>
                ${p.role === 'owner'
                  ? `<button data-delete="${esc(p.id)}">${icon('x')}<span><span class="m-t">${tr('删除')}</span><span class="m-d">${tr('移到回收站，可以恢复')}</span></span></button>`
                  : `<button data-leave="${esc(p.id)}">${icon('logout')}<span><span class="m-t">${tr('退出项目')}</span></span></button>`}
              </div></span>
          </div></td></tr>`
      })
      .join('')
  }

  const renderTrash = () => {
    app.querySelector('#title')!.textContent = tr('回收站')
    const visible = trash.filter((p) => !query || p.title.toLowerCase().includes(query.toLowerCase()))
    rows.innerHTML = visible.length
      ? visible
          .map(
            (p) => `<tr><td><span class="title muted">${esc(p.title)}</span></td><td>${tr('你')}</td><td><span class="chip">${tr('已删除')}</span></td>
              <td class="muted">${esc(ago(p.deleted_at ?? p.updated_at))}</td>
              <td><div class="row-actions"><button class="btn sm" data-restore="${esc(p.id)}">${icon('undo')}${tr('恢复')}</button></div></td></tr>`,
          )
          .join('')
      : `<tr><td colspan="5"><div class="empty"><h3>${tr('回收站是空的')}</h3><p>${tr('你删除的项目会在这里，可以恢复。')}</p></div></td></tr>`
  }
  const loadTrash = async () => {
    trash = (await api<{ projects: Project[] }>('/v1/projects?deleted=1')).projects
    render()
  }

  const load = async () => {
    try {
      projects = (await api<{ projects: Project[] }>('/v1/projects')).projects
      render()
    } catch (err) {
      rows.innerHTML = `<tr><td colspan="5" class="muted">${esc(err instanceof Error ? err.message : err)}</td></tr>`
    }
  }

  const progressModal = (title: string, text: string) => {
    const m = modal(title, `<p>${esc(text)}</p><div class="progress indet"><i></i></div><p class="muted small">${tr('服务端正在建立 LaTeX 源稿与协作房间（Word 文件会先转换为 LaTeX），完成后自动打开。')}</p>`)
    return m
  }

  const createFromTemplate = async (template: 'sample' | 'blank' | 'contract' | 'bid') => {
    const m = progressModal({ sample: tr('新建示例项目'), blank: tr('新建空白项目'), contract: tr('新建合同'), bid: tr('新建标书') }[template], tr('正在创建…'))
    try {
      const r = await api('/v1/projects', { template })
      m.close()
      go(`/project/${r.project.id}`)
    } catch (err) {
      m.close()
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
  }

  const uploadDialog = (initial?: File) => {
    const m = modal(
      tr('上传 Word 或 LaTeX'),
      `<div class="drop" id="drop" tabindex="0" role="button"><strong>${tr('拖入 .docx、.zip 或 .tex 文件')}</strong>${tr('，或点击选择')}<br><span class="small">${tr('最大 100 MB · Word 会转换为 LaTeX；原件原样保留，导出 Word 时沿用它的样式')}</span></div>
       <div><label class="lbl" for="ptitle">${tr('项目名称')}</label><input class="field" id="ptitle" placeholder="${tr('默认使用文件名')}"></div>
       <div id="up-state" hidden><p class="small" id="up-text"></p><div class="progress"><i id="up-bar"></i></div></div>`,
      `<button class="btn" data-close>${tr('取消')}</button><button class="btn primary" id="up-go" disabled>${icon('upload')}${tr('导入')}</button>`,
    )
    let file: File | null = null
    const drop = m.root.querySelector<HTMLElement>('#drop')!
    const go_ = m.root.querySelector<HTMLButtonElement>('#up-go')!
    const pick = (f: File | null | undefined) => {
      if (!f) return
      if (!/\.(docx|zip|tex)$/i.test(f.name)) return toast(tr('支持 .docx、.zip（LaTeX 项目）和 .tex 文件'), 'err')
      file = f
      drop.innerHTML = `<strong>${esc(f.name)}</strong><br><span class="small">${(f.size / 1024).toFixed(0)} KB</span>`
      go_.disabled = false
    }
    pick(initial)
    const input = app.querySelector<HTMLInputElement>('#file')!
    drop.addEventListener('click', () => input.click())
    drop.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && input.click())
    input.onchange = () => pick(input.files?.[0])
    drop.addEventListener('dragover', (e) => (e.preventDefault(), drop.classList.add('over')))
    drop.addEventListener('dragleave', () => drop.classList.remove('over'))
    drop.addEventListener('drop', (e) => {
      e.preventDefault()
      drop.classList.remove('over')
      pick(e.dataTransfer?.files?.[0])
    })
    go_.addEventListener('click', async () => {
      if (!file) return
      go_.disabled = true
      const st = m.root.querySelector<HTMLElement>('#up-state')!
      const bar = m.root.querySelector<HTMLElement>('#up-bar')!
      const txt = m.root.querySelector<HTMLElement>('#up-text')!
      st.hidden = false
      txt.textContent = tr('正在上传…')
      const title = m.root.querySelector<HTMLInputElement>('#ptitle')!.value.trim()
      try {
        const r = await uploadFile(`/v1/projects/import?filename=${encodeURIComponent(file.name)}&title=${encodeURIComponent(title)}`, file, (f) => {
          bar.style.width = Math.round(f * 100) + '%'
          if (f >= 1) {
            txt.textContent = /\.docx$/i.test(file!.name) ? tr('上传完成，正在把 Word 转换为 LaTeX…') : tr('上传完成，正在建立 LaTeX 源稿…')
            bar.parentElement!.classList.add('indet')
          }
        })
        m.close()
        go(`/project/${r.project.id}`)
      } catch (err) {
        txt.textContent = err instanceof ApiError ? err.message : String(err)
        bar.parentElement!.classList.remove('indet')
        go_.disabled = false
      }
    })
  }

  app.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const nav = t.closest<HTMLElement>('[data-go]')
    if (nav) {
      e.preventDefault()
      return go(nav.dataset.go!)
    }
    const nw = t.closest<HTMLElement>('[data-new]')
    if (nw) {
      app.querySelector<HTMLElement>('#new-menu')!.hidden = true
      if (nw.dataset.new === 'upload') return uploadDialog()
      if (nw.dataset.new === 'github') return githubImportDialog((id) => go(`/project/${id}`))
      return createFromTemplate(nw.dataset.new as 'sample' | 'blank' | 'contract' | 'bid')
    }
    const f = t.closest<HTMLElement>('[data-filter]')
    if (f) {
      filter = f.dataset.filter as Filter
      app.querySelectorAll<HTMLElement>('[data-filter]').forEach((b) => b.setAttribute('aria-current', String(b === f)))
      if (filter === 'trash') loadTrash().catch((err) => toast(err instanceof ApiError ? err.message : String(err), 'err'))
      render()
      return
    }
    const more = t.closest<HTMLElement>('[data-more]')
    if (more) {
      e.stopPropagation()
      const menu = more.nextElementSibling as HTMLElement
      toggleMenu(menu)
      // float above the table (its scroll box would clip the menu)
      if (!menu.hidden) {
        const r = more.getBoundingClientRect()
        Object.assign(menu.style, { position: 'fixed', top: r.bottom + 6 + 'px', left: Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, r.right - menu.offsetWidth)) + 'px', right: 'auto' })
      }
      return
    }
    const byId = (id?: string) => projects.find((p) => p.id === id)
    const rowMenu = t.closest<HTMLElement>('.row-menu')
    if (rowMenu) rowMenu.hidden = true
    const sh = t.closest<HTMLElement>('[data-share]')
    if (sh) {
      const p = byId(sh.dataset.share)
      if (p) shareDialog(p.id, p.title, p.role)
      return
    }
    const del = t.closest<HTMLElement>('[data-delete]')
    if (del) {
      const p = byId(del.dataset.delete)
      if (p) deleteProjectDialog(p.id, p.title).then((ok) => void (ok && load()))
      return
    }
    const leave = t.closest<HTMLElement>('[data-leave]')
    if (leave) {
      const p = byId(leave.dataset.leave)
      if (p)
        void confirmDialog(tr('退出「{0}」？之后需要所有者重新邀请你。', p.title), tr('退出项目')).then((ok) => {
          if (ok)
            api(`/v1/projects/${encodeURIComponent(p.id)}/leave`, {})
              .then(() => (toast(tr('已退出项目')), load()))
              .catch((err) => toast(err instanceof ApiError ? err.message : String(err), 'err'))
        })
      return
    }
    const rs = t.closest<HTMLElement>('[data-restore]')
    if (rs)
      api(`/v1/projects/${encodeURIComponent(rs.dataset.restore!)}/restore`, {})
        .then(async () => (toast(tr('已恢复')), await load(), await loadTrash()))
        .catch((err) => toast(err instanceof ApiError ? err.message : String(err), 'err'))
  }, { signal: left })
  const homeBox = app.querySelector<HTMLElement>('#home')!
  mountHome(homeBox, go, left)
  const showHome = (on: boolean) => {
    app.classList.toggle('has-home', on)
    app.querySelector('#home-toggle')!.setAttribute('aria-pressed', String(on))
    localStorage.setItem(HOME, on ? '1' : '0')
    if (on) homeBox.querySelector<HTMLTextAreaElement>('#home-text')?.focus()
  }
  app.querySelector('#home-toggle')!.addEventListener('click', () => showHome(!app.classList.contains('has-home')))
  homeBox.querySelector('#home-close')!.addEventListener('click', () => showHome(false))
  app.querySelector('#new')!.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleMenu(app.querySelector<HTMLElement>('#new-menu')!)
  })
  accountButton(app.querySelector<HTMLElement>('#me')!, go)
  app.querySelector<HTMLInputElement>('#q')!.addEventListener('input', (e) => {
    query = (e.target as HTMLInputElement).value
    render()
  })
  // drop a .docx / .zip / .tex anywhere on the dashboard to import it
  app.addEventListener('dragover', (e) => e.preventDefault(), { signal: left })
  app.addEventListener('drop', (e) => {
    if ((e.target as HTMLElement).closest('.modal')) return
    e.preventDefault()
    const f = e.dataTransfer?.files?.[0]
    if (f) uploadDialog(f)
  }, { signal: left })
  await load()
}
