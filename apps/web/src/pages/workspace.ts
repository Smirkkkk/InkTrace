import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import {
  COMPILERS,
  attributeFiles,
  compilerOf,
  createTextFile,
  deleteFile,
  entries,
  extOf,
  fileById,
  fileByPath,
  findSignSpots,
  mainFile,
  normalizePath,
  outline,
  renameFile,
  setCompiler,
  setMain,
  locate,
  pdfText,
  projectDocument,
  projectRange,
  segments,
  textRuns,
  type Compiler,
  type FileEntry,
  type Run,
  type SignSpot,
} from '@inktrace/document-core'
import { api, auth, uploadFile, withToken, wsBase, ApiError } from '../api'
import { createEditor, type AuthorMark } from '../editor'
import { PdfViewer, type PdfMark } from '../pdf'
import { signatureDialog } from '../sign'
import { captureFace } from '../camera'
import { accountButton, enrollFace, loadMe } from '../account'
import { ROLE_LABEL } from './projects'
import { AGENT_COLOR, REVERT_COLOR, ago, esc, icon, initials, modal, toast, toggleMenu, userColor } from '../ui'

interface Doc {
  id: string
  title: string
  state: 'initializing' | 'ready' | 'failed'
  source_name: string | null
  created_at: string
}
interface Task {
  id: string
  title: string
  status: 'queued' | 'running' | 'completed' | 'partial' | 'cancelled' | 'failed'
  progress: { applied?: number; total?: number; current_path?: string | null; current_file?: string; current_offset?: number; waiting?: boolean }
  report: Record<string, any> | null
  revert_report: Record<string, any> | null
  reverted_at: string | null
  created_by: string | null
  created_at: string
}
interface Member {
  user_id: string
  name: string
  login: string | null
  role: 'owner' | 'editor' | 'signer' | 'viewer'
}
interface Actor {
  client_id: number
  kind: 'system' | 'human' | 'agent' | 'revert'
  user_id: string | null
  user_name: string | null
  task_id: string | null
  task_title: string | null
  chars: number
}
interface Issue {
  level: 'error' | 'warning' | 'badbox'
  file: string | null
  line: number | null
  message: string
}
interface CompileView {
  ok: boolean
  hash: string
  at: string
  ms: number
  cached: boolean
  pdf_url: string | null
  pdf_bytes: number
  issues: Issue[]
  errors: number
  warnings: number
}

const STATUS: Record<Task['status'], [string, string]> = {
  queued: ['排队中', ''],
  running: ['运行中', 'red'],
  completed: ['已完成', 'ok'],
  partial: ['部分完成', 'warn'],
  cancelled: ['已停止', ''],
  failed: ['失败', 'warn'],
}

const PRESETS: Array<[string, string]> = [
  ['方法', '分析框架'],
  ['agent', '智能体'],
  ['我们', '本文'],
]
const COMPILER_LABEL: Record<Compiler, string> = { xelatex: 'XeLaTeX', pdflatex: 'pdfLaTeX', lualatex: 'LuaLaTeX' }
const IMAGE = /^image\/(png|jpeg|gif|webp|svg\+xml|bmp)$/

const fileIcon = (p: string) => {
  const e = extOf(p)
  if (e === 'tex' || e === 'sty' || e === 'cls') return icon('tex')
  if (e === 'bib' || e === 'bst') return icon('book')
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'pdf', 'eps', 'webp'].includes(e)) return icon('image')
  return icon('file')
}

export async function renderWorkspace(app: HTMLElement, projectId: string, docParam: string | null, go: (p: string) => void): Promise<() => void> {
  const me = auth.user!
  const myColor = userColor(me.id)
  const timers: number[] = []
  let disposed = false
  const every = (ms: number, fn: () => void) => timers.push(window.setInterval(() => !disposed && fn(), ms))

  const { project, documents, role: myRole } = await api<{ project: { id: string; title: string }; documents: Doc[]; role: Member['role'] }>(`/v1/projects/${encodeURIComponent(projectId)}`)
  const canEdit = myRole === 'owner' || myRole === 'editor'
  const canSign = canEdit || myRole === 'signer'
  let members: Member[] = []
  const nameOf = (uid: string | null) => (uid ? members.find((m) => m.user_id === uid)?.name ?? (uid === me.id ? me.name : '成员') : '—')
  const doc: Doc | undefined = documents.find((d) => d.id === docParam) ?? documents[0]
  document.title = `${project.title} · InkTrace`

  if (!doc || doc.state !== 'ready') {
    app.innerHTML = `<div class="canvas-msg"><div><h3>${!doc ? '这个项目还没有内容' : doc.state === 'failed' ? '这个项目导入失败' : '正在导入…'}</h3><p>${
      doc?.state === 'failed' ? `可以<a href="${esc(withToken(`/v1/docs/${doc.id}/source`))}" download>下载原件</a>检查后重新上传。` : '<a href="/" data-go="/">回到项目列表</a>'
    }</p></div></div>`
    if (doc?.state === 'initializing') {
      every(1500, async () => {
        const r = await api(`/v1/docs/${doc.id}`).catch(() => null)
        if (r?.document?.state && r.document.state !== 'initializing') go(location.pathname + location.search)
      })
    }
    return () => {
      disposed = true
      timers.forEach(clearInterval)
    }
  }
  const docId = doc.id

  app.innerHTML = `
  <div class="ws">
    <header class="ws-top">
      <button class="btn ghost" data-go="/" title="返回项目列表">${icon('home')}</button>
      <button class="btn ghost" id="toggle-left" aria-pressed="true" title="显示或隐藏左栏（文件与大纲） ⌘/Ctrl + B">${icon('sidebar')}</button>
      <div class="crumbs"><span class="proj">${esc(project.title)}</span><span class="sep">/</span><span class="docname" id="crumb-file">…</span></div>
      <div class="grow"></div>
      <div class="seg" role="group" aria-label="布局">
        <button data-view="editor" aria-pressed="false">源码</button><button data-view="split" aria-pressed="true">两栏</button><button data-view="pdf" aria-pressed="false">PDF</button>
      </div>
      <div class="grow"></div>
      <div class="presence" id="presence"></div>
      <span class="pill" id="conn"><span class="dot"></span><span class="txt">连接中…</span></span>
      <div class="dd split-btn">
        <button class="btn primary" id="compile" title="编译（Ctrl/⌘ + S）">${icon('play')}<span>编译</span></button><button class="btn primary caret" id="compile-more" aria-label="编译选项">${icon('chevron')}</button>
        <div class="menu" id="compile-menu" hidden>
          <button data-auto>${icon('check')}<span><span class="m-t">自动编译</span><span class="m-d">停止输入两秒后自动编译</span></span></button>
          <div class="m-sep"></div>
          ${COMPILERS.map((c) => `<button data-compiler="${c}">${icon('check')}<span><span class="m-t">${COMPILER_LABEL[c]}</span><span class="m-d">${c === 'xelatex' ? '中文（ctex）与系统字体' : c === 'pdflatex' ? '英文论文常用' : 'Lua 扩展与 OpenType 字体'}</span></span></button>`).join('')}
        </div>
      </div>
      <button class="btn ghost" id="share">${icon('share')}<span>分享</span></button>
      <div class="dd"><button class="btn ghost" id="dl">${icon('download')}<span>下载</span>${icon('chevron')}</button>
        <div class="menu" id="dl-menu" hidden>
          <a href="${esc(withToken(`/v1/docs/${docId}/export/pdf`))}" download>${icon('file')}<span><span class="m-t">PDF</span><span class="m-d">编译当前源稿</span></span></a>
          <a href="${esc(withToken(`/v1/docs/${docId}/export/docx`))}" download>${icon('file')}<span><span class="m-t">Word（DOCX）</span><span class="m-d">由 LaTeX 转换${doc.source_name?.toLowerCase().endsWith('.docx') ? '，沿用原 Word 的样式' : ''}</span></span></a>
          <a href="${esc(withToken(`/v1/docs/${docId}/export/zip`))}" download>${icon('folder')}<span><span class="m-t">源码（ZIP）</span><span class="m-d">可在本地或 Overleaf 编译</span></span></a>
          ${doc.source_name ? `<a href="${esc(withToken(`/v1/docs/${docId}/source`))}" download>${icon('upload')}<span><span class="m-t">导入原件</span><span class="m-d">${esc(doc.source_name)}</span></span></a>` : ''}
        </div>
      </div>
      <span class="chip role-chip" id="role-chip" title="你在这个项目里的角色"></span>
      <div id="acct"></div>
      <button class="btn ghost" id="toggle-right" aria-pressed="true" title="显示或隐藏右栏（签署、来源、历史、成员） ⌘/Ctrl + Alt + B">${icon('panel')}</button>
    </header>
    <div class="ws-body" id="body">
      <aside class="ws-left" aria-label="文件与大纲">
        <div class="pane-h">文件<span class="pane-acts">
          <button class="btn ghost sm" id="new-file" title="新建文件">${icon('plus')}</button>
          <button class="btn ghost sm" id="upload" title="上传文件">${icon('upload')}</button>
          <button class="btn ghost sm" data-hide="left" title="隐藏左栏 ⌘/Ctrl + B">${icon('chevronLeft')}</button></span></div>
        <ul class="tree" id="tree"></ul>
        <div class="pane-h">大纲</div>
        <ul class="outline" id="outline"></ul>
        <input type="file" id="upload-input" multiple hidden>
      </aside>
      <section class="ws-center" id="center" data-view="split">
        <div class="ed-pane">
          <div class="ed-head">
            <span class="path" id="ed-path"></span>
            <span class="chip" id="main-chip" hidden>主文件</span>
            <span class="grow"></span>
            <button class="btn ghost sm" id="authors" aria-pressed="false" title="按作者给源码着色">${icon('source')}<span>作者</span></button>
            <span class="muted small num" id="cursor"></span>
          </div>
          <div class="ed" id="editor"></div>
          <div class="blob" id="blob" hidden></div>
          <div class="agent-banner" id="agent-banner" hidden></div>
          <div class="hsplit" id="hsplit" role="separator" aria-orientation="horizontal" aria-label="调整对话高度"></div>
          <section class="chat" id="chat" aria-label="Agent 对话">
            <header class="chat-head">
              <span class="chat-title">${icon('spark')}Agent</span>
              <span class="chip red" id="chat-running" hidden><span class="dot"></span>运行中</span>
              <span class="muted small chat-sub">整个项目共用一段对话，所有人都能看到</span>
              <span class="grow"></span>
              <button class="btn ghost sm" id="chat-toggle" aria-expanded="true" title="收起或展开">${icon('chevron')}</button>
            </header>
            <ol class="chat-log" id="chat-log"></ol>
            <form class="chat-input" id="chat-form">
              <div class="chat-chips">${PRESETS.map(([f, r]) => `<button type="button" data-say="把“${esc(f)}”替换为“${esc(r)}”">${esc(f)} → ${esc(r)}</button>`).join('')}<button type="button" data-say="停止">停止</button><button type="button" data-say="撤回">撤回</button></div>
              <div class="chat-box">
                <textarea id="chat-text" rows="1" maxlength="2000" placeholder="告诉 agent 要改什么，例如：把“方法”替换为“分析框架”（Enter 发送，Shift + Enter 换行）"></textarea>
                <button class="btn primary" type="submit" title="发送">${icon('send')}</button>
              </div>
            </form>
          </section>
        </div>
        <div class="splitter" id="splitter" role="separator" aria-orientation="vertical" aria-label="调整宽度" tabindex="0"></div>
        <div class="pdf-pane">
          <div class="pdf-head">
            <span class="chip" id="c-status">尚未编译</span>
            <span class="muted small num" id="c-meta"></span>
            <span class="grow"></span>
            <button class="btn ghost sm" id="pdf-src" aria-pressed="true" title="在 PDF 上按作者标色，悬停查看是谁写的">${icon('source')}<span>来源</span></button>
            <button class="btn ghost sm" id="issues-btn" aria-pressed="false">${icon('alert')}<span>日志</span><span class="count" id="issues-count" hidden></span></button>
            <button class="btn ghost sm" data-zoom="out" title="缩小">−</button>
            <button class="btn ghost sm zoom" data-zoom="fit" id="zoom-label" title="适应宽度">适应宽度</button>
            <button class="btn ghost sm" data-zoom="in" title="放大">+</button>
          </div>
          <div class="issues" id="issues" hidden></div>
          <div class="pdf" id="pdf"><div class="pdf-empty">编译后在这里显示 PDF</div></div>
        </div>
      </section>
      <aside class="ws-right" aria-label="面板">
        <div class="tabs" role="tablist">
          <button role="tab" data-tab="sign" aria-selected="false">${icon('pen')}签署<span class="count" id="sign-count" hidden></span></button>
          <button role="tab" data-tab="source" aria-selected="true">${icon('source')}来源</button>
          <button role="tab" data-tab="history" aria-selected="false">${icon('history')}历史</button>
          <button role="tab" data-tab="people" aria-selected="false">${icon('users')}成员</button>
          <span class="grow"></span><button class="btn ghost sm tabs-hide" data-hide="right" title="隐藏右栏 ⌘/Ctrl + Alt + B">${icon('chevronRight')}</button>
        </div>
        <section class="pane" data-pane="sign" hidden><div id="sign"></div></section>
        <section class="pane" data-pane="source"><div id="source"></div></section>
        <section class="pane" data-pane="history" hidden><div id="history"></div></section>
        <section class="pane" data-pane="people" hidden><div id="people"></div></section>
      </aside>
    </div>
  </div>`

  const $ = <T extends HTMLElement = HTMLElement>(sel: string) => app.querySelector<T>(sel)!
  const body = $('#body')
  const center = $('#center')
  let activeTab = 'source'

  // ------------------------------------------------------------ Yjs room
  const ydoc = new Y.Doc({ gc: false })
  const session = await api(`/v1/docs/${encodeURIComponent(docId)}/sessions`, {})
  const provider = new WebsocketProvider(wsBase(), docId, ydoc, { params: { session: session.session_id, auth: session.auth }, disableBc: true, maxBackoffTime: 4000 })
  provider.awareness.setLocalStateField('user', { id: me.id, name: me.name, color: myColor, colorLight: myColor + '38' })
  let synced = false

  const ed = createEditor($('#editor'), {
    awareness: provider.awareness,
    onCompile: () => compile(),
    onCursor: (l, c) => ($('#cursor').textContent = `${l}:${c}`),
  })
  const pdf = new PdfViewer($('#pdf'))
  pdf.onZoom = (label) => ($('#zoom-label').textContent = label)

  // ------------------------------------------------------------ chrome
  // side panels: toggle from the top bar, from the panels themselves, or with ⌘B / ⌘⌥B; remembered
  const narrow = () => matchMedia('(max-width: 1180px)').matches
  const leftShown = () => (narrow() ? body.classList.contains('show-left') : !body.classList.contains('no-left'))
  const rightShown = () => !body.classList.contains('no-right')
  const paintSides = () => {
    $('#toggle-left').setAttribute('aria-pressed', String(leftShown()))
    $('#toggle-right').setAttribute('aria-pressed', String(rightShown()))
  }
  const setLeft = (on: boolean) => {
    body.classList.toggle(narrow() ? 'show-left' : 'no-left', narrow() ? on : !on)
    if (!narrow()) localStorage.setItem('inktrace.left', on ? '1' : '0')
    paintSides()
  }
  const setRight = (on: boolean) => {
    body.classList.toggle('no-right', !on)
    localStorage.setItem('inktrace.right', on ? '1' : '0')
    paintSides()
    if (on) refreshTab()
  }
  $('#toggle-left').onclick = () => setLeft(!leftShown())
  $('#toggle-right').onclick = () => setRight(!rightShown())
  app.querySelectorAll<HTMLButtonElement>('[data-hide]').forEach((b) => (b.onclick = () => (b.dataset.hide === 'left' ? setLeft(false) : setRight(false))))
  const onSideKeys = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'b' || e.shiftKey) return
    e.preventDefault()
    if (e.altKey) setRight(!rightShown())
    else setLeft(!leftShown())
  }
  window.addEventListener('keydown', onSideKeys, true)
  if (localStorage.getItem('inktrace.left') === '0' && !narrow()) body.classList.add('no-left')
  const rightPref = localStorage.getItem('inktrace.right')
  if (rightPref === '0' || (rightPref === null && matchMedia('(max-width: 1400px)').matches)) body.classList.add('no-right')
  paintSides()
  $('#dl').onclick = (e) => (e.stopPropagation(), toggleMenu($('#dl-menu')))
  $('#compile-more').onclick = (e) => (e.stopPropagation(), paintCompileMenu(), toggleMenu($('#compile-menu')))
  $('#share').onclick = () => membersDialog()
  $('#role-chip').textContent = ROLE_LABEL[myRole] ?? myRole
  $('#role-chip').classList.add('role-' + myRole)
  accountButton($('#acct'), go, { compact: true })
  const loadMembers = async () => {
    const r = await api<{ members: Member[] }>(`/v1/projects/${encodeURIComponent(projectId)}/members`).catch(() => null)
    if (r) members = r.members
  }
  const membersDialog = async () => {
    await loadMembers()
    const own = myRole === 'owner'
    const roleOpts = (cur: string) => (['owner', 'editor', 'signer', 'viewer'] as const).map((r) => `<option value="${r}"${r === cur ? ' selected' : ''}>${ROLE_LABEL[r]}</option>`).join('')
    const m = modal(
      '成员与分享',
      `<div class="members">
        <div class="share-link"><input class="field" readonly value="${esc(location.origin + location.pathname)}"><button class="btn" data-copy>${icon('share')}复制链接</button></div>
        <p class="muted small" style="margin:0">只有项目成员能打开这个链接。角色：所有者可管理成员；编辑可以修改和指派 agent；签署人只能查看和签字盖章；查看只能看。</p>
        <ul class="member-list"></ul>
        ${own ? `<div class="member-add"><input class="field" data-login placeholder="对方的用户名或邮箱（需要先注册）" spellcheck="false"><select class="field" data-role>${roleOpts('editor')}</select><button class="btn primary" data-add>${icon('plus')}添加</button></div>` : ''}
        <p class="muted small" data-err style="margin:0"></p>
      </div>`,
      `<button class="btn primary" data-close>完成</button>`,
    )
    const list = m.root.querySelector<HTMLElement>('.member-list')!
    const paint = () => {
      list.innerHTML = members
        .map(
          (x) => `<li><span class="avatar" style="--c:${userColor(x.user_id)}">${esc(initials(x.name))}</span><span class="who"><b>${esc(x.name)}</b>${x.user_id === me.id ? '（你）' : ''}<span class="muted small"> @${esc(x.login ?? '')}</span></span>
            ${own && x.user_id !== me.id ? `<select class="field" data-set="${esc(x.user_id)}" data-login="${esc(x.login ?? '')}">${roleOpts(x.role)}</select><button class="btn ghost sm" data-remove="${esc(x.user_id)}" title="移出项目">${icon('x')}</button>` : `<span class="chip role-${x.role}">${ROLE_LABEL[x.role]}</span>`}</li>`,
        )
        .join('')
    }
    paint()
    const err = m.root.querySelector<HTMLElement>('[data-err]')!
    const act = async (fn: () => Promise<{ members: Member[] }>) => {
      try {
        members = (await fn()).members
        err.textContent = ''
        paint()
      } catch (e) {
        err.textContent = e instanceof ApiError ? e.message : String(e)
      }
    }
    m.root.querySelector<HTMLButtonElement>('[data-copy]')!.onclick = async () => {
      await navigator.clipboard.writeText(location.origin + location.pathname).catch(() => {})
      toast('链接已复制。先把对方加为成员，对方登录后才能打开。')
    }
    m.root.querySelector<HTMLButtonElement>('[data-add]')?.addEventListener('click', () =>
      act(() => api(`/v1/projects/${encodeURIComponent(projectId)}/members`, { login: m.root.querySelector<HTMLInputElement>('[data-login]')!.value.trim(), role: m.root.querySelector<HTMLSelectElement>('[data-role]')!.value })),
    )
    list.addEventListener('change', (e) => {
      const sel = (e.target as HTMLElement).closest<HTMLSelectElement>('[data-set]')
      if (sel) act(() => api(`/v1/projects/${encodeURIComponent(projectId)}/members`, { login: sel.dataset.login, role: sel.value }))
    })
    list.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-remove]')
      if (b) act(() => api(`/v1/projects/${encodeURIComponent(projectId)}/members/remove`, { user_id: b.dataset.remove }))
    })
  }
  const setView = (v: string) => {
    center.dataset.view = v
    app.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)))
    localStorage.setItem('inktrace.view', v)
  }
  app.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => (b.onclick = () => setView(b.dataset.view!)))
  setView(localStorage.getItem('inktrace.view') ?? (matchMedia('(max-width: 900px)').matches ? 'editor' : 'split'))
  app.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) =>
    b.addEventListener('click', () => {
      activeTab = b.dataset.tab!
      body.classList.remove('no-right')
      paintSides()
      app.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((x) => x.setAttribute('aria-selected', String(x === b)))
      app.querySelectorAll<HTMLElement>('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== activeTab))
      refreshTab()
    }),
  )
  app.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const g = t.closest<HTMLElement>('[data-go]')
    if (g) {
      e.preventDefault()
      go(g.dataset.go!)
    }
    const loc = t.closest<HTMLElement>('[data-locate]')
    if (loc) {
      const [fid, off, end] = loc.dataset.locate!.split(':')
      openFile(fid, off ? Number(off) : undefined, end ? Number(end) : undefined)
    }
    const line = t.closest<HTMLElement>('[data-line]')
    if (line) openLine(line.dataset.path!, Number(line.dataset.line))
  })

  // splitter
  const savedSplit = Number(localStorage.getItem('inktrace.split') ?? 50)
  center.style.setProperty('--ed', `${Math.min(80, Math.max(20, savedSplit))}%`)
  const splitter = $('#splitter')
  splitter.addEventListener('pointerdown', (e) => {
    splitter.setPointerCapture(e.pointerId)
    center.classList.add('dragging')
    const box = center.getBoundingClientRect()
    const move = (ev: PointerEvent) => {
      const pct = Math.min(80, Math.max(20, ((ev.clientX - box.left) / box.width) * 100))
      center.style.setProperty('--ed', pct.toFixed(1) + '%')
    }
    const up = () => {
      center.classList.remove('dragging')
      localStorage.setItem('inktrace.split', String(parseFloat(center.style.getPropertyValue('--ed'))))
      splitter.removeEventListener('pointermove', move)
      splitter.removeEventListener('pointerup', up)
    }
    splitter.addEventListener('pointermove', move)
    splitter.addEventListener('pointerup', up)
  })

  // ------------------------------------------------------------ connection
  const setConn = (cls: 'ok' | 'warn' | 'bad' | '', text: string) => {
    const el = $('#conn')
    el.className = 'pill ' + cls
    el.querySelector('.txt')!.textContent = text
  }
  let wsStatus = 'connecting'
  let saved = ''
  const paintConn = () => {
    if (wsStatus === 'connected' && synced) setConn('ok', saved || '已同步')
    else if (wsStatus === 'disconnected') setConn('warn', '已断开，正在重连…')
    else setConn('', '连接中…')
  }
  provider.on('status', (e: { status: string }) => {
    wsStatus = e.status
    paintConn()
  })
  provider.on('connection-close', (e: any) => {
    if (e?.code === 4403) {
      provider.shouldConnect = false
      setConn('bad', '写入被拒绝')
      toast('服务端拒绝了这次连接的写入。请刷新页面。', 'err', 8000)
    }
  })
  const pollStatus = async () => {
    const r = await api(`/v1/docs/${docId}`).catch(() => null)
    if (!r) return
    const s = r.status
    saved = !s.healthy ? '保存异常' : s.seq === s.persisted_seq ? '已保存' : '保存中…'
    paintConn()
  }
  every(2500, pollStatus)

  // ------------------------------------------------------------ presence
  let online: Array<{ id: string; name: string; color: string }> = []
  const renderPresence = () => {
    const seen = new Map<string, { id: string; name: string; color: string }>()
    for (const [, s] of provider.awareness.getStates()) {
      const u = (s as any)?.user
      if (u?.id && !seen.has(u.id)) seen.set(u.id, { id: u.id, name: String(u.name ?? '成员'), color: String(u.color ?? userColor(u.id)) })
    }
    online = [...seen.values()]
    $('#presence').innerHTML =
      online
        .slice(0, 6)
        .map((p) => `<span class="avatar" style="--c:${esc(p.color)}" title="${esc(p.name)}${p.id === me.id ? '（你）' : ''}">${esc(initials(p.name))}</span>`)
        .join('') + (online.length > 6 ? `<span class="avatar" style="--c:#6e609c">+${online.length - 6}</span>` : '')
    if (activeTab === 'people') renderPeople()
  }
  provider.awareness.on('change', renderPresence)

  // ------------------------------------------------------------ files
  let currentId: string | null = null
  let selectedFolder = ''
  const collapsed = new Set<string>()
  const undoManagers = new Map<string, Y.UndoManager>()
  const viewState = new Map<string, { scrollTop: number; anchor: number }>()
  const fileKey = 'inktrace.file.' + docId

  const renderCrumbs = () => {
    const e = currentId ? fileById(ydoc, currentId) : null
    $('#crumb-file').textContent = e?.path ?? ''
    $('#ed-path').textContent = e?.path ?? ''
    $('#main-chip').hidden = !e || mainFile(ydoc)?.id !== e.id
  }

  const renderTree = () => {
    const files = entries(ydoc)
    const main = mainFile(ydoc)?.id
    const rows: string[] = []
    const opened = new Set<string>()
    for (const f of files) {
      const segs = f.path.split('/')
      let hidden = false
      for (let d = 0; d < segs.length - 1; d++) {
        const folder = segs.slice(0, d + 1).join('/')
        if (!opened.has(folder)) {
          opened.add(folder)
          const parentHidden = [...collapsed].some((c) => folder !== c && folder.startsWith(c + '/'))
          if (!parentHidden) {
            rows.push(`<li style="--d:${d}"><button class="row folder" data-folder="${esc(folder)}" aria-expanded="${!collapsed.has(folder)}" aria-current="${selectedFolder === folder}">${icon(collapsed.has(folder) ? 'folder' : 'folderOpen')}<span class="name">${esc(segs[d])}</span></button></li>`)
          }
        }
        if (collapsed.has(folder)) hidden = true
      }
      if (hidden) continue
      const d = segs.length - 1
      const isMain = f.id === main
      rows.push(`<li style="--d:${d}" class="${f.id === currentId ? 'cur' : ''}">
        <button class="row" data-open="${esc(f.id)}" aria-current="${f.id === currentId}" title="${esc(f.path)}">${fileIcon(f.path)}<span class="name">${esc(segs[d])}</span>${isMain ? '<span class="main-dot" title="主文件">主</span>' : ''}</button>
        <span class="acts"${canEdit ? '' : ' hidden'}>
          ${f.text && extOf(f.path) === 'tex' && !isMain ? `<button class="btn ghost xs" data-fact="main" data-id="${esc(f.id)}" title="设为主文件">${icon('star')}</button>` : ''}
          <button class="btn ghost xs" data-fact="rename" data-id="${esc(f.id)}" title="重命名或移动">${icon('edit')}</button>
          ${isMain ? '' : `<button class="btn ghost xs" data-fact="delete" data-id="${esc(f.id)}" title="删除">${icon('trash')}</button>`}
        </span></li>`)
    }
    $('#tree').innerHTML = rows.join('') || '<li class="muted small" style="padding:6px 12px">还没有文件</li>'
  }

  const showEditor = (on: boolean) => {
    $('#editor').hidden = !on
    $('#blob').hidden = on
    $('#authors').hidden = !on
  }

  const openFile = (id: string, at?: number, end?: number) => {
    const e = fileById(ydoc, id)
    if (!e) return
    if (currentId && currentId !== id && !$('#editor').hidden) viewState.set(currentId, ed.state())
    const same = currentId === id && !$('#editor').hidden
    currentId = id
    localStorage.setItem(fileKey, id)
    const segs = e.path.split('/')
    selectedFolder = segs.slice(0, -1).join('/')
    if (e.text) {
      showEditor(true)
      if (!same) {
        let um = undoManagers.get(id)
        if (!um) undoManagers.set(id, (um = new Y.UndoManager(e.text)))
        const vs = viewState.get(id)
        ed.open(e.text, um, { readOnly: !canEdit, scrollTop: at === undefined ? vs?.scrollTop : undefined, anchor: at ?? vs?.anchor })
        applyDiagnostics()
        scheduleMarks(0)
      }
      if (at !== undefined) requestAnimationFrame(() => ed.reveal(at, end))
    } else {
      showEditor(false)
      ed.close()
      const raw = withToken(`/v1/docs/${docId}/files/${encodeURIComponent(e.id)}/raw`)
      const mime = e.blob?.mime ?? ''
      $('#blob').innerHTML = IMAGE.test(mime)
        ? `<div class="blob-img"><img src="${esc(raw)}" alt="${esc(e.path)}"></div><p class="muted small">${esc(e.path)} · ${((e.blob?.bytes ?? 0) / 1024).toFixed(1)} KB</p>`
        : mime === 'application/pdf'
          ? `<iframe class="blob-pdf" src="${esc(raw)}" title="${esc(e.path)}"></iframe>`
          : `<div class="canvas-msg"><div><h3>${esc(e.path.split('/').pop())}</h3><p>二进制文件，不能在这里编辑。</p><p><a href="${esc(raw)}&download=1">下载</a></p></div></div>`
    }
    renderTree()
    renderCrumbs()
  }

  const openLine = (path: string, line: number) => {
    const e = fileByPath(ydoc, path)
    if (!e?.text) return toast(`没有找到 ${path}`, 'err')
    const text = e.text.toString()
    let off = 0
    for (let l = 1; l < line && off >= 0; l++) off = text.indexOf('\n', off) + 1
    if (off < 0) off = text.length
    const eol = text.indexOf('\n', off)
    openFile(e.id, off, eol < 0 ? text.length : eol)
  }

  $('#tree').addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement
    const act = t.closest<HTMLElement>('[data-fact]')
    if (act) return fileAction(act.dataset.fact!, act.dataset.id!)
    const f = t.closest<HTMLElement>('[data-folder]')
    if (f) {
      const p = f.dataset.folder!
      if (collapsed.has(p)) collapsed.delete(p)
      else if (selectedFolder === p) collapsed.add(p)
      selectedFolder = p
      return renderTree()
    }
    const o = t.closest<HTMLElement>('[data-open]')
    if (o) openFile(o.dataset.open!)
  })

  const pathModal = (title: string, value: string, okLabel: string, onOk: (p: string) => string | null) => {
    const m = modal(
      title,
      `<label class="lbl" for="path-in">文件路径（可以包含文件夹，例如 sections/intro.tex）</label><input class="field" id="path-in" value="${esc(value)}" spellcheck="false"><p class="muted small" id="path-err" style="margin:0"></p>`,
      `<button class="btn" data-close>取消</button><button class="btn primary" id="path-ok">${esc(okLabel)}</button>`,
    )
    const input = m.root.querySelector<HTMLInputElement>('#path-in')!
    input.focus()
    const dot = value.lastIndexOf('.')
    input.setSelectionRange(value.lastIndexOf('/') + 1, dot > value.lastIndexOf('/') ? dot : value.length)
    const ok = () => {
      const err = onOk(input.value)
      if (err) m.root.querySelector('#path-err')!.textContent = err
      else m.close()
    }
    m.root.querySelector<HTMLButtonElement>('#path-ok')!.onclick = ok
    input.onkeydown = (e) => e.key === 'Enter' && ok()
  }

  const fileAction = (act: string, id: string) => {
    const e = fileById(ydoc, id)
    if (!e) return
    if (act === 'main') {
      ydoc.transact(() => setMain(ydoc, id))
      toast(`主文件改为 ${e.path}`)
      compile()
    }
    if (act === 'rename') {
      pathModal('重命名或移动', e.path, '保存', (input) => {
        const p = normalizePath(input)
        if (!p) return '路径不合法'
        if (p === e.path) return null
        if (fileByPath(ydoc, p)) return '已经有同名文件'
        ydoc.transact(() => renameFile(ydoc, id, p))
        return null
      })
    }
    if (act === 'delete') {
      const m = modal('删除文件', `<p>删除 <strong>${esc(e.path)}</strong>？</p><p class="muted small">删除会记入历史；文件里每个字的来源记录仍保留在服务端。</p>`, `<button class="btn" data-close>取消</button><button class="btn danger" id="del-ok">删除</button>`)
      m.root.querySelector<HTMLButtonElement>('#del-ok')!.onclick = () => {
        ydoc.transact(() => deleteFile(ydoc, id))
        m.close()
        if (currentId === id) {
          const main = mainFile(ydoc)
          if (main) openFile(main.id)
        }
      }
    }
  }

  $('#new-file').onclick = () => {
    const dir = selectedFolder ? selectedFolder + '/' : ''
    pathModal('新建文件', dir + 'untitled.tex', '创建', (input) => {
      const p = normalizePath(input)
      if (!p) return '路径不合法'
      if (fileByPath(ydoc, p)) return '已经有同名文件'
      let id = ''
      ydoc.transact(() => (id = createTextFile(ydoc, p, extOf(p) === 'tex' ? `% ${p}\n` : '')))
      setTimeout(() => openFile(id), 0)
      return null
    })
  }
  const uploadInput = $<HTMLInputElement>('#upload-input')
  $('#upload').onclick = () => uploadInput.click()
  const uploadFiles = async (list: FileList | File[]) => {
    const dir = selectedFolder ? selectedFolder + '/' : ''
    for (const f of Array.from(list)) {
      const p = normalizePath(dir + f.name)
      if (!p) {
        toast(`文件名不合法：${f.name}`, 'err')
        continue
      }
      const exists = !!fileByPath(ydoc, p)
      try {
        await uploadFile(`/v1/docs/${docId}/files?path=${encodeURIComponent(p)}${exists ? '&overwrite=1' : ''}`, f)
        toast(`已上传 ${p}`)
      } catch (err) {
        toast(err instanceof ApiError ? err.message : String(err), 'err')
      }
    }
  }
  uploadInput.onchange = () => {
    if (uploadInput.files?.length) uploadFiles(uploadInput.files)
    uploadInput.value = ''
  }
  $('.ws-left').addEventListener('dragover', (e) => (e.preventDefault(), $('.ws-left').classList.add('drop-over')))
  $('.ws-left').addEventListener('dragleave', () => $('.ws-left').classList.remove('drop-over'))
  $('.ws-left').addEventListener('drop', (e) => {
    e.preventDefault()
    $('.ws-left').classList.remove('drop-over')
    if (e.dataTransfer?.files.length) uploadFiles(e.dataTransfer.files)
  })

  // ------------------------------------------------------------ outline
  let outlineJson = ''
  const renderOutline = () => {
    const items = outline(ydoc)
    const json = JSON.stringify(items.map((o) => [o.fileId, o.offset, o.level, o.title]))
    if (json === outlineJson) return
    outlineJson = json
    const min = Math.min(...items.map((o) => o.level), 1)
    $('#outline').innerHTML = items.length
      ? items.map((o) => `<li><button class="l${Math.min(3, o.level - min + 1)}" data-locate="${esc(o.fileId)}:${o.offset}" title="${esc(o.path)}:${o.line}">${esc(o.title)}</button></li>`).join('')
      : '<li class="muted small" style="padding:4px 12px">没有 \\section 等章节命令</li>'
  }

  // ------------------------------------------------------------ actors and authorship
  const actors = new Map<number, Actor>()
  let actorsLoaded = 0
  const loadActors = async () => {
    const r = await api(`/v1/docs/${docId}/actors`).catch(() => null)
    if (!r) return
    actors.clear()
    for (const a of r.actors as Actor[]) actors.set(Number(a.client_id), a)
    actorsLoaded = Date.now()
  }
  const keyOf = (client: number): string => {
    const a = actors.get(client)
    if (!a) return client === ydoc.clientID ? 'u:' + me.id : 'unknown'
    if (a.kind === 'system') return 'orig'
    if (a.kind === 'human') return 'u:' + a.user_id
    if (a.kind === 'agent') return 't:' + a.task_id
    return 'r'
  }
  const describeKey = (key: string): { label: string; color: string; cls: string } => {
    if (key === 'orig') return { label: '原稿', color: '#3d2a75', cls: '' }
    if (key === 'unknown') return { label: '未知来源', color: '#6e609c', cls: '' }
    if (key === 'r') return { label: '撤回时恢复', color: REVERT_COLOR, cls: 'revert' }
    if (key.startsWith('t:')) {
      const a = [...actors.values()].find((x) => 't:' + x.task_id === key)
      return { label: `agent · ${a?.task_title ?? '任务'} · 责任人 ${a?.user_name ?? '—'}`, color: AGENT_COLOR, cls: 'agent' }
    }
    const uid = key.slice(2)
    const a = [...actors.values()].find((x) => x.user_id === uid && x.kind === 'human')
    return { label: (a?.user_name ?? (uid === me.id ? me.name : '成员')) + (uid === me.id ? '（你）' : ''), color: userColor(uid), cls: 'human' }
  }
  const unknownClients = (runs: Run[]) => runs.some((r) => !actors.has(r.client) && r.client !== ydoc.clientID)

  let showAuthors = localStorage.getItem('inktrace.authors') === '1'
  let marksTimer = 0
  const paintAuthorsBtn = () => $('#authors').setAttribute('aria-pressed', String(showAuthors))
  const refreshMarks = async () => {
    const e = currentId ? fileById(ydoc, currentId) : null
    if (!showAuthors || !e?.text) return ed.setAuthorMarks([])
    let runs = textRuns(e.text)
    if (unknownClients(runs) && Date.now() - actorsLoaded > 1500) {
      await loadActors()
      runs = textRuns(e.text)
    }
    const marks: AuthorMark[] = []
    for (const r of runs) {
      const k = keyOf(r.client)
      if (k === 'orig') continue
      const d = describeKey(k)
      marks.push({ from: r.start, to: r.end, cls: 'cm-auth-' + (d.cls || 'other'), color: d.color, title: d.label })
    }
    ed.setAuthorMarks(marks)
  }
  const scheduleMarks = (ms = 250) => {
    clearTimeout(marksTimer)
    marksTimer = window.setTimeout(refreshMarks, ms)
  }
  $('#authors').onclick = () => {
    showAuthors = !showAuthors
    localStorage.setItem('inktrace.authors', showAuthors ? '1' : '0')
    paintAuthorsBtn()
    scheduleMarks(0)
  }
  paintAuthorsBtn()

  // ------------------------------------------------------------ who wrote what, on the PDF
  let showPdfMarks = localStorage.getItem('inktrace.pdfmarks') !== '0'
  let pdfMarksTimer = 0
  const paintPdfSrc = () => $('#pdf-src').setAttribute('aria-pressed', String(showPdfMarks))
  const authorMarks = async (): Promise<PdfMark[]> => {
    const marks: PdfMark[] = []
    if (!showPdfMarks) return marks
    let files = attributeFiles(ydoc)
    if (files.some((f) => unknownClients(f.runs)) && Date.now() - actorsLoaded > 1500) {
      await loadActors()
      files = attributeFiles(ydoc)
    }
    const proj = projectDocument(ydoc)
    const ptext = pdfText(pdf.pageTexts)
    for (const f of files) {
      for (const r of f.runs) {
        const k = keyOf(r.client)
        if (k === 'orig') continue
        const pr = projectRange(proj, f.id, r.start, r.end)
        if (!pr) continue
        const hit = locate(proj.text, ptext.text, pr[0], pr[1])
        if (!hit) continue
        const d = describeKey(k)
        const line = f.runs.length ? (fileById(ydoc, f.id)?.text?.toString() ?? '').slice(0, r.start).split('\n').length : 1
        const title = `<b style="color:${d.color}">${esc(d.label)}</b><span>${esc(f.path)}:${line} · 点击跳到源码</span>`
        for (const sg of segments(ptext, hit[0], hit[1])) marks.push({ ...sg, color: d.color, cls: 'auth ' + (d.cls || 'other'), title, data: { kind: 'author', fileId: f.id, start: r.start, end: r.end } })
      }
    }
    return marks
  }
  const refreshPdfMarks = async () => {
    if (!pdf.pageTexts.length) return
    pdf.setMarks([...(await authorMarks()), ...spotMarks()])
  }
  const schedulePdfMarks = (ms = 500) => {
    clearTimeout(pdfMarksTimer)
    pdfMarksTimer = window.setTimeout(refreshPdfMarks, ms)
  }
  pdf.onLoaded = () => schedulePdfMarks(0)
  pdf.onMarkClick = (m) => {
    const d = m.data as { kind: string; fileId: string; start: number; end: number }
    if (d?.kind === 'author') openFile(d.fileId, d.start, d.end)
    else onSpotClick(m)
  }
  const onSpotClick = (m: PdfMark) => {
    const d = m.data as { spotId: string }
    const s = findSignSpots(ydoc).find((x) => x.id === d.spotId)
    if (!s) return
    if (s.kind === 'date') return toast('日期会在签字时自动填写。')
    if (s.signed) return locateSpot(s.id)
    startSign(s.id)
  }
  $('#pdf-src').onclick = () => {
    showPdfMarks = !showPdfMarks
    localStorage.setItem('inktrace.pdfmarks', showPdfMarks ? '1' : '0')
    paintPdfSrc()
    schedulePdfMarks(0)
  }
  paintPdfSrc()

  // ------------------------------------------------------------ signatures (each one a person, a face check and a time)
  interface SigRecord {
    id: string
    event: 'sign' | 'revoke'
    ref_id: string | null
    user_id: string
    user_name: string | null
    user_login: string | null
    spot_id: string
    label: string
    kind: string
    path: string
    sha256: string
    photo_sha256: string | null
    has_photo: boolean
    face_score: number | null
    doc_sha256: string
    revision: number
    signed_at: string
    signed_at_local: string
    ip: string | null
    prev_hash: string
    record_hash: string
    removed_at: string | null
  }
  interface Chain {
    ok: boolean
    length: number
    broken_at?: number
  }
  let sigRecords: SigRecord[] = []
  let chain: Chain = { ok: true, length: 0 }
  const signerOf = (s: SignSpot) => (s.image ? [...sigRecords].reverse().find((r) => r.event === 'sign' && r.path === s.image && !r.removed_at) ?? null : null)
  const takeView = (r: { records: SigRecord[]; chain: Chain }) => {
    sigRecords = r.records
    chain = r.chain
  }
  const loadSignatures = async () => {
    const r = await api<{ records: SigRecord[]; chain: Chain }>(`/v1/docs/${docId}/signatures`).catch(() => null)
    if (r) takeView(r)
  }
  const spotMarks = (): PdfMark[] => {
    const spots = findSignSpots(ydoc)
    if (!spots.length || !pdf.pageTexts.length) return []
    const proj = projectDocument(ydoc)
    const ptext = pdfText(pdf.pageTexts)
    const out: PdfMark[] = []
    // labels repeat ("日期：", two parties' "签字："), and multi-column signature blocks
    // reorder text in the PDF: the n-th label with the same text gets the n-th occurrence
    const nth = new Map<string, number>()
    const occurrences = (frag: string) => {
      const at: number[] = []
      for (let i = ptext.text.indexOf(frag); i >= 0; i = ptext.text.indexOf(frag, i + 1)) at.push(i)
      return at
    }
    const total = new Map<string, number>()
    for (const s of spots) {
      const pr = projectRange(proj, s.fileId, s.labelStart, s.labelEnd)
      if (pr) total.set(proj.text.slice(pr[0], pr[1]), (total.get(proj.text.slice(pr[0], pr[1])) ?? 0) + 1)
    }
    for (const s of spots) {
      const pr = projectRange(proj, s.fileId, s.labelStart, s.labelEnd)
      if (!pr) continue
      const frag = proj.text.slice(pr[0], pr[1])
      const k = nth.get(frag) ?? 0
      nth.set(frag, k + 1)
      const occ = occurrences(frag)
      const hit: [number, number] | null = occ.length === total.get(frag) ? [occ[k], occ[k] + frag.length] : locate(proj.text, ptext.text, pr[0], pr[1])
      const segs = hit ? segments(ptext, hit[0], hit[1]) : []
      if (!segs.length) continue
      const rec = signerOf(s)
      const todo = !s.signed && s.kind !== 'date'
      const color = s.signed ? '#3bffb0' : s.kind === 'date' ? '#05d9e8' : '#fee440'
      const label = s.signed ? `已签 · ${rec?.user_name ?? ''}` : s.kind === 'seal' ? '在此盖章' : s.kind === 'date' ? '签字时自动填日期' : '在此签字'
      const title = s.signed
        ? `<b style="color:${color}">${esc(s.label)} · ${s.kind === 'seal' ? '已盖章' : '已签'}</b><span>${esc(rec?.user_name ?? '')}${rec?.user_login ? ' @' + esc(rec.user_login) : ''}</span><span>${esc(rec?.signed_at_local ?? '')}</span><span>人脸核验 ${rec?.face_score != null ? '通过 · 相似度 ' + rec.face_score.toFixed(2) : '—'} · 记录 #${esc(rec?.id.slice(1, 9) ?? '')}</span>`
        : `<b style="color:${color}">${esc(s.label)}</b><span>${todo ? (canSign ? '点击' + (s.kind === 'seal' ? '盖章' : '签字') + '（需要刷脸）' : '你在这个项目里不能签署') : '签字时自动填写'}</span>`
      out.push({ ...(s.below ? segs[0] : segs[segs.length - 1]), mode: s.below ? 'below' : 'after', color, cls: `spot ${s.signed ? 'done' : todo ? 'todo' : 'date'}`, label, title, data: { kind: 'spot', spotId: s.id } })
    }
    return out
  }
  const locateSpot = (id: string) => {
    const s = findSignSpots(ydoc).find((x) => x.id === id)
    if (!s) return
    openFile(s.fileId, s.labelStart, s.blankEnd)
    pdf.reveal((m) => (m.data as any)?.spotId === id)
  }
  /** Every signature, seal and withdrawal needs the person's own face, freshly. */
  const faceCheck = async (what: string): Promise<string | null> => {
    let m = await loadMe(true)
    if (!m.face_enrolled) {
      toast('签署前需要先登记本人人脸')
      if (!(await enrollFace())) return null
      m = await loadMe(true)
    }
    return captureFace({
      title: '刷脸确认本人',
      note: `你正在以「${m.name}」的身份${what}。照片会和你登记的人脸比对，并作为签署证据保存，只有你本人和项目所有者能查看。`,
      confirm: '确认并签署',
    })
  }
  const withFace = async <T,>(what: string, send: (photo: string) => Promise<T>): Promise<T | null> => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const photo = await faceCheck(what)
      if (!photo) return null
      try {
        return await send(photo)
      } catch (err) {
        toast(err instanceof ApiError ? err.message : String(err), 'err', 8000)
        if (!(err instanceof ApiError) || ![403, 422].includes(err.status) || /只能撤销|没有签署权限/.test(err.message)) return null
      }
    }
    return null
  }
  const startSign = async (id: string) => {
    const s = findSignSpots(ydoc).find((x) => x.id === id)
    if (!s || s.signed) return
    if (!canSign) return toast('你在这个项目里不能签署', 'err')
    const verb = s.kind === 'seal' ? '盖章' : '签字'
    const png = await signatureDialog({ title: `${verb} · ${s.label}`, kind: s.kind === 'seal' ? 'seal' : 'sign', name: me.name })
    if (!png) return
    const r = await withFace(`在「${s.label}」${verb}`, (photo) => api<{ records: SigRecord[]; chain: Chain; dated: boolean }>(`/v1/docs/${docId}/sign`, { spot_id: id, image: png, photo }))
    if (!r) return
    takeView(r)
    toast(`已${verb}：本人核验通过${r.dated ? '，并填写了日期' : ''}，正在重新编译`)
    renderSign()
    compile()
  }
  const unsign = async (id: string) => {
    const s = findSignSpots(ydoc).find((x) => x.id === id)
    if (!s) return
    const r = await withFace(`撤销「${s.label}」的${s.kind === 'seal' ? '印章' : '签名'}`, (photo) => api<{ records: SigRecord[]; chain: Chain }>(`/v1/docs/${docId}/unsign`, { spot_id: id, photo }))
    if (!r) return
    takeView(r)
    toast('已撤销：撤销本身也记入了签署证据链')
    renderSign()
    compile()
  }
  const evidenceDialog = () => {
    const rows = sigRecords
      .map((r, i) => {
        const photo = r.has_photo && (r.user_id === me.id || myRole === 'owner') ? `<a href="${esc(withToken(`/v1/docs/${docId}/evidence/${r.id}/photo`))}" target="_blank" rel="noopener">核验照片</a>` : r.has_photo ? '<span class="muted">仅本人和所有者可见</span>' : ''
        return `<tr class="${chain.ok || (chain.broken_at ?? 1e9) > i ? '' : 'bad'}">
          <td class="num">${i + 1}</td>
          <td><b>${r.event === 'sign' ? (r.kind === 'seal' ? '盖章' : '签字') : '撤销'}</b><div class="muted small">${esc(r.label)}</div></td>
          <td>${esc(r.user_name ?? '')}<div class="muted small">@${esc(r.user_login ?? '')}</div></td>
          <td class="num">${esc(r.signed_at_local)}<div class="muted small">${esc(r.signed_at)}</div></td>
          <td class="num">${r.face_score != null ? r.face_score.toFixed(2) : '—'}<div class="small">${photo}</div></td>
          <td class="hash" title="文档内容 sha256">${esc(r.doc_sha256.slice(0, 12))}…</td>
          <td class="hash" title="${esc(r.record_hash)}">#${esc(r.id.slice(1, 9))}<div class="muted small">${esc(r.record_hash.slice(0, 12))}…</div></td>
        </tr>`
      })
      .join('')
    modal(
      '签署证据',
      `<div class="evidence">
        <p class="${chain.ok ? 'ok' : 'bad'}">${icon('shield')}${chain.ok ? `证据链完整：${chain.length} 条记录，逐条哈希相连，任何一条被改动都会被发现。` : `证据链校验失败：第 ${(chain.broken_at ?? 0) + 1} 条记录和存档不一致，可能被改动过。`}</p>
        <div class="ev-table"><table><thead><tr><th>#</th><th>事件</th><th>本人</th><th>时间</th><th>人脸</th><th>文档</th><th>记录</th></tr></thead><tbody>${rows || '<tr><td colspan="7" class="muted">还没有签署记录</td></tr>'}</tbody></table></div>
        <p class="muted small">每条记录包含：本人账户、服务器时间（精确到毫秒）、签名图片和核验照片的 sha256、人脸相似度、签署后整份源稿的 sha256、上一条记录的哈希。PDF 上每个签名和印章下方印有姓名、时间和记录号。</p>
      </div>`,
      `<a class="btn" href="${esc(withToken(`/v1/docs/${docId}/evidence`))}" download="signing-evidence.json">${icon('download')}下载证据（JSON）</a><button class="btn primary" data-close>关闭</button>`,
    ).root.querySelector('.modal')!.classList.add('wide')
  }
  const renderSign = () => {
    const spots = findSignSpots(ydoc)
    const need = spots.filter((s) => s.kind !== 'date')
    const done = need.filter((s) => s.signed).length
    const cnt = $('#sign-count')
    cnt.hidden = need.length === done
    cnt.textContent = String(need.length - done)
    if (activeTab !== 'sign') return
    const rows = spots
      .map((s) => {
        const rec = signerOf(s)
        const where = `<button class="link" data-spot-locate="${esc(s.id)}">${esc(s.path)}:${s.line}</button>`
        if (s.kind === 'date')
          return `<li class="spot-item date"><span class="chip">日期</span><div class="sp-main"><b>${esc(s.label)}</b><span class="muted small">签字时自动填写 · ${where}</span></div></li>`
        const mine = rec && rec.user_id === me.id
        const canUndo = s.signed && (mine || myRole === 'owner')
        return `<li class="spot-item ${s.signed ? 'done' : 'todo'}">
          <span class="chip ${s.signed ? 'ok' : 'warn'}">${s.signed ? (s.kind === 'seal' ? '已盖章' : '已签') : s.kind === 'seal' ? '待盖章' : '待签字'}</span>
          <div class="sp-main"><b>${esc(s.label)}</b>
            ${s.signed && rec ? `<span class="small sp-who">${icon('shield')}${esc(rec.user_name ?? '')} · ${esc(rec.signed_at_local)}</span><span class="muted small">人脸相似度 ${rec.face_score?.toFixed(2) ?? '—'} · 记录 #${esc(rec.id.slice(1, 9))} · ${where}</span>` : `<span class="muted small">${where}</span>`}
          </div>
          <div class="sp-acts">${s.signed ? (canUndo ? `<button class="btn ghost sm" data-unsign="${esc(s.id)}">撤销</button>` : '') : canSign ? `<button class="btn primary sm" data-sign="${esc(s.id)}">${icon('camera')}${s.kind === 'seal' ? '盖章' : '签字'}</button>` : ''}</div>
        </li>`
      })
      .join('')
    const log = sigRecords
      .slice()
      .reverse()
      .map((r) => `<li${r.removed_at ? ' class="removed"' : ''}><span class="num">${esc(r.signed_at_local.slice(5, 19))}</span> <b>${esc(r.user_name ?? '')}</b> ${r.event === 'revoke' ? '撤销了' : r.kind === 'seal' ? '盖章' : '签署了'}「${esc(r.label)}」${r.removed_at ? '<span class="muted"> · 已撤销</span>' : ''}</li>`)
      .join('')
    $('#sign').innerHTML = `
      <div class="card sign-sum">
        <div class="t-head"><strong>签署</strong><span class="chip ${need.length && done === need.length ? 'ok' : need.length ? 'warn' : ''}">${need.length ? `${done} / ${need.length}` : '无'}</span></div>
        <div class="meter" style="margin:8px 0"><i style="width:${need.length ? Math.round((100 * done) / need.length) : 0}%"></i></div>
        <p class="muted small" style="margin:0 0 8px">${need.length ? '自动找到源稿里“签字、签名、盖章、Signature”等字样后面的空白。每次签字、盖章都要本人刷脸，记下时间和证据。' : '这个项目里没有找到需要签字或盖章的地方。合同或标书里写“甲方（盖章）：____”“签字：____”这样的格式，就会自动识别。'}</p>
        ${sigRecords.length ? `<button class="chain ${chain.ok ? 'ok' : 'bad'}" data-evidence>${icon('shield')}${chain.ok ? `证据链完整 · ${chain.length} 条` : '证据链校验失败'}<span class="grow"></span>查看证据 ›</button>` : ''}
      </div>
      <ol class="spots">${rows}</ol>
      ${log ? `<div class="pane-h" style="padding:16px 0 6px">签署记录</div><ol class="sig-log">${log}</ol>` : ''}`
  }
  $('#sign').addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const a = t.closest<HTMLElement>('[data-sign]')
    if (a) return startSign(a.dataset.sign!)
    const u = t.closest<HTMLElement>('[data-unsign]')
    if (u) return unsign(u.dataset.unsign!)
    const l = t.closest<HTMLElement>('[data-spot-locate]')
    if (l) locateSpot(l.dataset.spotLocate!)
    if (t.closest('[data-evidence]')) evidenceDialog()
  })


  // ------------------------------------------------------------ compile
  let auto = localStorage.getItem('inktrace.autocompile') !== '0'
  let compiling = false
  let pending = false
  let lastCompile: CompileView | null = null
  let lastPdf = ''
  let compileTimer = 0
  const paintCompileMenu = () => {
    const c = compilerOf(ydoc)
    app.querySelector('[data-auto]')!.classList.toggle('on', auto)
    app.querySelectorAll<HTMLElement>('[data-compiler]').forEach((b) => b.classList.toggle('on', b.dataset.compiler === c))
  }
  $('#compile-menu').addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    if (t.closest('[data-auto]')) {
      auto = !auto
      localStorage.setItem('inktrace.autocompile', auto ? '1' : '0')
      toast(auto ? '已开启自动编译' : '已关闭自动编译，按 Ctrl/⌘ + S 编译')
    }
    const c = canEdit ? (t.closest<HTMLElement>('[data-compiler]')?.dataset.compiler as Compiler | undefined) : undefined
    if (c && c !== compilerOf(ydoc)) {
      ydoc.transact(() => setCompiler(ydoc, c))
      toast(`编译器改为 ${COMPILER_LABEL[c]}`)
      compile()
    }
    paintCompileMenu()
  })
  const status = (cls: string, text: string) => {
    const el = $('#c-status')
    el.className = 'chip ' + cls
    el.innerHTML = text
  }
  const compile = async () => {
    clearTimeout(compileTimer)
    if (compiling) {
      pending = true
      return
    }
    compiling = true
    $('#compile').classList.add('busy')
    status('', `<span class="spin"></span>编译中`)
    try {
      const r = await api<{ compile: CompileView }>(`/v1/docs/${docId}/compile`, {})
      showCompile(r.compile)
    } catch (err) {
      status('warn', '编译请求失败')
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    } finally {
      compiling = false
      $('#compile').classList.remove('busy')
      if (pending && !disposed) {
        pending = false
        compile()
      }
    }
  }
  $('#compile').onclick = () => compile()
  const scheduleCompile = () => {
    if (!auto) return
    clearTimeout(compileTimer)
    compileTimer = window.setTimeout(compile, 2000)
  }

  const showCompile = (c: CompileView | null) => {
    lastCompile = c
    if (!c) return
    if (c.ok) status('ok', `${icon('check')}已编译`)
    else if (c.pdf_url) status('warn', `${icon('alert')}${c.errors} 个错误`)
    else status('red', `${icon('alert')}编译失败`)
    $('#c-meta').textContent = `${c.cached ? '无变化' : (c.ms / 1000).toFixed(1) + ' 秒'}${c.pdf_bytes ? ' · ' + Math.max(1, Math.round(c.pdf_bytes / 1024)) + ' KB' : ''}`
    const n = c.errors + c.warnings
    const cnt = $('#issues-count')
    cnt.hidden = !n
    cnt.textContent = String(n)
    cnt.classList.toggle('err', c.errors > 0)
    renderIssues()
    if (c.errors && $('#issues').hidden && !c.ok) toggleIssues(true)
    if (c.pdf_url && c.pdf_url !== lastPdf) {
      lastPdf = c.pdf_url
      pdf.load(withToken(c.pdf_url)).catch((err) => toast('PDF 预览失败：' + String(err?.message ?? err), 'err'))
    } else if (!c.pdf_url && !lastPdf) pdf.clear('没有生成 PDF，请查看日志里的错误')
    applyDiagnostics()
  }
  const renderIssues = () => {
    const c = lastCompile
    if (!c) return
    const list = c.issues.filter((i) => i.level !== 'badbox').slice(0, 100)
    const badboxes = c.issues.filter((i) => i.level === 'badbox').length
    $('#issues').innerHTML = `
      <div class="iss-h"><strong>${c.errors ? `${c.errors} 个错误` : '没有错误'}</strong><span class="muted">${c.warnings} 个警告${badboxes ? ` · ${badboxes} 处排版溢出` : ''}</span><span class="grow"></span><a href="${esc(withToken(`/v1/docs/${docId}/compile/log`))}" target="_blank" rel="noopener">完整日志</a></div>
      <ol class="iss">${list
        .map((i) => `<li class="iss-${i.level}"><span class="lv">${i.level === 'error' ? '错误' : '警告'}</span>${i.file && i.line ? `<button class="link" data-path="${esc(i.file)}" data-line="${i.line}">${esc(i.file)}:${i.line}</button>` : ''}<span class="msg">${esc(i.message)}</span></li>`)
        .join('') || '<li class="muted">编译通过。</li>'}</ol>`
  }
  const toggleIssues = (on = $('#issues').hidden) => {
    $('#issues').hidden = !on
    $('#issues-btn').setAttribute('aria-pressed', String(on))
  }
  $('#issues-btn').onclick = () => toggleIssues()
  app.querySelectorAll<HTMLButtonElement>('[data-zoom]').forEach((b) => (b.onclick = () => pdf.setZoom(b.dataset.zoom === 'fit' ? 'fit' : (b.dataset.zoom as 'in' | 'out'))))
  const applyDiagnostics = () => {
    const e = currentId ? fileById(ydoc, currentId) : null
    if (!e?.text || !lastCompile) return ed.setDiagnostics([])
    ed.setDiagnostics(lastCompile.issues.filter((i) => i.file === e.path && i.line).map((i) => ({ line: i.line!, severity: i.level === 'error' ? 'error' : 'warning', message: i.message })))
  }

  // ------------------------------------------------------------ sources
  let sourceFilter = 'changed'
  const renderSource = () => {
    const files = attributeFiles(ydoc)
    const totals = new Map<string, number>()
    let all = 0
    for (const f of files)
      for (const r of f.runs) {
        const k = keyOf(r.client)
        totals.set(k, (totals.get(k) ?? 0) + (r.end - r.start))
        all += r.end - r.start
      }
    const keys = [...totals.entries()].sort((a, b) => (a[0] === 'orig' ? -1 : b[0] === 'orig' ? 1 : b[1] - a[1]))
    const bar = keys.map(([k, n]) => `<i style="width:${((100 * n) / Math.max(all, 1)).toFixed(2)}%;background:${describeKey(k).color}" title="${esc(describeKey(k).label)} ${n} 字"></i>`).join('')
    const legend = [['changed', '有修改的段落', '#f4ecff'] as const]
      .map(([k, label, c]) => `<button data-src="${k}" aria-pressed="${sourceFilter === k}"><span class="sw" style="--c:${c}"></span>${label}</button>`)
      .concat(
        keys
          .filter(([k]) => k !== 'orig')
          .map(([k, n]) => {
            const d = describeKey(k)
            return `<button data-src="${esc(k)}" aria-pressed="${sourceFilter === k}"><span class="sw" style="--c:${d.color}"></span>${esc(d.label)}<span class="muted num">${n}</span></button>`
          }),
      )
      .join('')
    const cards: string[] = []
    for (const f of files) {
      const text = fileById(ydoc, f.id)?.text?.toString() ?? ''
      // paragraphs: blank-line separated
      const paras: Array<[number, number]> = []
      const re = /\n[ \t]*\n/g
      let s = 0
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (m.index > s) paras.push([s, m.index])
        s = m.index + m[0].length
      }
      if (s < text.length) paras.push([s, text.length])
      for (const [a, b] of paras) {
        const runs = f.runs.filter((r) => r.end > a && r.start < b)
        const ks = new Set(runs.map((r) => keyOf(r.client)))
        const show = sourceFilter === 'changed' ? [...ks].some((k) => k !== 'orig') : ks.has(sourceFilter)
        if (!show) continue
        const spans = runs
          .map((r) => {
            const piece = text.slice(Math.max(a, r.start), Math.min(b, r.end))
            const k = keyOf(r.client)
            if (k === 'orig') return esc(piece)
            const d = describeKey(k)
            return `<span class="run ${d.cls}" style="--c:${d.color}" title="${esc(d.label)}">${esc(piece)}</span>`
          })
          .join('')
        const who = [...ks].filter((k) => k !== 'orig').map((k) => describeKey(k).label).join('、')
        const line = text.slice(0, a).split('\n').length
        cards.push(`<button class="para" data-locate="${esc(f.id)}:${a}:${b}"><div class="p-h"><span>${esc(f.path)}:${line}</span><span>${esc(who)}</span></div><div class="p-t src">${spans}</div></button>`)
        if (cards.length >= 200) break
      }
    }
    $('#source').innerHTML = `
      <div class="card"><strong>源稿来源</strong><span class="muted small">　按当前可见字符统计，共 ${all} 字</span>
        <div class="share-bar">${bar}</div><div class="legend">${legend}</div>
        <p class="muted small" style="margin:0">每个字的来源由服务端绑定的写入身份决定，不依赖客户端自报。点“作者”按钮可以直接在源码里着色。</p></div>
      <div class="paras" style="margin-top:12px">${cards.join('') || '<p class="muted">还没有修改过的段落。</p>'}</div>`
  }
  $('#source').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-src]')
    if (b) {
      sourceFilter = b.dataset.src!
      renderSource()
    }
  })

  // ------------------------------------------------------------ history
  const loadHistory = async () => {
    const r = await api(`/v1/docs/${docId}/history`).catch(() => null)
    if (!r) return
    const items = r.history as any[]
    const firstSeq = Math.min(...items.map((h) => h.first_seq))
    $('#history').innerHTML = items.length
      ? `<ol class="timeline">${items
          .map((h) => {
            let label = ''
            let color = '#9a8cc4'
            if (h.kind === 'system') label = h.first_seq === firstSeq ? (doc.source_name ? `导入 ${doc.source_name}` : '创建项目') : '系统写入'
            else if (h.kind === 'human') (label = `${h.user_name ?? '成员'} 编辑`), (color = userColor(String(h.user_name)))
            else if (h.kind === 'agent') (label = `${h.user_name ?? '成员'} 指派 agent · ${h.task_title ?? '任务'}`), (color = AGENT_COLOR)
            else if (h.kind === 'revert') (label = `${h.user_name ?? ''} 撤回 · ${h.task_title ?? ''}`), (color = REVERT_COLOR)
            else label = '其他写入'
            const range = h.first_seq === h.last_seq ? `版本 ${h.last_seq}` : `版本 ${h.first_seq}–${h.last_seq}`
            return `<li style="--c:${color}"><div class="tl-t">${esc(label)}</div><div class="tl-m">${esc(ago(h.last_at))} · ${range} · ${h.updates} 次写入</div></li>`
          })
          .join('')}</ol>`
      : '<p class="muted">还没有历史。</p>'
  }

  // ------------------------------------------------------------ people
  const renderPeople = () => {
    const humans = new Map<string, { name: string; chars: number }>()
    for (const a of actors.values()) {
      if (a.kind !== 'human' || !a.user_id) continue
      const h = humans.get(a.user_id) ?? { name: a.user_name ?? '成员', chars: 0 }
      h.chars += a.chars
      humans.set(a.user_id, h)
    }
    $('#people').innerHTML = `
      <div class="pane-h" style="padding:0 0 8px">在线 · ${online.length}</div>
      <ul class="people">${online.map((p) => `<li><span class="avatar" style="--c:${esc(p.color)}">${esc(initials(p.name))}</span><span class="who">${esc(p.name)}${p.id === me.id ? '（你）' : ''}</span><span class="chip ok"><span class="dot"></span>在线</span></li>`).join('') || '<li class="muted">只有你</li>'}</ul>
      <div class="pane-h" style="padding:18px 0 8px">参与过编辑</div>
      <ul class="people">${[...humans.entries()].map(([uid, h]) => `<li><span class="avatar" style="--c:${userColor(uid)}">${esc(initials(h.name))}</span><span class="who">${esc(h.name)}${uid === me.id ? '（你）' : ''}</span><span class="muted num">${h.chars} 字</span></li>`).join('') || '<li class="muted">还没有人编辑源稿</li>'}</ul>
      <p class="muted small" style="margin-top:18px">分享链接给同事；对方登录后打开即可实时协作，每个人的修改分别记录。</p>`
  }

  const refreshTab = async () => {
    if (activeTab === 'sign') {
      await loadSignatures()
      renderSign()
    }
    if (activeTab === 'source') {
      await loadActors()
      renderSource()
    }
    if (activeTab === 'history') await loadHistory()
    if (activeTab === 'people') {
      await loadActors()
      renderPeople()
    }
  }
  every(4000, () => !body.classList.contains('no-right') && refreshTab())

  // ------------------------------------------------------------ agent chat
  interface Msg {
    id: string
    role: 'user' | 'agent'
    user_id: string | null
    user_name: string | null
    text: string
    task_id: string | null
    created_at: string
  }
  let tasks: Task[] = []
  let messages: Msg[] = []
  let agentJson = ''
  const openReceipts = new Set<string>()
  const receiptCache = new Map<string, any[]>()
  let follow = false
  let lastTarget = ''

  const note = (t: Task) => {
    const p = t.progress ?? {}
    const r = t.report ?? {}
    const out: string[] = []
    if (t.status === 'queued') out.push('等待开始。同一项目同一时间只运行一个写入任务。')
    if (t.status === 'running') out.push(p.waiting ? '剩下的位置有人正在输入，agent 等他们停下再改。' : `正在修改${p.current_path ? ` ${esc(p.current_path)}` : ''}，改动会立即出现在所有人的源码里。`)
    if (t.status === 'completed') out.push(`已替换 ${r.applied ?? 0} 处${r.deferred ? `，其中 ${r.deferred} 次因有人正在输入而延后` : ''}。`)
    if (t.status === 'partial') out.push(`已替换 ${r.applied ?? 0} 处，还剩 ${r.remaining ?? '?'} 处没有处理。`)
    if (t.status === 'cancelled') out.push(`已停止。停止前完成的 ${r.applied ?? p.applied ?? 0} 处修改仍在源稿中；停止之后的写入全部被服务端拒绝。`)
    if (t.status === 'failed') out.push(`<span class="warn">失败：${esc(r.reason ?? '未知原因')}</span>`)
    if (t.reverted_at && t.revert_report) {
      const rr = t.revert_report
      out.push(`已撤回：移除 agent 写的 ${rr.removedChars} 字，恢复原文 ${rr.restoredChars} 字。`)
      if (rr.interleaved?.length) {
        out.push(`<span class="warn">${rr.interleaved.length} 个文件里有人在 agent 的文字中间补充了内容，已原样保留，请人工对照：</span> ${rr.interleaved
          .map((p: string) => {
            const e = fileByPath(ydoc, p)
            return e ? `<button class="link" data-locate="${esc(e.id)}">${esc(p)}</button>` : esc(p)
          })
          .join(' ')}`)
      }
    }
    return out.map((l) => `<p>${l}</p>`).join('')
  }

  const receiptList = (t: Task) => {
    const list = receiptCache.get(t.id)
    if (!list) return '<li class="muted">加载中…</li>'
    if (!list.length) return '<li class="muted">还没有操作。</li>'
    return list
      .map((r) => {
        const ok = r.status === 'applied'
        const what = r.before !== undefined ? `<del>${esc(r.before)}</del><ins>${esc(r.after ?? '')}</ins>` : esc(r.status)
        const why = ok ? '' : ` <span class="muted">${esc(r.status)}${r.reason ? ' · ' + esc(r.reason) : ''}</span>`
        const canRevert = ok && !r.reverted_at && !t.reverted_at
        const where = r.file_id ? `${r.file_id}:${r.start ?? 0}:${(r.start ?? 0) + String(r.after ?? '').length}` : ''
        return `<li class="rc"><span class="${ok ? 'ok' : 'bad'}">${ok ? icon('check') : icon('alert')}</span><span class="what">${what}${why}${r.reverted_at ? ' <span class="muted">· 已撤回</span>' : ''}</span>
          <span class="rc-acts">${where ? `<button class="link" data-locate="${esc(where)}" title="${esc(r.path ?? '')}">定位</button>` : ''}${canRevert ? `<button class="link" data-revert-op="${esc(r.op_id)}">撤回</button>` : ''}</span></li>`
      })
      .join('')
  }

  const taskCard = (t: Task) => {
    const p = t.progress ?? {}
    const total = Number(p.total ?? t.report?.total ?? 0)
    const done = Number(p.applied ?? t.report?.applied ?? 0)
    const pct = total ? Math.round((100 * done) / total) : t.status === 'completed' ? 100 : 0
    const active = t.status === 'queued' || t.status === 'running'
    const [label, cls] = t.reverted_at ? ['已撤回', ''] : STATUS[t.status]
    return `<div class="task-card st-${t.status}" data-id="${esc(t.id)}">
      <div class="t-head"><strong>${esc(t.title)}</strong><span class="chip ${cls}">${label}</span></div>
      <div class="t-owner">${icon('user')}责任人：<b>${esc(nameOf(t.created_by))}</b><span class="muted">（指派 agent 的人；agent 的每处修改都记在这个人名下）</span></div>
      <div class="t-meta"><div class="meter"><i style="width:${pct}%"></i></div><span class="num">${done} / ${total || '—'}</span></div>
      <div class="t-note">${note(t)}</div>
      <div class="t-actions">
        ${active ? `<button class="btn sm danger" data-act="stop">${icon('stop')}停止</button>` : ''}
        ${!t.reverted_at && (done > 0 || active) ? `<button class="btn sm danger" data-act="revert">${icon('undo')}撤回本任务</button>` : ''}
        ${t.status === 'running' && p.current_file ? `<button class="btn sm" data-locate="${esc(p.current_file)}:${p.current_offset ?? 0}">${icon('locate')}跟到 agent</button>` : ''}
      </div>
      <details class="receipts" ${openReceipts.has(t.id) ? 'open' : ''}><summary>操作回执</summary><ol class="rc-list">${receiptList(t)}</ol></details>
    </div>`
  }

  const chatLog = $('#chat-log')
  const fmt = (s: string) => esc(s).replace(/\n/g, '<br>')
  const WELCOME = `<li class="msg agent"><span class="avatar ai">${icon('spark')}</span><div class="bubble"><div class="who">agent</div>你好，我是 InkTrace agent。我直接修改这个项目的 LaTeX 源稿，每一处修改都记在我的名下，你可以随时让我停止，或撤回整个任务、其中一项。<br>现在还没有接入语言模型，我能做的是在整个项目里查找替换。命令、注释和 \\label、\\cite 这类参数我不会碰；有人正在输入的段落我先跳过。</div></li>`
  const renderChat = () => {
    const stick = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 90
    const byId = new Map(tasks.map((t) => [t.id, t]))
    const carded = new Set<string>()
    chatLog.innerHTML =
      WELCOME +
      messages
        .map((m) => {
          if (m.role === 'user') {
            const mine = m.user_id === me.id
            return `<li class="msg user${mine ? ' me' : ''}"><span class="avatar" style="--c:${userColor(m.user_id ?? '')}">${esc(initials(m.user_name ?? '?'))}</span><div class="bubble"><div class="who">${esc(m.user_name ?? '成员')}${mine ? '（你）' : ''} · ${esc(ago(m.created_at))}</div>${fmt(m.text)}</div></li>`
          }
          const t = m.task_id ? byId.get(m.task_id) : undefined
          const card = t && !carded.has(t.id) ? (carded.add(t.id), taskCard(t)) : ''
          return `<li class="msg agent"><span class="avatar ai">${icon('spark')}</span><div class="bubble"><div class="who">agent · ${esc(ago(m.created_at))}</div>${fmt(m.text)}${card}</div></li>`
        })
        .join('')
    if (stick) chatLog.scrollTop = chatLog.scrollHeight
    const running = tasks.some((t) => t.status === 'running' || t.status === 'queued')
    $('#chat-running').hidden = !running
  }

  const banner = $('#agent-banner')
  const renderBanner = () => {
    const t = tasks.find((x) => x.status === 'running')
    if (!t) {
      banner.hidden = true
      lastTarget = ''
      return
    }
    banner.hidden = false
    const p = t.progress ?? {}
    banner.innerHTML = `<span class="pulse"></span><span>agent 正在修改 · ${esc(t.title)} · ${p.applied ?? 0}/${p.total ?? '?'}</span>
      <button class="btn sm" id="follow" aria-pressed="${follow}">${follow ? '跟随中' : '跟随'}</button>
      <button class="btn sm" data-banner-stop="${esc(t.id)}">${icon('stop')}停止</button>`
    const target = p.current_file ? `${p.current_file}:${p.current_offset ?? 0}` : ''
    if (follow && target && target !== lastTarget) openFile(p.current_file!, p.current_offset ?? 0, (p.current_offset ?? 0) + String((t as any).params?.find ?? '').length)
    lastTarget = target
  }
  banner.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    if (t.closest('#follow')) {
      follow = !follow
      lastTarget = ''
      renderBanner()
    }
    const stop = t.closest<HTMLElement>('[data-banner-stop]')
    if (stop) {
      await api(`/v1/tasks/${encodeURIComponent(stop.dataset.bannerStop!)}/stop`, {}).catch((err) => toast(String(err.message ?? err), 'err'))
      agentJson = ''
      pollAgent()
    }
  })

  const loadReceipts = async (taskId: string) => {
    const r = await api(`/v1/docs/${docId}/receipts?task=${encodeURIComponent(taskId)}`).catch(() => null)
    if (r) receiptCache.set(taskId, r.receipts)
  }
  const pollAgent = async () => {
    const [t, c] = await Promise.all([api(`/v1/docs/${docId}/tasks`).catch(() => null), api(`/v1/docs/${docId}/chat`).catch(() => null)])
    if (!t || !c) return
    for (const id of openReceipts) await loadReceipts(id)
    const json = JSON.stringify(t.tasks) + JSON.stringify(c.messages) + JSON.stringify([...openReceipts].map((id) => receiptCache.get(id)))
    if (json === agentJson) return
    agentJson = json
    tasks = t.tasks
    messages = c.messages
    renderChat()
    renderBanner()
  }
  every(1000, pollAgent)
  pollAgent().then(() => (chatLog.scrollTop = chatLog.scrollHeight))

  const send = async (text: string) => {
    text = text.trim()
    if (!text) return
    const ta = $<HTMLTextAreaElement>('#chat-text')
    ta.value = ''
    sizeInput()
    try {
      const r = await api<{ messages: Msg[] }>(`/v1/docs/${docId}/chat`, { text })
      messages.push(...r.messages)
      agentJson = ''
      await pollAgent()
      chatLog.scrollTop = chatLog.scrollHeight
    } catch (err) {
      ta.value = text
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
  }
  const sizeInput = () => {
    const ta = $<HTMLTextAreaElement>('#chat-text')
    ta.style.height = 'auto'
    ta.style.height = Math.min(140, ta.scrollHeight) + 'px'
  }
  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault()
    send($<HTMLTextAreaElement>('#chat-text').value)
  })
  $('#chat-text').addEventListener('input', sizeInput)
  $('#chat-text').addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      send($<HTMLTextAreaElement>('#chat-text').value)
    }
  })
  app.querySelectorAll<HTMLButtonElement>('[data-say]').forEach((b) => (b.onclick = () => send(b.dataset.say!)))

  chatLog.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    const card = t.closest<HTMLElement>('.task-card')
    if (!card) return
    const id = card.dataset.id!
    const actBtn = t.closest<HTMLButtonElement>('[data-act]')
    const opBtn = t.closest<HTMLElement>('[data-revert-op]')
    try {
      if (actBtn?.dataset.act === 'stop') {
        await api(`/v1/tasks/${encodeURIComponent(id)}/stop`, {})
        toast('已停止。之后的写入会被服务端拒绝。')
      }
      if (actBtn?.dataset.act === 'revert') {
        if (actBtn.dataset.armed !== '1') {
          actBtn.dataset.armed = '1'
          actBtn.classList.add('armed')
          actBtn.innerHTML = `${icon('undo')}确认撤回？他人的后续文字会保留`
          setTimeout(() => {
            if (actBtn.isConnected && actBtn.dataset.armed === '1') {
              actBtn.dataset.armed = ''
              actBtn.classList.remove('armed')
              actBtn.innerHTML = `${icon('undo')}撤回本任务`
            }
          }, 5000)
          return
        }
        actBtn.disabled = true
        actBtn.textContent = '正在撤回…'
        const res = await api(`/v1/tasks/${encodeURIComponent(id)}/revert`, {})
        const rr = res.report ?? {}
        toast(`已撤回：移除 ${rr.removedChars ?? 0} 字，恢复 ${rr.restoredChars ?? 0} 字${rr.interleaved?.length ? `；${rr.interleaved.length} 个文件需要人工对照` : ''}`)
      }
      if (opBtn) {
        await api(`/v1/ops/${encodeURIComponent(opBtn.dataset.revertOp!)}/revert`, {})
        await loadReceipts(id)
        toast('已撤回这一项。')
      }
      agentJson = ''
      await pollAgent()
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
      agentJson = ''
      pollAgent()
    }
  })
  chatLog.addEventListener(
    'toggle',
    async (e) => {
      const d = e.target as HTMLDetailsElement
      if (!d.matches('details.receipts')) return
      const id = d.closest<HTMLElement>('.task-card')!.dataset.id!
      if (d.open) {
        openReceipts.add(id)
        await loadReceipts(id)
      } else openReceipts.delete(id)
      agentJson = ''
      pollAgent()
    },
    true,
  )

  // chat dock: drag to resize, collapse
  const edPane = $('.ed-pane')
  edPane.style.setProperty('--chat-h', (Number(localStorage.getItem('inktrace.chat-h')) || 300) + 'px')
  const setCollapsed = (c: boolean) => {
    edPane.classList.toggle('chat-collapsed', c)
    $('#chat-toggle').setAttribute('aria-expanded', String(!c))
    localStorage.setItem('inktrace.chat-collapsed', c ? '1' : '0')
  }
  setCollapsed(localStorage.getItem('inktrace.chat-collapsed') === '1')
  $('#chat-toggle').onclick = () => setCollapsed(!edPane.classList.contains('chat-collapsed'))
  const hsplit = $('#hsplit')
  hsplit.addEventListener('pointerdown', (e) => {
    hsplit.setPointerCapture(e.pointerId)
    edPane.classList.add('dragging')
    const box = edPane.getBoundingClientRect()
    const move = (ev: PointerEvent) => {
      const h = Math.round(Math.min(box.height * 0.75, Math.max(140, box.bottom - ev.clientY)))
      edPane.style.setProperty('--chat-h', h + 'px')
      setCollapsed(false)
    }
    const up = () => {
      edPane.classList.remove('dragging')
      localStorage.setItem('inktrace.chat-h', String(parseInt(edPane.style.getPropertyValue('--chat-h'))))
      hsplit.removeEventListener('pointermove', move)
      hsplit.removeEventListener('pointerup', up)
    }
    hsplit.addEventListener('pointermove', move)
    hsplit.addEventListener('pointerup', up)
  })

  // ------------------------------------------------------------ derived views follow the room
  let derivedTimer = 0
  ydoc.on('update', () => {
    if (!synced) return
    clearTimeout(derivedTimer)
    derivedTimer = window.setTimeout(() => {
      renderTree()
      renderCrumbs()
      renderOutline()
      if (currentId && !fileById(ydoc, currentId)) {
        const main = mainFile(ydoc)
        if (main) openFile(main.id)
      }
      if (activeTab === 'source') renderSource()
      renderSign()
    }, 300)
    scheduleMarks()
    schedulePdfMarks(800)
    scheduleCompile()
  })

  if (!canEdit) {
    // signers and viewers: read-only source, no file changes, no agent instructions
    $('#new-file').hidden = true
    $('#upload').hidden = true
    $('#chat-form').innerHTML = `<p class="chat-ro">${icon('lock')}你在这个项目里是「${esc(ROLE_LABEL[myRole])}」：源码只读，不能指派 agent。${canSign ? '需要你签字、盖章的地方在右侧“签署”里。' : ''}</p>`
    app.querySelectorAll<HTMLElement>('[data-compiler]').forEach((b) => (b.hidden = true))
  }
  const start = async () => {
    synced = true
    await loadMembers()
    paintConn()
    renderTree()
    renderOutline()
    const remembered = localStorage.getItem(fileKey)
    const first: FileEntry | null = (remembered && fileById(ydoc, remembered)) || mainFile(ydoc) || entries(ydoc)[0] || null
    if (first) openFile(first.id)
    await loadActors()
    scheduleMarks(0)
    await loadSignatures()
    if (findSignSpots(ydoc).some((s) => s.kind !== 'date')) {
      app.querySelector<HTMLButtonElement>('[data-tab="sign"]')!.click()
    } else refreshTab()
    renderSign()
    const last = await api<{ compile: CompileView | null }>(`/v1/docs/${docId}/compile`).catch(() => null)
    if (last?.compile) showCompile(last.compile)
    compile()
  }
  if (provider.synced) start()
  else provider.once('sync', (s: boolean) => s && !disposed && start())

  return () => {
    disposed = true
    window.removeEventListener('keydown', onSideKeys, true)
    timers.forEach(clearInterval)
    clearTimeout(compileTimer)
    clearTimeout(derivedTimer)
    clearTimeout(marksTimer)
    try {
      ed.view.destroy()
      pdf.destroy()
      provider.destroy()
      ydoc.destroy()
    } catch {
      /* already gone */
    }
  }
}
