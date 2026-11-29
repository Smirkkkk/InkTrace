import { api, auth, uploadFile, withToken, ApiError } from '../api'
import { ago, esc, icon, initials, modal, toast, toggleMenu, userColor } from '../ui'

interface Project {
  id: string
  title: string
  owner_id: string | null
  owner_name: string | null
  documents: number
  main_doc_id: string | null
  updated_at: string
  created_at: string
}

type Filter = 'all' | 'mine' | 'shared'

export async function renderProjects(app: HTMLElement, go: (path: string) => void) {
  const me = auth.user!
  let filter: Filter = 'all'
  let query = ''
  let projects: Project[] = []

  app.innerHTML = `
  <div class="dash">
    <aside class="dash-side">
      <a class="brand" href="/"><span class="brand-mark">I</span>InkTrace</a>
      <div class="new-wrap">
        <button class="btn primary" id="new">${icon('plus')}新建项目${icon('chevron')}</button>
        <div class="menu" id="new-menu" hidden style="left:0;top:46px">
          <button data-new="sample">${icon('sample')}<span><span class="m-t">示例项目</span><span class="m-d">一篇中文论文样稿，适合试用 agent</span></span></button>
          <button data-new="upload">${icon('upload')}<span><span class="m-t">上传 DOCX…</span><span class="m-d">保留原有页面、字体和样式</span></span></button>
          <button data-new="blank">${icon('file')}<span><span class="m-t">空白文档</span><span class="m-d">A4、宋体与 Times New Roman</span></span></button>
        </div>
      </div>
      <nav aria-label="项目筛选">
        <button data-filter="all" aria-current="true">${icon('folder')}所有项目</button>
        <button data-filter="mine">${icon('user')}我创建的</button>
        <button data-filter="shared">${icon('users')}与我共享</button>
      </nav>
      <div class="spacer"></div>
      <div class="me"><span class="avatar" style="--c:${userColor(me.id)};border-color:var(--top)">${esc(initials(me.name))}</span><strong>${esc(me.name)}</strong><span class="spacer" style="flex:1"></span><button class="btn ghost sm" id="logout" title="退出" style="color:var(--top-mute)">${icon('logout')}</button></div>
    </aside>
    <main class="dash-main">
      <div class="dash-head">
        <h1 id="title">所有项目</h1>
        <label class="search"><span class="sr">搜索项目</span>${icon('search')}<input class="field" id="q" placeholder="搜索项目…"></label>
      </div>
      <div class="table-wrap"><table class="projects">
        <thead><tr><th>标题</th><th>所有者</th><th>最近修改</th><th>文档</th><th style="text-align:right">操作</th></tr></thead>
        <tbody id="rows"><tr><td colspan="5" class="muted">加载中…</td></tr></tbody>
      </table></div>
      <input type="file" id="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" hidden>
    </main>
  </div>`

  const rows = app.querySelector<HTMLElement>('#rows')!
  const render = () => {
    const visible = projects.filter((p) => {
      if (filter === 'mine' && p.owner_id !== me.id) return false
      if (filter === 'shared' && p.owner_id === me.id) return false
      return !query || p.title.toLowerCase().includes(query.toLowerCase())
    })
    app.querySelector('#title')!.textContent = { all: '所有项目', mine: '我创建的', shared: '与我共享' }[filter]
    if (!visible.length) {
      rows.innerHTML = `<tr><td colspan="5"><div class="empty"><h3>${projects.length ? '没有匹配的项目' : '还没有项目'}</h3>
        <p>${projects.length ? '换个关键词试试。' : '新建一个示例项目，看看 agent 如何修改、停止和撤回。'}</p>
        ${projects.length ? '' : `<button class="btn primary" data-new="sample">${icon('sample')}新建示例项目</button> <button class="btn" data-new="upload">${icon('upload')}上传 DOCX</button>`}</div></td></tr>`
      return
    }
    rows.innerHTML = visible
      .map((p) => {
        const owner = p.owner_id === me.id ? '你' : p.owner_name ?? '—'
        const doc = p.main_doc_id
        return `<tr>
          <td><a class="title" href="/project/${esc(p.id)}" data-go="/project/${esc(p.id)}">${esc(p.title)}</a></td>
          <td>${esc(owner)}</td>
          <td class="muted" title="${esc(new Date(p.updated_at).toLocaleString())}">${esc(ago(p.updated_at))}</td>
          <td class="muted num">${p.documents}</td>
          <td><div class="row-actions">
            ${doc ? `<a class="btn ghost sm" href="${esc(withToken(`/v1/docs/${doc}/export`))}" download title="下载当前稿 DOCX">${icon('download')}</a>
            <a class="btn ghost sm" href="${esc(withToken(`/v1/docs/${doc}/source`))}" download title="下载原始上传">${icon('file')}</a>` : ''}
            <button class="btn sm" data-go="/project/${esc(p.id)}">打开</button>
          </div></td></tr>`
      })
      .join('')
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
    const m = modal(title, `<p>${esc(text)}</p><div class="progress indet"><i></i></div><p class="muted small">服务端正在用 SuperDoc 读取 DOCX 并建立协作房间，完成后自动打开。</p>`)
    return m
  }

  const createFromTemplate = async (template: 'sample' | 'blank') => {
    const m = progressModal(template === 'sample' ? '新建示例项目' : '新建空白文档', '正在导入…')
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
      '上传 DOCX',
      `<div class="drop" id="drop" tabindex="0" role="button"><strong>拖入 .docx 文件</strong>，或点击选择<br><span class="small">最大 50 MB · 原始文件会原样保留，可随时下载</span></div>
       <div><label class="lbl" for="ptitle">项目名称</label><input class="field" id="ptitle" placeholder="默认使用文件名"></div>
       <div id="up-state" hidden><p class="small" id="up-text"></p><div class="progress"><i id="up-bar"></i></div></div>`,
      `<button class="btn" data-close>取消</button><button class="btn primary" id="up-go" disabled>${icon('upload')}导入</button>`,
    )
    let file: File | null = null
    const drop = m.root.querySelector<HTMLElement>('#drop')!
    const go_ = m.root.querySelector<HTMLButtonElement>('#up-go')!
    const pick = (f: File | null | undefined) => {
      if (!f) return
      if (!/\.docx$/i.test(f.name)) return toast('只支持 .docx 文件', 'err')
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
      txt.textContent = '正在上传…'
      const title = m.root.querySelector<HTMLInputElement>('#ptitle')!.value.trim()
      try {
        const r = await uploadFile(`/v1/projects/import?filename=${encodeURIComponent(file.name)}&title=${encodeURIComponent(title)}`, file, (f) => {
          bar.style.width = Math.round(f * 100) + '%'
          if (f >= 1) {
            txt.textContent = '上传完成，正在用 SuperDoc 导入并建立协作房间…'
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
      return createFromTemplate(nw.dataset.new as 'sample' | 'blank')
    }
    const f = t.closest<HTMLElement>('[data-filter]')
    if (f) {
      filter = f.dataset.filter as Filter
      app.querySelectorAll<HTMLElement>('[data-filter]').forEach((b) => b.setAttribute('aria-current', String(b === f)))
      render()
    }
  })
  app.querySelector('#new')!.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleMenu(app.querySelector<HTMLElement>('#new-menu')!)
  })
  app.querySelector('#logout')!.addEventListener('click', () => {
    auth.clear()
    go('/')
  })
  app.querySelector<HTMLInputElement>('#q')!.addEventListener('input', (e) => {
    query = (e.target as HTMLInputElement).value
    render()
  })
  // drop a DOCX anywhere on the dashboard to import it
  app.addEventListener('dragover', (e) => e.preventDefault())
  app.addEventListener('drop', (e) => {
    if ((e.target as HTMLElement).closest('.modal')) return
    e.preventDefault()
    const f = e.dataTransfer?.files?.[0]
    if (f) uploadDialog(f)
  })
  await load()
}
