import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import {
  COMPILERS,
  attributeFiles,
  compilerOf,
  createTextFile,
  deleteFile,
  entries,
  figureOf,
  figurePaths,
  figureSnippet,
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
import { createReview, type ProposalView } from '../review'
import { renderMarkdown } from '../markdown'
import { createPdfReview } from '../pdfreview'
import { memoryDialog } from '../memory'
import { myModelsDialog } from '../mymodels'
import { connectThisComputer, desktop, untilOnline } from '../desktop'
import { githubDialog } from '../github'
import { figureEditor, newFigureDialog } from '../figure'
import { PdfViewer, type PdfMark } from '../pdf'
import { signatureDialog } from '../sign'
import { captureFace } from '../camera'
import { accountButton, enrollFace, loadMe } from '../account'
import { ROLE_LABEL } from './projects'
import { shareDialog, type Role } from '../share'
import { AGENT_COLOR, REVERT_COLOR, ago, esc, icon, initials, modal, toast, toggleMenu, userColor } from '../ui'
import { tr } from '../i18n'
import { dictate, voiceStopTitle, voiceSupported, voiceTitle, type Dictation } from '../voice'

interface Doc {
  id: string
  title: string
  state: 'initializing' | 'ready' | 'failed'
  source_name: string | null
  created_at: string
  github?: { repo: string } | null
}
/** a tool the agent used in a step (see services/agent-worker/src/agent.ts) */
interface StepAction {
  tool: string
  path?: string
  text?: string
  from?: number
  to?: number
  page?: number
}
type StepSaw = { ok: boolean; pages: number | null; overfull: number; errors: number } | null
interface Task {
  id: string
  title: string
  status: 'queued' | 'running' | 'completed' | 'partial' | 'cancelled' | 'failed'
  progress: { applied?: number; total?: number; current_path?: string | null; current_file?: string; current_offset?: number; waiting?: boolean; step?: number; steps?: number; note?: string; doing?: StepAction[] }
  report: Record<string, any> | null
  revert_report: Record<string, any> | null
  reverted_at: string | null
  kind?: string
  params?: Record<string, unknown>
  review?: Record<'pending' | 'accepted' | 'rejected' | 'superseded' | 'discarded', number> | null
  created_by: string | null
  created_at: string
}
interface AgentSource {
  id: string
  kind: 'agent' | 'local'
  name: string
  vendor: string
  available: boolean
  detail: string
  models: Array<{ id: string; name: string; efforts?: string[]; available?: boolean; detail?: string; needs?: string }>
  efforts: string[]
  checking?: boolean
}
interface AgentInfo {
  sources: AgentSource[]
  chosen: string | null
  effort: string
  current: { source: string; name: string; vendor: string; model: string } | null
  can_change: boolean
  /** this person's own: the agent on their computer, and their API keys */
  mine?: {
    /** rescanning: "detect again" reached it and it is still checking; can_rescan: it can be asked (older agents can't) */
    local: { online: boolean; host: string | null; sources: AgentSource[]; rescanning?: boolean; can_rescan?: boolean } | null
    keys: Array<{ id: string; provider: string; name: string; vendor: string; last4: string; models: AgentSource['models'] }>
  }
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
  /** for an agent's text that went through review: who accepted it */
  accepted_by?: string | null
  /** written by a pull from GitHub */
  github?: boolean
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
  engine?: string | null
  issues: Issue[]
  errors: number
  warnings: number
  /** fast preview (LuaTeX): a fingerprint per page */
  pages?: string[]
}
/** Fast preview: the pages a change touched, typeset from snapshots, on top of the PDF of compile `base`. */
interface PreviewView {
  id: string
  hash: string
  base: string
  base_pdf_url: string
  pdf_url: string | null
  pages: Array<{ page: number; from: number }>
  total: number
  fingerprints: string[]
  from: number
  ms: number
}

const STATUS: Record<Task['status'], [string, string]> = {
  queued: [tr('排队中'), ''],
  running: [tr('运行中'), 'red'],
  completed: [tr('已完成'), 'ok'],
  partial: [tr('部分完成'), 'warn'],
  cancelled: [tr('已停止'), ''],
  failed: [tr('失败'), 'warn'],
}

const PRESETS: Array<[string, string]> = [
  [tr('方法'), tr('分析框架')],
  ['agent', tr('智能体')],
  [tr('我们'), tr('本文')],
]
const COMPILER_LABEL: Record<Compiler, string> = { xelatex: 'XeLaTeX', pdflatex: 'pdfLaTeX', lualatex: 'LuaLaTeX' }
const IMAGE = /^image\/(png|jpeg|gif|webp|svg\+xml|bmp)$/

/** Task titles are stored in the source language; show them in the reader's. */
const taskTitle = (t: { title: string; kind?: string; params?: Record<string, unknown> }) =>
  t.kind === 'replace_term' && t.params
    ? tr('把“{0}”替换为“{1}”', String(t.params.find ?? ''), String(t.params.replace ?? ''))
    : t.kind === 'revise' && t.params
      ? tr('按意见重改：{0}', String(t.params.excerpt ?? ''))
      : t.title
/** which model a task used, and where its text went */
const modelLabel = (p?: Record<string, unknown>) => (p?.model_name ? `${String(p.model_name)}${p.model ? ' · ' + String(p.model_title || p.model) : ''}` : '')
const whereLabel = (vendor: string) => (vendor ? tr('文字发给 {0}', vendor) : tr('文字不出服务器'))

const fileIcon = (p: string) => {
  if (figureOf(p)?.file === 'data.json') return icon('chart')
  const e = extOf(p)
  if (e === 'tex' || e === 'sty' || e === 'cls') return icon('tex')
  if (e === 'bib' || e === 'bst') return icon('book')
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'pdf', 'eps', 'webp'].includes(e)) return icon('image')
  return icon('file')
}

/** `left` is aborted when the page is left; the function it resolves to releases the rest (editor, PDF, room). */
export async function renderWorkspace(mount: HTMLElement, projectId: string, docParam: string | null, go: (p: string) => void, left: AbortSignal): Promise<() => void> {
  const me = auth.user!
  const myColor = userColor(me.id)
  const timers: number[] = []
  let disposed = false
  const every = (ms: number, fn: () => void) => timers.push(window.setInterval(() => !disposed && fn(), ms))

  const { project, documents, role: myRole } = await api<{ project: { id: string; title: string }; documents: Doc[]; role: Member['role'] }>(`/v1/projects/${encodeURIComponent(projectId)}`)
  if (left.aborted) return () => {} // left while the project was loading: do not draw over the page that replaced it
  const canEdit = myRole === 'owner' || myRole === 'editor'
  const canSign = canEdit || myRole === 'signer'
  let members: Member[] = []
  const nameOf = (uid: string | null) => (uid ? members.find((m) => m.user_id === uid)?.name ?? (uid === me.id ? me.name : tr('某位成员')) : '—')
  const doc: Doc | undefined = documents.find((d) => d.id === docParam) ?? documents[0]
  document.title = `${project.title} · InkTrace`

  if (!doc || doc.state !== 'ready') {
    mount.innerHTML = `<div class="canvas-msg"><div><h3>${!doc ? tr('这个项目还没有内容') : doc.state === 'failed' ? tr('这个项目导入失败') : tr('正在导入…')}</h3><p>${doc?.state === 'failed' ? `${tr('可以')}<a href="${esc(withToken(`/v1/docs/${doc.id}/source`))}" download>${tr('下载原件')}</a>${tr('检查后重新上传。')}` : `<a href="/" data-go="/">${tr('回到项目列表')}</a>`}</p></div></div>`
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

  mount.innerHTML = `
  <div class="ws">
    <header class="ws-top">
      <button class="btn ghost" data-go="/" title="${tr('返回项目列表')}">${icon('home')}</button>
      <button class="btn ghost" id="toggle-left" aria-pressed="true" title="${tr('显示或隐藏左栏（文件与大纲） ⌘/Ctrl + B')}">${icon('sidebar')}</button>
      <div class="crumbs"><span class="proj">${esc(project.title)}</span><span class="sep">/</span><span class="docname" id="crumb-file">…</span></div>
      <div class="grow"></div>
      <div class="seg" role="group" aria-label="${tr('布局')}">
        <button data-view="editor" aria-pressed="false">${tr('源码')}</button><button data-view="split" aria-pressed="true">${tr('两栏')}</button><button data-view="pdf" aria-pressed="false">PDF</button>
      </div>
      <div class="grow"></div>
      <div class="presence" id="presence"></div>
      <span class="pill" id="conn"><span class="dot"></span><span class="txt">${tr('连接中…')}</span></span>
      <div class="dd split-btn">
        <button class="btn primary" id="compile" title="${tr('编译（Ctrl/⌘ + S）')}">${icon('play')}<span>${tr('编译')}</span></button><button class="btn primary caret" id="compile-more" aria-label="${tr('编译选项')}">${icon('chevron')}</button>
        <div class="menu" id="compile-menu" hidden>
          <button data-auto>${icon('check')}<span><span class="m-t">${tr('自动编译')}</span><span class="m-d">${tr('停止输入两秒后自动编译')}</span></span></button>
          <div class="m-sep"></div>
          ${COMPILERS.map((c) => `<button data-compiler="${c}">${icon('check')}<span><span class="m-t">${COMPILER_LABEL[c]}</span><span class="m-d">${c === 'xelatex' ? tr('中文（ctex）与系统字体') : c === 'pdflatex' ? tr('英文论文常用') : tr('Lua 扩展与 OpenType 字体')}</span></span></button>`).join('')}
        </div>
      </div>
      <button class="btn ghost" id="gh-btn" title="${tr('和 GitHub 仓库同步')}">${icon('git')}<span>GitHub</span><i class="gh-dot" hidden></i></button>
      <button class="btn ghost" id="share">${icon('share')}<span>${tr('分享')}</span></button>
      <div class="dd"><button class="btn ghost" id="dl">${icon('download')}<span>${tr('下载')}</span>${icon('chevron')}</button>
        <div class="menu" id="dl-menu" hidden>
          <a href="${esc(withToken(`/v1/docs/${docId}/export/pdf`))}" download>${icon('file')}<span><span class="m-t">PDF</span><span class="m-d">${tr('编译当前源稿')}</span></span></a>
          <a href="${esc(withToken(`/v1/docs/${docId}/export/docx`))}" download>${icon('file')}<span><span class="m-t">Word (DOCX)</span><span class="m-d">${tr('由 LaTeX 转换{0}', doc.source_name?.toLowerCase().endsWith('.docx') ? tr('，沿用原 Word 的样式') : '')}</span></span></a>
          <a href="${esc(withToken(`/v1/docs/${docId}/export/zip`))}" download>${icon('folder')}<span><span class="m-t">${tr('源码（ZIP）')}</span><span class="m-d">${tr('可在本地或 Overleaf 编译')}</span></span></a>
          ${doc.source_name ? `<a href="${esc(withToken(`/v1/docs/${docId}/source`))}" download>${icon('upload')}<span><span class="m-t">${tr('导入原件')}</span><span class="m-d">${esc(doc.source_name)}</span></span></a>` : ''}
        </div>
      </div>
      <span class="chip role-chip" id="role-chip" title="${tr('你在这个项目里的角色')}"></span>
      <div id="acct"></div>
      <button class="btn ghost" id="toggle-right" aria-pressed="true" title="${tr('显示或隐藏右栏（签署、来源、历史、成员） ⌘/Ctrl + Alt + B')}">${icon('panel')}</button>
    </header>
    <div class="ws-body" id="body">
      <aside class="ws-left" aria-label="${tr('文件与大纲')}">
        <div class="pane-h">${tr('文件')}<span class="pane-acts">
          <button class="btn ghost sm" id="new-file" title="${tr('新建文件')}">${icon('plus')}</button>
          <button class="btn ghost sm" id="new-figure" title="${tr('新建图表：数据存成 JSON，代码生成 PDF')}">${icon('chart')}</button>
          <button class="btn ghost sm" id="upload" title="${tr('上传文件')}">${icon('upload')}</button>
          <button class="btn ghost sm" data-hide="left" title="${tr('隐藏左栏 ⌘/Ctrl + B')}">${icon('chevronLeft')}</button></span></div>
        <ul class="tree" id="tree"></ul>
        <div class="pane-h pane-sep">${tr('大纲')}</div>
        <ul class="outline" id="outline"></ul>
        <input type="file" id="upload-input" multiple hidden>
      </aside>
      <section class="ws-center" id="center" data-view="split">
        <div class="ed-pane">
          <div class="ed-head">
            <span class="path" id="ed-path"></span>
            <span class="chip" id="main-chip" hidden>${tr('主文件')}</span>
            <div class="seg sm" id="fig-mode" hidden><button type="button" data-fm="chart">${icon('chart')}${tr('图表')}</button><button type="button" data-fm="code">${icon('code')}${tr('代码')}</button></div>
            <span class="grow"></span>
            <button class="btn ghost sm" id="authors" aria-pressed="false" title="${tr('按作者给源码着色')}">${icon('source')}<span>${tr('作者')}</span></button>
            <span class="muted small num" id="cursor"></span>
          </div>
          <div class="ed" id="editor"></div>
          <div class="blob" id="blob" hidden></div>
          <div class="figure-host" id="figure" hidden></div>
          <div class="agent-banner" id="agent-banner" hidden></div>
          <div class="hsplit" id="hsplit" role="separator" aria-orientation="horizontal" aria-label="${tr('调整对话高度')}"></div>
          <section class="chat" id="chat" aria-label="${tr('Agent 对话')}">
            <header class="chat-head">
              <span class="chat-title">${icon('spark')}Agent</span>
              <span class="chip red" id="chat-running" hidden><span class="dot"></span>${tr('运行中')}</span>
              <span class="muted small chat-sub" title="${tr('每个人和 agent 的对话各自独立。agent 改的地方标在稿子里，合作者看得到改了什么、是谁的请求。')}">${tr('只有你看得到这段对话，改动大家都看得到')}</span>
              <span class="grow"></span>
              <button class="btn ghost sm" id="chat-toggle" aria-expanded="true" title="${tr('收起或展开')}">${icon('chevron')}</button>
            </header>
            <ol class="chat-log" id="chat-log"></ol>
            <form class="chat-input" id="chat-form">
              <div class="chat-chips">${PRESETS.map(([f, r]) => `<button type="button" data-say="${esc(f)} → ${esc(r)}">${esc(f)} → ${esc(r)}</button>`).join('')}<button type="button" data-say="${tr('停止')}" data-cmd="stop">${tr('停止')}</button><button type="button" data-say="${tr('撤回')}" data-cmd="revert">${tr('撤回')}</button></div>
              <div class="chat-bar">
                <div class="seg sm" id="agent-mode" role="group" aria-label="${tr('agent 怎么改')}">
                  <button type="button" data-mode="review" title="${tr('agent 的改动先标在源稿里，等你逐处接受、拒绝，或拒绝并写意见')}">${tr('审阅')}</button>
                  <button type="button" data-mode="direct" title="${tr('agent 直接写进源稿；可以随时停止，或撤回整个任务、其中一处')}">${tr('直接改')}</button>
                </div>
                <div class="dd model-dd"><button type="button" class="model-chip" id="agent-model" hidden aria-haspopup="menu"></button><div class="menu model-menu" id="model-menu" role="menu" hidden></div></div>
                <span class="grow"></span>
                <span class="sel-chip" id="sel-chip" hidden></span>
              </div>
              <div class="chat-box">
                <textarea id="chat-text" rows="1" maxlength="20000" placeholder="${tr('告诉 agent 要改什么，例如：把“方法”替换为“分析框架”（Shift + Enter 发送，Enter 换行）')}"></textarea>
                ${voiceSupported ? `<button class="btn ghost" type="button" id="chat-mic" aria-pressed="false" title="${voiceTitle()}">${icon('mic')}</button>` : ''}
                <button class="btn primary" type="submit" title="${tr('发送')}">${icon('send')}</button>
              </div>
            </form>
          </section>
        </div>
        <div class="splitter" id="splitter" role="separator" aria-orientation="vertical" aria-label="${tr('调整宽度')}" tabindex="0"></div>
        <div class="pdf-pane">
          <div class="pdf-head">
            <span class="chip" id="c-status">${tr('尚未编译')}</span>
            <span class="muted small num" id="c-meta"></span>
            <span class="grow"></span>
            <button class="btn ghost sm" id="pdf-prop" aria-pressed="false" hidden title="${tr('PDF 显示接受这些提议之后的样子，不改文件')}">${icon('eye')}<span>${tr('提议效果')}</span></button>
            <button class="btn ghost sm" id="pdf-src" aria-pressed="true" title="${tr('在 PDF 上按作者标色，悬停查看是谁写的')}">${icon('source')}<span>${tr('来源')}</span></button>
            <button class="btn ghost sm" id="issues-btn" aria-pressed="false">${icon('alert')}<span>${tr('日志')}</span><span class="count" id="issues-count" hidden></span></button>
            <button class="btn ghost sm" data-zoom="out" title="${tr('缩小')}">−</button>
            <button class="btn ghost sm zoom" data-zoom="fit" id="zoom-label" title="${tr('适应宽度')}">${tr('适应宽度')}</button>
            <button class="btn ghost sm" data-zoom="in" title="${tr('放大')}">+</button>
          </div>
          <div class="issues" id="issues" hidden></div>
          <div class="pdf" id="pdf"><div class="pdf-empty">${tr('编译后在这里显示 PDF')}</div></div>
        </div>
      </section>
      <aside class="ws-right" aria-label="${tr('面板')}">
        <div class="tabs" role="tablist">
          <button role="tab" data-tab="review" aria-selected="false">${icon('check')}${tr('审阅')}<span class="count" id="review-count" hidden></span></button>
          <button role="tab" data-tab="sign" aria-selected="false">${icon('pen')}${tr('签署')}<span class="count" id="sign-count" hidden></span></button>
          <button role="tab" data-tab="source" aria-selected="true">${icon('source')}${tr('来源')}</button>
          <button role="tab" data-tab="history" aria-selected="false">${icon('history')}${tr('历史')}</button>
          <button role="tab" data-tab="people" aria-selected="false">${icon('users')}${tr('成员')}</button>
          <span class="grow"></span><button class="btn ghost sm tabs-hide" data-hide="right" title="${tr('隐藏右栏 ⌘/Ctrl + Alt + B')}">${icon('chevronRight')}</button>
        </div>
        <section class="pane" data-pane="review" hidden><div id="review" class="review"></div></section>
        <section class="pane" data-pane="sign" hidden><div id="sign"></div></section>
        <section class="pane" data-pane="source"><div id="source"></div></section>
        <section class="pane" data-pane="history" hidden><div id="history"></div></section>
        <section class="pane" data-pane="people" hidden><div id="people"></div></section>
      </aside>
    </div>
  </div>`
  // the page's own element, not the shared root: work that finishes after the page was left (a compile, a reload)
  // then updates this detached markup, instead of finding nothing or touching the page that replaced it
  const app = mount.firstElementChild as HTMLElement

  const $ = <T extends HTMLElement = HTMLElement>(sel: string) => app.querySelector<T>(sel)!
  const body = $('#body')
  const center = $('#center')
  let activeTab = 'source'

  // ------------------------------------------------------------ Yjs room
  const ydoc = new Y.Doc({ gc: false })
  const session = await api(`/v1/docs/${encodeURIComponent(docId)}/sessions`, {})
  if (left.aborted) {
    ydoc.destroy()
    return () => {}
  }
  const provider = new WebsocketProvider(wsBase(), docId, ydoc, { params: { session: session.session_id, auth: session.auth }, disableBc: true, maxBackoffTime: 4000 })
  provider.awareness.setLocalStateField('user', { id: me.id, name: me.name, color: myColor, colorLight: myColor + '38' })
  let synced = false

  const ed = createEditor($('#editor'), {
    awareness: provider.awareness,
    onCompile: () => compile(),
    onCursor: (l, c) => ($('#cursor').textContent = `${l}:${c}`),
    onSelection: () => paintSelection(),
    onProposal: (id, action) => {
      if (action !== 'focus') return review.act(id, action)
      showTab('review')
      review.focus(id, false)
    },
  })
  const pdf = new PdfViewer($('#pdf'), $('.pdf-head'))

  // ------------------------------------------------------------ review (the agent's proposals)
  // the proposal chosen in the review panel or the editor: the PDF goes to its mark (once the
  // marks are drawn again) and draws it stronger
  let pdfFocus: string | null = null
  let revealAfterMarks: string | null = null
  const isProposal = (m: PdfMark, id: string | null) => (m.data as { kind?: string; id?: string } | undefined)?.kind === 'proposal' && (m.data as { id: string }).id === id
  const review = createReview({
    root: $('#review'),
    ydoc,
    docId,
    canEdit,
    openAt: (fileId, start, end) => openFile(fileId, start, end),
    task: (id) => {
      const t = tasks.find((x) => x.id === id)
      return { title: t ? taskTitle(t) : tr('任务'), owner: nameOf(t?.created_by ?? null), model: modelLabel(t?.params) }
    },
    refresh: async () => {
      agentJson = ''
      await pollAgent()
    },
    reveal: (id) => {
      pdfFocus = id
      revealAfterMarks = id
      if (pdfCard.current && pdfCard.current !== id) pdfCard.close()
    },
    changed: () => {
      scheduleProposals(0)
      schedulePdfMarks(0)
      if (proposalView) scheduleProposalView()
    },
    onCount: (n) => {
      const c = $('#review-count')
      c.hidden = !n
      if (c.textContent !== String(n)) c.textContent = String(n)
      paintPropBtn()
    },
  })
  let proposalsTimer = 0
  const scheduleProposals = (ms = 150) => {
    clearTimeout(proposalsTimer)
    proposalsTimer = window.setTimeout(() => {
      const e = currentId ? fileById(ydoc, currentId) : null
      ed.setProposals(e?.text ? review.marksFor(e.id) : [])
    }, ms)
  }
  let reviewTimer = 0
  const scheduleReview = (ms = 400) => {
    clearTimeout(reviewTimer)
    reviewTimer = window.setTimeout(() => activeTab === 'review' && review.render(), ms)
  }
  const onReviewKeys = (e: KeyboardEvent) => {
    if (activeTab !== 'review' || body.classList.contains('no-right')) return
    const t = e.target as HTMLElement
    if (t.closest('input, textarea, select, [contenteditable], .cm-editor, .modal')) return
    if (review.onKey(e)) e.preventDefault()
  }
  window.addEventListener('keydown', onReviewKeys)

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
  const paintGh = (st: { link: { repo: string; conflicts: unknown[] } | null; local_changes?: number; remote_moved?: boolean }) => {
    const b = $('#gh-btn')
    b.classList.toggle('linked', !!st.link)
    b.title = st.link ? tr('已连接 {0}', st.link.repo) : tr('和 GitHub 仓库同步')
    const dot = b.querySelector<HTMLElement>('.gh-dot')!
    dot.hidden = !st.link || !(st.local_changes || st.remote_moved || st.link.conflicts.length)
    dot.classList.toggle('warn', !!st.link?.conflicts.length)
  }
  $('#gh-btn').onclick = () => githubDialog({ docId, owner: myRole === 'owner', canEdit, onLocate: (p, line) => openAtLine(p, line), onChange: paintGh })
  if (doc.github) api(`/v1/docs/${docId}/github`).then(paintGh, () => {})
  $('#role-chip').textContent = ROLE_LABEL[myRole] ?? myRole
  $('#role-chip').classList.add('role-' + myRole)
  accountButton($('#acct'), go, { compact: true })
  const loadMembers = async () => {
    const r = await api<{ members: Member[] }>(`/v1/projects/${encodeURIComponent(projectId)}/members`).catch(() => null)
    if (r) members = r.members
  }
  const membersDialog = () => shareDialog(projectId, project.title, myRole as Role, (m) => (members = m as Member[]))
  const setView = (v: string) => {
    center.dataset.view = v
    app.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)))
    localStorage.setItem('inktrace.view', v)
  }
  app.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => (b.onclick = () => setView(b.dataset.view!)))
  setView(localStorage.getItem('inktrace.view') ?? (matchMedia('(max-width: 900px)').matches ? 'editor' : 'split'))
  const showTab = (tab: string) => app.querySelector<HTMLButtonElement>(`[data-tab="${tab}"]`)?.click()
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
  }, { signal: left })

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
    if (wsStatus === 'connected' && synced) setConn('ok', saved || tr('已同步'))
    else if (wsStatus === 'disconnected') setConn('warn', tr('已断开，正在重连…'))
    else setConn('', tr('连接中…'))
  }
  provider.on('status', (e: { status: string }) => {
    wsStatus = e.status
    paintConn()
  })
  provider.on('connection-close', (e: any) => {
    if (e?.code === 4403) {
      provider.shouldConnect = false
      setConn('bad', tr('写入被拒绝'))
      toast(tr('服务端拒绝了这次连接的写入。请刷新页面。'), 'err', 8000)
    }
  })
  const pollStatus = async () => {
    const r = await api(`/v1/docs/${docId}`).catch(() => null)
    if (!r) return
    const s = r.status
    saved = !s.healthy ? tr('保存异常') : s.seq === s.persisted_seq ? tr('已保存') : tr('保存中…')
    paintConn()
  }
  every(2500, pollStatus)

  // ------------------------------------------------------------ presence
  let online: Array<{ id: string; name: string; color: string }> = []
  const renderPresence = () => {
    const seen = new Map<string, { id: string; name: string; color: string }>()
    for (const [, s] of provider.awareness.getStates()) {
      const u = (s as any)?.user
      if (u?.id && !seen.has(u.id)) seen.set(u.id, { id: u.id, name: String(u.name ?? tr('某位成员')), color: String(u.color ?? userColor(u.id)) })
    }
    online = [...seen.values()]
    $('#presence').innerHTML =
      online
        .slice(0, 6)
        .map((p) => `<span class="avatar" style="--c:${esc(p.color)}" title="${esc(p.name)}${p.id === me.id ? tr('（你）') : ''}">${esc(initials(p.name))}</span>`)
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
    const fig = e ? figureOf(e.path) : null
    $('#fig-mode').hidden = !fig || !fileByPath(ydoc, figurePaths(fig.name).data)
    $('#fig-mode').querySelectorAll<HTMLElement>('[data-fm]').forEach((b) => b.setAttribute('aria-pressed', String((b.dataset.fm === 'chart') === !$('#figure').hidden)))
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
            rows.push(`<li style="--d:${d}"><button class="row folder" data-folder="${esc(folder)}" aria-expanded="${!collapsed.has(folder)}" aria-current="${selectedFolder === folder}">${/^figures\/[^/]+$/.test(folder) && fileByPath(ydoc, folder + '/plot.py') ? icon('chart') : icon(collapsed.has(folder) ? 'folder' : 'folderOpen')}<span class="name">${esc(segs[d])}</span></button></li>`)
          }
        }
        if (collapsed.has(folder)) hidden = true
      }
      if (hidden) continue
      const d = segs.length - 1
      const isMain = f.id === main
      rows.push(`<li style="--d:${d}" class="${f.id === currentId ? 'cur' : ''}">
        <button class="row" data-open="${esc(f.id)}" aria-current="${f.id === currentId}" title="${esc(f.path)}">${fileIcon(f.path)}<span class="name">${esc(segs[d])}</span>${isMain ? `<span class="main-dot" title="${tr('主文件')}">${tr('主')}</span>` : ''}</button>
        <span class="acts"${canEdit ? '' : ' hidden'}>
          ${f.text && extOf(f.path) === 'tex' && !isMain ? `<button class="btn ghost xs" data-fact="main" data-id="${esc(f.id)}" title="${tr('设为主文件')}">${icon('star')}</button>` : ''}
          <button class="btn ghost xs" data-fact="rename" data-id="${esc(f.id)}" title="${tr('重命名或移动')}">${icon('edit')}</button>
          ${isMain ? '' : `<button class="btn ghost xs" data-fact="delete" data-id="${esc(f.id)}" title="${tr('删除')}">${icon('trash')}</button>`}
        </span></li>`)
    }
    $('#tree').innerHTML = rows.join('') || `<li class="muted small" style="padding:6px 12px">${tr('还没有文件')}</li>`
  }

  // ---- figures: a figure's data.json opens in the figure editor
  let figEd: ReturnType<typeof figureEditor> | null = null
  let figName: string | null = null
  let lastTex: string | null = null
  const closeFigure = () => {
    figEd?.destroy()
    figEd = null
    figName = null
    $('#figure').hidden = true
  }
  const showEditor = (on: boolean) => {
    closeFigure()
    $('#editor').hidden = !on
    $('#blob').hidden = on
    $('#authors').hidden = !on
  }
  const showFigure = (name: string) => {
    $('#editor').hidden = true
    $('#blob').hidden = true
    $('#authors').hidden = true
    ed.close()
    if (figName !== name) {
      figEd?.destroy()
      figName = name
      figEd = figureEditor({
        host: $('#figure'),
        ydoc,
        docId,
        name,
        canEdit,
        onCode: (p, line) => {
          const f = fileByPath(ydoc, p)
          if (!f) return toast(tr('没有找到 {0}', p), 'err')
          if (line) openLine(p, line)
          else openFile(f.id, 0, 0)
        },
        onInsert: insertFigure,
        onAgent: (issue) => {
          send(tr('请处理这条{0}：{1}', tr('错误'), issue.message.length > 160 ? issue.message.slice(0, 159) + '…' : issue.message), undefined, { issue })
          $('#chat-text').scrollIntoView({ block: 'nearest' })
        },
      })
    }
    $('#figure').hidden = false
  }
  /** Put a figure in the text: after the paragraph you were last in, or before \end{document}. */
  const insertFigure = (name: string) => {
    const target = (lastTex ? fileById(ydoc, lastTex) : null) ?? mainFile(ydoc)
    const t = target?.text
    if (!target || !t) return toast(tr('先打开一个 .tex 文件'), 'err')
    const src = t.toString()
    const end = src.search(/\\end\{document\}/)
    let at = viewState.get(target.id)?.anchor ?? -1
    if (at < 0 || at > src.length || (end >= 0 && at > end)) at = end >= 0 ? end : src.length
    else {
      const blank = src.indexOf('\n\n', at)
      at = blank < 0 || (end >= 0 && blank > end) ? (end >= 0 ? end : src.length) : blank + 1
    }
    const snippet = (at > 0 && src[at - 1] !== '\n' ? '\n' : '') + figureSnippet(name)
    const main = mainFile(ydoc)
    const mt = main?.text?.toString() ?? ''
    ydoc.transact(() => {
      t.insert(at, snippet)
      // \includegraphics needs graphicx
      if (main?.text && !/graphicx/.test(mt)) {
        const b = main.text.toString().search(/\\begin\{document\}/)
        if (b >= 0) main.text.insert(b, '\\usepackage{graphicx}\n')
      }
    })
    const now = t.toString().indexOf(snippet, Math.max(0, at - 40))
    openFile(target.id, now + snippet.indexOf('\\begin'), now + snippet.length - 1)
    toast(tr('已插入 figure 环境，记得写图注（\\caption）'))
  }
  $('#new-figure').onclick = () =>
    newFigureDialog(ydoc, (name) => {
      setTimeout(() => {
        const f = fileByPath(ydoc, figurePaths(name).data)
        if (f) openFile(f.id)
      }, 0)
    })
  $('#fig-mode').addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-fm]')
    const cur = currentId ? fileById(ydoc, currentId) : null
    const fig = cur ? figureOf(cur.path) : null
    if (!b || !fig) return
    const data = fileByPath(ydoc, figurePaths(fig.name).data)
    if (!data) return
    if (b.dataset.fm === 'chart') openFile(data.id)
    else openFile(cur!.id, 0, 0)
  })

  const openFile = (id: string, at?: number, end?: number) => {
    const e = fileById(ydoc, id)
    if (!e) return
    if (currentId && currentId !== id && !$('#editor').hidden) viewState.set(currentId, ed.state())
    const same = currentId === id && !$('#editor').hidden
    currentId = id
    localStorage.setItem(fileKey, id)
    const segs = e.path.split('/')
    selectedFolder = segs.slice(0, -1).join('/')
    const fig = figureOf(e.path)
    if (fig?.file === 'data.json' && at === undefined) {
      showFigure(fig.name)
      renderTree()
      renderCrumbs()
      return
    }
    if (e.text && extOf(e.path) === 'tex') lastTex = id
    if (e.text) {
      showEditor(true)
      if (!same) {
        let um = undoManagers.get(id)
        if (!um) undoManagers.set(id, (um = new Y.UndoManager(e.text)))
        const vs = viewState.get(id)
        ed.open(e.text, um, { readOnly: !canEdit, scrollTop: at === undefined ? vs?.scrollTop : undefined, anchor: at ?? vs?.anchor })
        applyDiagnostics()
        scheduleMarks(0)
        scheduleProposals(0)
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
          : `<div class="canvas-msg"><div><h3>${esc(e.path.split('/').pop())}</h3><p>${tr('二进制文件，不能在这里编辑。')}</p><p><a href="${esc(raw)}&download=1">${tr('下载')}</a></p></div></div>`
    }
    renderTree()
    renderCrumbs()
  }

  const openLine = (path: string, line: number) => {
    if (!openAtLine(path, line)) toast(`${tr('没有找到 {0}', path)}`, 'err')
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
      `<label class="lbl" for="path-in">${tr('文件路径（可以包含文件夹，例如 sections/intro.tex）')}</label><input class="field" id="path-in" value="${esc(value)}" spellcheck="false"><p class="muted small" id="path-err" style="margin:0"></p>`,
      `<button class="btn" data-close>${tr('取消')}</button><button class="btn primary" id="path-ok">${esc(okLabel)}</button>`,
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
      toast(`${tr('主文件改为 {0}', e.path)}`)
      compile()
    }
    if (act === 'rename') {
      pathModal(tr('重命名或移动'), e.path, tr('保存'), (input) => {
        const p = normalizePath(input)
        if (!p) return tr('路径不合法')
        if (p === e.path) return null
        if (fileByPath(ydoc, p)) return tr('已经有同名文件')
        ydoc.transact(() => renameFile(ydoc, id, p))
        return null
      })
    }
    if (act === 'delete') {
      const m = modal(tr('删除文件'), `<p>${tr('删除 {0}？', `<strong>${esc(e.path)}</strong>`)}</p><p class="muted small">${tr('删除会记入历史；文件里每个字的来源记录仍保留在服务端。')}</p>`, `<button class="btn" data-close>${tr('取消')}</button><button class="btn danger" id="del-ok">${tr('删除')}</button>`)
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
    pathModal(tr('新建文件'), dir + 'untitled.tex', tr('创建'), (input) => {
      const p = normalizePath(input)
      if (!p) return tr('路径不合法')
      if (fileByPath(ydoc, p)) return tr('已经有同名文件')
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
        toast(`${tr('文件名不合法：{0}', f.name)}`, 'err')
        continue
      }
      const exists = !!fileByPath(ydoc, p)
      try {
        await uploadFile(`/v1/docs/${docId}/files?path=${encodeURIComponent(p)}${exists ? '&overwrite=1' : ''}`, f)
        toast(`${tr('已上传 {0}', p)}`)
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
      : `<li class="muted small" style="padding:4px 12px">${tr('没有 \\section 等章节命令')}</li>`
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
    if (a.kind === 'system') return a.github ? 'gh' : 'orig'
    if (a.kind === 'human') return 'u:' + a.user_id
    if (a.kind === 'agent') return 't:' + a.task_id + (a.accepted_by ? '|' + a.accepted_by : '')
    return 'r'
  }
  const describeKey = (key: string): { label: string; color: string; cls: string } => {
    if (key === 'orig') return { label: tr('原稿'), color: '#3d2a75', cls: '' }
    if (key === 'gh') return { label: tr('来自 GitHub'), color: '#8b93a7', cls: 'human' }
    if (key === 'unknown') return { label: tr('未知来源'), color: '#6e609c', cls: '' }
    if (key === 'r') return { label: tr('撤回时恢复'), color: REVERT_COLOR, cls: 'revert' }
    if (key.startsWith('t:')) {
      const [task, acceptedBy] = key.slice(2).split('|')
      const a = [...actors.values()].find((x) => x.task_id === task)
      const label = tr('agent · {0} · 责任人 {1}', a?.task_title ?? tr('任务'), a?.user_name ?? '—')
      return { label: acceptedBy ? `${label} · ${tr('{0} 审阅接受', acceptedBy)}` : label, color: AGENT_COLOR, cls: 'agent' }
    }
    const uid = key.slice(2)
    const a = [...actors.values()].find((x) => x.user_id === uid && x.kind === 'human')
    return { label: (a?.user_name ?? (uid === me.id ? me.name : tr('某位成员'))) + (uid === me.id ? tr('（你）') : ''), color: userColor(uid), cls: 'human' }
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
        const title = `<b style="color:${d.color}">${esc(d.label)}</b><span>${tr('{0}:{1} · 点击跳到源码', esc(f.path), line)}</span>`
        for (const sg of segments(ptext, hit[0], hit[1])) marks.push({ ...sg, color: d.color, cls: 'auth ' + (d.cls || 'other'), title, data: { kind: 'author', fileId: f.id, start: r.start, end: r.end } })
      }
    }
    return marks
  }
  const PROPOSAL_COLOR = '#fee440'
  /** the proposals marked on the PDF now: the review card steps through these */
  let propMarked = new Set<string>()
  const proposalMarks = (): PdfMark[] => {
    propMarked = new Set()
    if (proposalView) return []
    const placed = review.placed().filter((x) => !x.stale && x.start !== null)
    if (!placed.length) return []
    const marks: PdfMark[] = []
    const proj = projectDocument(ydoc)
    const ptext = pdfText(pdf.pageTexts)
    for (const x of placed) {
      let a = x.start!
      let b = x.end!
      // an insertion, or a change of spacing alone, has no letters of its own on the PDF (and a
      // space no box): mark the word before it, or after it at the start of the text
      const src = fileById(ydoc, x.p.file_id)?.text?.toString() ?? ''
      if (!src.slice(a, b).trim()) {
        let e = a
        while (e > 0 && /\s/.test(src[e - 1])) e--
        let s = e
        while (s > 0 && !/\s/.test(src[s - 1])) s--
        if (e > s) [a, b] = [s, e]
        else {
          s = b
          while (s < src.length && /\s/.test(src[s])) s++
          e = s
          while (e < src.length && !/\s/.test(src[e])) e++
          ;[a, b] = [s, e]
        }
      }
      const pr = projectRange(proj, x.p.file_id, a, Math.max(b, a + 1))
      if (!pr) continue
      const hit = locate(proj.text, ptext.text, pr[0], pr[1])
      if (!hit) continue
      const title = `<b style="color:${PROPOSAL_COLOR}">${tr('agent 提议 · 待审')}</b><span>${x.p.before ? `<del>${esc(x.p.before)}</del> ` : ''}→ ${x.p.after ? `<ins>${esc(x.p.after)}</ins>` : tr('（删除）')}</span><span>${tr('点击在这里审阅')}</span>`
      const cls = x.p.id === (pdfCard.current ?? pdfFocus) ? 'prop current' : 'prop'
      for (const sg of segments(ptext, hit[0], hit[1])) marks.push({ ...sg, color: PROPOSAL_COLOR, cls, title, data: { kind: 'proposal', id: x.p.id } })
      propMarked.add(x.p.id)
    }
    return marks
  }
  const refreshPdfMarks = async () => {
    if (!pdf.pageTexts.length) return
    pdf.setMarks([...(await authorMarks()), ...proposalMarks(), ...spotMarks()])
    if (revealAfterMarks) {
      const id = revealAfterMarks
      revealAfterMarks = null
      pdf.reveal((m) => isProposal(m, id))
    }
  }
  const schedulePdfMarks = (ms = 500) => {
    clearTimeout(pdfMarksTimer)
    pdfMarksTimer = window.setTimeout(refreshPdfMarks, ms)
  }
  pdf.onLoaded = () => {
    schedulePdfMarks(0)
    if (!localStorage.getItem('inktrace.hint.synctex')) {
      localStorage.setItem('inktrace.hint.synctex', '1')
      toast(tr('提示：在 PDF 上按住或双击，就跳到对应的 LaTeX 源码。'), 'info', 7000)
    }
  }
  pdf.onSourceRequest = async (page, x, y) => {
    const hash = lastCompile?.hash
    const r = await api<{ found: boolean; path?: string; line?: number }>(
      `/v1/docs/${docId}/synctex?page=${page}&x=${x.toFixed(2)}&y=${y.toFixed(2)}${hash ? '&hash=' + encodeURIComponent(hash) : ''}`,
    ).catch(() => null)
    if (!r?.found || !r.path || !r.line || !openAtLine(r.path, r.line)) toast(tr('这里对不到源码（可能是页眉、页码或模板里的内容）'))
  }
  /** Open a file with one line selected; false if there is no such text file. */
  function openAtLine(p: string, line: number) {
    const f = fileByPath(ydoc, p)
    const text = f?.text?.toString()
    if (!f || text === undefined) return false
    const lines = text.split('\n')
    const ln = Math.max(1, Math.min(line, lines.length))
    let at = 0
    for (let i = 0; i < ln - 1; i++) at += lines[i].length + 1
    if (center.dataset.view === 'pdf') setView('split')
    openFile(f.id, at, at + lines[ln - 1].length)
    return true
  }
  // review on the PDF: a card at each proposal's mark
  const pdfCard = createPdfReview({
    pdf,
    canEdit,
    order: () => review.order(),
    marked: () => propMarked,
    around: (x) => {
      const t = fileById(ydoc, x.p.file_id)?.text?.toString() ?? ''
      if (x.start === null) return { before: '', after: '' }
      const a = Math.max(0, x.start - 60)
      const b = Math.min(t.length, (x.end ?? x.start) + 60)
      // whole words of the same paragraph: whole lines outward, up to a blank line or a line of
      // commands (\section{…})
      const stop = (l: string) => !l.trim() || /^\s*\\[a-zA-Z]/.test(l)
      const pre = t.slice(a, x.start).replace(a > 0 ? /^\S*\s/ : /^/, '').split('\n')
      const post = t.slice(x.end ?? x.start, b).replace(b < t.length ? /\s\S*$/ : /$/, '').split('\n')
      const before = [pre.pop()!]
      while (pre.length && !stop(pre[pre.length - 1])) before.unshift(pre.pop()!)
      const after = [post.shift()!]
      while (post.length && !stop(post[0])) after.push(post.shift()!)
      return { before: before.join('\n'), after: after.join('\n') }
    },
    task: (id) => {
      const t = tasks.find((x) => x.id === id)
      return { title: t ? taskTitle(t) : tr('任务'), owner: nameOf(t?.created_by ?? null), model: modelLabel(t?.params) }
    },
    decide: (id, action, comment) => review.decide(id, action, comment),
    decideMany: (ids, action) => review.decideMany(ids, action),
    inPanel: (id) => {
      showTab('review')
      review.focus(id)
    },
    changed: () => schedulePdfMarks(0),
  })
  pdf.onMarksDrawn = () => pdfCard.update()
  // a click elsewhere on the PDF puts the card away
  $('#pdf').addEventListener('click', (e) => {
    if (pdfCard.current && !(e.target as HTMLElement).closest('.pdf-card, .pdf-mark')) pdfCard.close()
  })
  pdf.onMarkClick = (m) => {
    const d = m.data as { kind: string; fileId: string; start: number; end: number; id?: string }
    if (d?.kind === 'proposal') pdfCard.open(d.id!)
    else if (d?.kind === 'author') openFile(d.fileId, d.start, d.end)
    else onSpotClick(m)
  }
  const onSpotClick = (m: PdfMark) => {
    const d = m.data as { spotId: string }
    const s = findSignSpots(ydoc).find((x) => x.id === d.spotId)
    if (!s) return
    if (s.kind === 'date') return toast(tr('日期会在签字时自动填写。'))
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
      const label = s.signed ? `${tr('已签 · {0}', rec?.user_name ?? '')}` : s.kind === 'seal' ? tr('在此盖章') : s.kind === 'date' ? tr('签字时自动填日期') : tr('在此签字')
      const title = s.signed
        ? `<b style="color:${color}">${esc(s.label)} · ${s.kind === 'seal' ? tr('已盖章') : tr('已签')}</b><span>${esc(rec?.user_name ?? '')}${rec?.user_login ? ' @' + esc(rec.user_login) : ''}</span><span>${esc(rec?.signed_at_local ?? '')}</span><span>${tr('人脸核验 {0} · 记录 #{1}', rec?.face_score != null ? tr('通过 · 相似度 ') + rec.face_score.toFixed(2) : '—', esc(rec?.id.slice(1, 9) ?? ''))}</span>`
        : `<b style="color:${color}">${esc(s.label)}</b><span>${todo ? (canSign ? tr('点击') + (s.kind === 'seal' ? tr('盖章') : tr('签字')) + tr('（需要刷脸）') : tr('你在这个项目里不能签署')) : tr('签字时自动填写')}</span>`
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
      toast(tr('签署前需要先登记本人人脸'))
      if (!(await enrollFace())) return null
      m = await loadMe(true)
    }
    return captureFace({
      title: tr('刷脸确认本人'),
      note: `${tr('你正在以「{0}」的身份{1}。照片会和你登记的人脸比对，并作为签署证据保存，只有你本人和项目所有者能查看。', m.name, what)}`,
      confirm: tr('确认并签署'),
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
        // retry only for face problems (no match, unusable photo); not for permission refusals
        if (!(err instanceof ApiError) || ![403, 422].includes(err.status) || /只能撤销|没有签署权限/.test(err.code ?? '')) return null
      }
    }
    return null
  }
  const startSign = async (id: string) => {
    const s = findSignSpots(ydoc).find((x) => x.id === id)
    if (!s || s.signed) return
    if (!canSign) return toast(tr('你在这个项目里不能签署'), 'err')
    const verb = s.kind === 'seal' ? tr('盖章') : tr('签字')
    const png = await signatureDialog({ title: `${verb} · ${s.label}`, kind: s.kind === 'seal' ? 'seal' : 'sign', name: me.name })
    if (!png) return
    const r = await withFace(`${tr('在「{0}」{1}', s.label, verb)}`, (photo) => api<{ records: SigRecord[]; chain: Chain; dated: boolean }>(`/v1/docs/${docId}/sign`, { spot_id: id, image: png, photo }))
    if (!r) return
    takeView(r)
    toast(`${tr('已{0}：本人核验通过{1}，正在重新编译', verb, r.dated ? tr('，并填写了日期') : '')}`)
    renderSign()
    compile()
  }
  const unsign = async (id: string) => {
    const s = findSignSpots(ydoc).find((x) => x.id === id)
    if (!s) return
    const r = await withFace(`${tr('撤销「{0}」的{1}', s.label, s.kind === 'seal' ? tr('印章') : tr('签名'))}`, (photo) => api<{ records: SigRecord[]; chain: Chain }>(`/v1/docs/${docId}/unsign`, { spot_id: id, photo }))
    if (!r) return
    takeView(r)
    toast(tr('已撤销：撤销本身也记入了签署证据链'))
    renderSign()
    compile()
  }
  const evidenceDialog = () => {
    const rows = sigRecords
      .map((r, i) => {
        const photo = r.has_photo && (r.user_id === me.id || myRole === 'owner') ? `<a href="${esc(withToken(`/v1/docs/${docId}/evidence/${r.id}/photo`))}" target="_blank" rel="noopener">${tr('核验照片')}</a>` : r.has_photo ? `<span class="muted">${tr('仅本人和所有者可见')}</span>` : ''
        return `<tr class="${chain.ok || (chain.broken_at ?? 1e9) > i ? '' : 'bad'}">
          <td class="num">${i + 1}</td>
          <td><b>${r.event === 'sign' ? (r.kind === 'seal' ? tr('盖章') : tr('签字')) : tr('撤销')}</b><div class="muted small">${esc(r.label)}</div></td>
          <td>${esc(r.user_name ?? '')}<div class="muted small">@${esc(r.user_login ?? '')}</div></td>
          <td class="num">${esc(r.signed_at_local)}<div class="muted small">${esc(r.signed_at)}</div></td>
          <td class="num">${r.face_score != null ? r.face_score.toFixed(2) : '—'}<div class="small">${photo}</div></td>
          <td class="hash" title="${tr('文档内容 sha256')}">${esc(r.doc_sha256.slice(0, 12))}…</td>
          <td class="hash" title="${esc(r.record_hash)}">#${esc(r.id.slice(1, 9))}<div class="muted small">${esc(r.record_hash.slice(0, 12))}…</div></td>
        </tr>`
      })
      .join('')
    modal(
      tr('签署证据'),
      `<div class="evidence">
        <p class="${chain.ok ? 'ok' : 'bad'}">${icon('shield')}${chain.ok ? `${tr('证据链完整：{0} 条记录，逐条哈希相连，任何一条被改动都会被发现。', chain.length)}` : `${tr('证据链校验失败：第 {0} 条记录和存档不一致，可能被改动过。', (chain.broken_at ?? 0) + 1)}`}</p>
        <div class="ev-table"><table><thead><tr><th>#</th><th>${tr('事件')}</th><th>${tr('本人')}</th><th>${tr('时间')}</th><th>${tr('人脸')}</th><th>${tr('文档')}</th><th>${tr('记录')}</th></tr></thead><tbody>${rows || `<tr><td colspan="7" class="muted">${tr('还没有签署记录')}</td></tr>`}</tbody></table></div>
        <p class="muted small">${tr('每条记录包含：本人账户、服务器时间（精确到毫秒）、签名图片和核验照片的 sha256、人脸相似度、签署后整份源稿的 sha256、上一条记录的哈希。PDF 上每个签名和印章下方印有姓名、时间和记录号。')}</p>
      </div>`,
      `<a class="btn" href="${esc(withToken(`/v1/docs/${docId}/evidence`))}" download="signing-evidence.json">${icon('download')}${tr('下载证据（JSON）')}</a><button class="btn primary" data-close>${tr('关闭')}</button>`,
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
          return `<li class="spot-item date"><span class="chip">${tr('日期')}</span><div class="sp-main"><b>${esc(s.label)}</b><span class="muted small">${tr('签字时自动填写 · {0}', where)}</span></div></li>`
        const mine = rec && rec.user_id === me.id
        const canUndo = s.signed && (mine || myRole === 'owner')
        return `<li class="spot-item ${s.signed ? 'done' : 'todo'}">
          <span class="chip ${s.signed ? 'ok' : 'warn'}">${s.signed ? (s.kind === 'seal' ? tr('已盖章') : tr('已签')) : s.kind === 'seal' ? tr('待盖章') : tr('待签字')}</span>
          <div class="sp-main"><b>${esc(s.label)}</b>
            ${s.signed && rec ? `<span class="small sp-who">${icon('shield')}${esc(rec.user_name ?? '')} · ${esc(rec.signed_at_local)}</span><span class="muted small">${tr('人脸相似度 {0} · 记录 #{1} · {2}', rec.face_score?.toFixed(2) ?? '—', esc(rec.id.slice(1, 9)), where)}</span>` : `<span class="muted small">${where}</span>`}
          </div>
          <div class="sp-acts">${s.signed ? (canUndo ? `<button class="btn ghost sm" data-unsign="${esc(s.id)}">${tr('撤销')}</button>` : '') : canSign ? `<button class="btn primary sm" data-sign="${esc(s.id)}">${icon('camera')}${s.kind === 'seal' ? tr('盖章') : tr('签字')}</button>` : ''}</div>
        </li>`
      })
      .join('')
    const log = sigRecords
      .slice()
      .reverse()
      .map((r) => `<li${r.removed_at ? ' class="removed"' : ''}><span class="num">${esc(r.signed_at_local.slice(5, 19))}</span> ${r.event === 'revoke' ? tr('{0} 撤销了「{1}」', `<b>${esc(r.user_name ?? '')}</b>`, esc(r.label)) : r.kind === 'seal' ? tr('{0} 在「{1}」盖了章', `<b>${esc(r.user_name ?? '')}</b>`, esc(r.label)) : tr('{0} 签署了「{1}」', `<b>${esc(r.user_name ?? '')}</b>`, esc(r.label))}${r.removed_at ? `<span class="muted"> · ${tr('已撤销')}</span>` : ''}</li>`)
      .join('')
    $('#sign').innerHTML = `
      <div class="card sign-sum">
        <div class="t-head"><strong>${tr('签署')}</strong><span class="chip ${need.length && done === need.length ? 'ok' : need.length ? 'warn' : ''}">${need.length ? `${done} / ${need.length}` : tr('无')}</span></div>
        <div class="meter" style="margin:8px 0"><i style="width:${need.length ? Math.round((100 * done) / need.length) : 0}%"></i></div>
        <p class="muted small" style="margin:0 0 8px">${need.length ? tr('自动找到源稿里“签字、签名、盖章、Signature”等字样后面的空白。每次签字、盖章都要本人刷脸，记下时间和证据。') : tr('这个项目里没有找到需要签字或盖章的地方。合同或标书里写“甲方（盖章）：____”“签字：____”这样的格式，就会自动识别。')}</p>
        ${sigRecords.length ? `<button class="chain ${chain.ok ? 'ok' : 'bad'}" data-evidence>${icon('shield')}${chain.ok ? `${tr('证据链完整 · {0} 条', chain.length)}` : tr('证据链校验失败')}<span class="grow"></span>${tr('查看证据 ›')}</button>` : ''}
      </div>
      <ol class="spots">${rows}</ol>
      ${log ? `<div class="pane-h" style="padding:16px 0 6px">${tr('签署记录')}</div><ol class="sig-log">${log}</ol>` : ''}`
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
  // fast preview: the compile whose PDF the viewer holds, and the fingerprints of what it shows
  let shownBase = ''
  let shownPages: string[] | null = null
  let previews = false
  let round = 0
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
      toast(auto ? tr('已开启自动编译') : tr('已关闭自动编译，按 Ctrl/⌘ + S 编译'))
    }
    const c = canEdit ? (t.closest<HTMLElement>('[data-compiler]')?.dataset.compiler as Compiler | undefined) : undefined
    if (c && c !== compilerOf(ydoc)) {
      ydoc.transact(() => setCompiler(ydoc, c))
      toast(`${tr('编译器改为 {0}', COMPILER_LABEL[c])}`)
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
    const mine = ++round
    $('#compile').classList.add('busy')
    status('', `<span class="spin"></span>${tr('编译中')}`)
    try {
      // the changed pages first when the server can (LuaTeX: about a second), then the full compile
      const r = await requestCompile(true)
      if (r.preview) {
        previews = await showPreview(r.preview).catch((err) => (console.error('preview failed', err), false))
        void finish(mine)
      } else if (r.compile) showCompile(r.compile)
    } catch (err) {
      status('warn', tr('编译请求失败'))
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
    // previews take a second: they can follow typing more closely than whole compiles
    compileTimer = window.setTimeout(compile, previews ? 900 : 2000)
  }
  /**
   * Ask for a compile. Safari and the desktop app give up on a request with no answer after a
   * minute, and a long paper can take longer: no request waits more than 25 seconds. A compile
   * still running answers "pending", and is asked for again; a dropped connection is retried.
   */
  type CompileReply = { compile?: CompileView; preview?: PreviewView; pending?: boolean; hash?: string }
  const requestCompile = async (preview: boolean): Promise<CompileReply> => {
    let r = await api<CompileReply>(`/v1/docs/${docId}/compile?wait=25${preview ? '&preview=1' : ''}`, {})
    for (let misses = 0; r.pending && r.hash && !disposed; ) {
      try {
        r = await api<CompileReply>(`/v1/docs/${docId}/compile?hash=${encodeURIComponent(r.hash)}&wait=25`)
        misses = 0
      } catch (err) {
        if (err instanceof ApiError || ++misses > 3) throw err
        await new Promise((ok) => setTimeout(ok, 2000))
      }
    }
    return r
  }
  // ------------------------------------------------------------ proposals on the PDF
  // The PDF as if the pending proposals were accepted (typeset from snapshots, nothing written);
  // off: the document as it is. Normal previews and compiles step it aside and bring it back.
  let proposalView = false
  let propRound = 0
  let propTimer = 0
  // the viewer remembers what the document showed before the proposals went on (pdf.save)
  let docSaved = false
  const paintPropBtn = () => {
    const b = app.querySelector<HTMLButtonElement>('#pdf-prop')
    if (!b) return
    b.setAttribute('aria-pressed', String(proposalView))
    b.hidden = !proposalView && !review.pendingCount()
  }
  const WHY: Record<string, string> = {
    nothing: tr('没有可以套用的提议'),
    off: tr('这台服务器没有开快速预览，没法在 PDF 里看提议的效果'),
    engine: tr('只有 LuaLaTeX 项目能在 PDF 里看提议的效果'),
    'no snapshots': tr('先完整编译一次，之后就能在 PDF 里看提议的效果'),
    definition: tr('有提议靠近定义（\\newcommand 等），接受后完整编译才能看到效果'),
    preamble: tr('有提议在 \\begin{document} 之前，接受后完整编译才能看到效果'),
  }
  const scheduleProposalView = (ms = 700) => {
    clearTimeout(propTimer)
    propTimer = window.setTimeout(() => {
      // every proposal decided: the view ends by itself
      if (!review.pendingCount()) return void (proposalView && setProposalView(false))
      void showProposalView()
    }, ms)
  }
  const showProposalView = async () => {
    const mine = ++propRound
    status('', `<span class="spin"></span>${tr('正在排版提议…')}`)
    const r = await api<{ preview: PreviewView | null; why?: string; applied: number; stale: number }>(`/v1/docs/${docId}/proposals/preview`, {}).catch((err) => {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
      return null
    })
    if (mine !== propRound || !proposalView || disposed) return
    if (!r?.preview) {
      if (r) toast(WHY[r.why ?? ''] ?? tr('这次没法在 PDF 里预览提议的效果'))
      proposalView = false
      paintPropBtn()
      showCompile(lastCompile)
      return
    }
    const p = r.preview
    if (shownBase !== p.base) {
      lastPdf = p.base_pdf_url
      await pdf.load(withToken(p.base_pdf_url))
      shownBase = p.base
      docSaved = false
    }
    if (mine !== propRound || !proposalView) return
    if (!docSaved) {
      pdf.save()
      docSaved = true
    }
    await pdf.patch(p.pdf_url ? withToken(p.pdf_url) : null, p.pages, p.total)
    if (mine !== propRound || !proposalView) return
    status('', `${icon('eye')}${tr('显示提议效果')}`)
    $('#c-meta').textContent = tr('{0} 处提议', r.applied) + (r.stale ? ' · ' + tr('{0} 处原文已改，没算进去', r.stale) : '')
    schedulePdfMarks(0)
  }
  /** Back to the document as it showed (before a normal preview or compile, or when turned off). */
  const stepAside = () => {
    if (!proposalView) return false
    propRound++
    clearTimeout(propTimer)
    if (docSaved) pdf.restore()
    docSaved = false
    return true
  }
  const setProposalView = (on: boolean) => {
    if (on === proposalView) return
    if (!on) stepAside()
    proposalView = on
    paintPropBtn()
    if (on) void showProposalView()
    else {
      showCompile(lastCompile)
      schedulePdfMarks(0)
    }
  }
  $('#pdf-prop').onclick = () => setProposalView(!proposalView)

  /** The full compile behind a preview; a newer change makes this one moot. */
  const finish = async (mine: number) => {
    try {
      const r = await requestCompile(false)
      if (mine === round && !disposed && r.compile) showCompile(r.compile)
    } catch (err) {
      if (mine === round) status('warn', tr('编译请求失败'))
    }
  }
  const showPreview = async (p: PreviewView) => {
    const back = stepAside()
    try {
      return await showDocPreview(p)
    } finally {
      if (back) scheduleProposalView(300)
    }
  }
  const showDocPreview = async (p: PreviewView) => {
    // the pages go on top of the PDF of compile `base`: the viewer must hold that one
    if (shownBase !== p.base) {
      lastPdf = p.base_pdf_url
      await pdf.load(withToken(p.base_pdf_url))
      shownBase = p.base
    }
    if (!(await pdf.patch(p.pdf_url ? withToken(p.pdf_url) : null, p.pages, p.total))) return false
    shownPages = p.fingerprints
    status('', `<span class="spin"></span>${tr('已预览，完整编译中')}`)
    $('#c-meta').textContent = tr('预览 {0} 秒', (p.ms / 1000).toFixed(1))
    return true
  }

  const showCompile = (c: CompileView | null) => {
    lastCompile = c
    if (!c) return
    // the proposal view steps aside while the document's own PDF changes, and comes back after
    const back = proposalView && stepAside()
    if (c.ok) status('ok', `${icon('check')}${tr('已编译')}`)
    else if (c.pdf_url) status('warn', `${icon('alert')}${tr('{0} 个错误', c.errors)}`)
    else status('red', `${icon('alert')}${tr('编译失败')}`)
    $('#c-meta').textContent = `${c.engine ? c.engine + ' · ' : ''}${c.cached ? tr('无变化') : tr('{0} 秒', (c.ms / 1000).toFixed(1))}${c.pdf_bytes ? ' · ' + Math.max(1, Math.round(c.pdf_bytes / 1024)) + ' KB' : ''}`
    const n = c.errors + c.warnings
    const cnt = $('#issues-count')
    cnt.hidden = !n
    cnt.textContent = String(n)
    cnt.classList.toggle('err', c.errors > 0)
    renderIssues()
    if (c.errors && $('#issues').hidden && !c.ok) toggleIssues(true)
    if (c.pdf_url && c.pdf_url !== lastPdf) {
      lastPdf = c.pdf_url
      // the full compile shows exactly what a preview already shows: keep it, nothing to download
      const same = !!c.pages && !!shownPages && pdf.pageCount === c.pages.length && c.pages.every((h, i) => h === shownPages![i])
      if (same) {
        pdf.rebase()
        shownBase = c.hash
        if (back) scheduleProposalView(300)
      } else {
        shownBase = ''
        pdf
          .load(withToken(c.pdf_url))
          .then(() => {
            shownBase = c.hash
            if (back) scheduleProposalView(0)
          })
          .catch((err) => {
            console.error('PDF preview failed', err)
            toast(tr('PDF 预览失败：') + String(err?.message ?? err), 'err')
          })
      }
      shownPages = c.pages ?? null
    } else {
      if (!c.pdf_url && !lastPdf) pdf.clear(tr('没有生成 PDF，请查看日志里的错误'))
      // the same PDF as before: the proposal view comes straight back
      if (back) scheduleProposalView(300)
    }
    applyDiagnostics()
  }
  // Warnings fold into one group per package (tagpdf, acmart …) and repeats that differ only in
  // standalone numbers (line 17, struct 520; not the 1 in a label a1) show once with a count. Errors always stay open. Open groups survive recompiles.
  const openGroups = new Set<string>()
  type IssueRow = { issue: Issue; text: string; n: number; sig: string }
  const renderIssues = () => {
    const c = lastCompile
    if (!c) return
    const groups = new Map<string, { label: string; level: Issue['level']; rows: IssueRow[]; total: number }>()
    for (const i of c.issues) {
      if (i.level === 'error') continue
      const pkg = i.level === 'warning' ? /^\[([^\]]+)\]\s*/.exec(i.message) : null
      const key = i.level === 'badbox' ? '~badbox' : pkg?.[1] ?? 'LaTeX'
      let g = groups.get(key)
      if (!g) groups.set(key, (g = { label: key === '~badbox' ? '' : key, level: i.level, rows: [], total: 0 }))
      g.total++
      const text = pkg ? i.message.slice(pkg[0].length) : i.message
      const sig = i.level === 'badbox' ? String(g.total) : text.replace(/\b\d+(?:\.\d+)?\b/g, '#')
      const same = g.rows.find((r) => r.sig === sig)
      if (same) same.n++
      else g.rows.push({ issue: i, text, n: 1, sig })
    }
    const list = [...groups.entries()].sort(([a], [b]) => Number(a === '~badbox') - Number(b === '~badbox'))
    const folding = list.filter(([, g]) => g.total > 1).map(([k]) => k)
    const allOpen = folding.length > 0 && folding.every((k) => openGroups.has(k))
    const at = (i: Issue) => (i.file && i.line ? `<button class="link" data-path="${esc(i.file)}" data-line="${i.line}">${esc(i.file)}:${i.line}</button>` : '')
    const lv = (l: Issue['level']) => `<span class="lv">${l === 'error' ? tr('错误') : l === 'badbox' ? tr('排版溢出') : tr('警告')}</span>`
    const times = (n: number) => (n > 1 ? `<span class="x">×${n}</span>` : '')
    const toAgent = (issue: Record<string, unknown>) =>
      canEdit && agentInfo?.current ? `<button type="button" class="link to-agent" data-to-agent="${esc(JSON.stringify(issue))}" title="${tr('让 agent 看看怎么修')}">${icon('spark')}${tr('交给 agent')}</button>` : ''
    const single = (i: Issue) => `<li class="iss-${i.level}">${lv(i.level)}${at(i)}<span class="msg">${esc(i.message)}</span>${i.level === 'badbox' ? '' : toAgent({ level: i.level, message: i.message, file: i.file, line: i.line })}</li>`
    const group = (key: string, g: { label: string; level: Issue['level']; rows: IssueRow[]; total: number }) =>
      g.total === 1
        ? single(g.rows[0].issue)
        : `<li class="iss-grp iss-${g.level}"><details data-g="${esc(key)}"${openGroups.has(key) ? ' open' : ''}>
            <summary>${icon('chevronRight')}${lv(g.level)}${g.label ? `<span class="g-name">${esc(g.label)}</span>` : ''}<span class="g-n">${g.total}</span><span class="msg g-first">${esc(g.rows[0].text)}</span>${g.level === 'badbox' ? '' : toAgent({ level: g.level, message: (g.label ? `[${g.label}] ` : '') + g.rows[0].text, file: g.rows[0].issue.file, line: g.rows[0].issue.line, count: g.total })}</summary>
            <ol class="iss">${g.rows.map((r) => `<li>${at(r.issue)}<span class="msg">${esc(r.text)}</span>${times(r.n)}</li>`).join('')}</ol>
          </details></li>`
    const box = $('#issues')
    box.innerHTML = `
      <div class="iss-h"><strong>${c.errors ? `${tr('{0} 个错误', c.errors)}` : tr('没有错误')}</strong><span class="muted">${tr('{0} 个警告{1}', c.warnings, list.some(([k]) => k === '~badbox') ? ` ${tr('· {0} 处排版溢出', groups.get('~badbox')!.total)}` : '')}</span><span class="grow"></span>${folding.length ? `<button class="link" id="iss-all">${allOpen ? tr('全部折叠') : tr('全部展开')}</button>` : ''}<a href="${esc(withToken(`/v1/docs/${docId}/compile/log`))}" target="_blank" rel="noopener">${tr('完整日志')}</a></div>
      <ol class="iss">${c.issues.filter((i) => i.level === 'error').map(single).join('')}${list.map(([k, g]) => group(k, g)).join('') || (c.errors ? '' : `<li class="muted">${tr('编译通过。')}</li>`)}</ol>`
    box.querySelectorAll<HTMLDetailsElement>('details[data-g]').forEach((d) =>
      d.addEventListener('toggle', () => {
        if (d.open) openGroups.add(d.dataset.g!)
        else openGroups.delete(d.dataset.g!)
        const all = box.querySelector<HTMLButtonElement>('#iss-all')
        if (all) all.textContent = folding.every((k) => openGroups.has(k)) ? tr('全部折叠') : tr('全部展开')
      }),
    )
    const all = box.querySelector<HTMLButtonElement>('#iss-all')
    if (all)
      all.onclick = () => {
        const open = !folding.every((k) => openGroups.has(k))
        for (const k of folding) open ? openGroups.add(k) : openGroups.delete(k)
        renderIssues()
      }
  }
  const toggleIssues = (on = $('#issues').hidden) => {
    $('#issues').hidden = !on
    $('#issues-btn').setAttribute('aria-pressed', String(on))
  }
  $('#issues-btn').onclick = () => toggleIssues()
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
    const bar = keys.map(([k, n]) => `<i style="width:${((100 * n) / Math.max(all, 1)).toFixed(2)}%;background:${describeKey(k).color}" title="${tr('{0} {1} 字', esc(describeKey(k).label), n)}"></i>`).join('')
    const legend = [['changed', tr('有修改的段落'), '#f4ecff'] as const]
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
      <div class="card"><strong>${tr('源稿来源')}</strong><span class="muted small">　${tr('按当前可见字符统计，共 {0} 字', all)}</span>
        <div class="share-bar">${bar}</div><div class="legend">${legend}</div>
        <p class="muted small" style="margin:0">${tr('每个字的来源由服务端绑定的写入身份决定，不依赖客户端自报。点“作者”按钮可以直接在源码里着色。')}</p></div>
      <div class="paras" style="margin-top:12px">${cards.join('') || `<p class="muted">${tr('还没有修改过的段落。')}</p>`}</div>`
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
    const items = (r.history as any[]).slice()
    const firstSeq = Math.min(...items.map((h) => h.first_seq))
    // accepted proposals: one line per person and task in a row
    for (let i = items.length - 1; i > 0; i--) {
      const a = items[i - 1]
      const b = items[i]
      if (a.accepted_by && a.accepted_by === b.accepted_by && a.task_id === b.task_id) {
        a.accepted_n = (a.accepted_n ?? 1) + (b.accepted_n ?? 1)
        a.first_seq = Math.min(a.first_seq, b.first_seq)
        a.last_seq = Math.max(a.last_seq, b.last_seq)
        a.updates += b.updates
        if (b.last_at > a.last_at) a.last_at = b.last_at
        items.splice(i, 1)
      }
    }
    const newestFirst = items.length > 1 && items[0].last_at > items[items.length - 1].last_at
    for (const x of (r.rejected ?? []) as any[]) items.push({ kind: 'rejected', ...x, last_at: x.at, first_seq: 0, last_seq: 0, updates: 0 })
    items.sort((a, b) => (newestFirst ? (a.last_at < b.last_at ? 1 : -1) : a.last_at < b.last_at ? -1 : 1))
    $('#history').innerHTML = items.length
      ? `<ol class="timeline">${items
          .map((h) => {
            let label = ''
            let color = '#9a8cc4'
            if (h.kind === 'system' && h.op_id?.startsWith('fig:')) (label = tr('图 {0} 重新生成', h.op_id.slice(4))), (color = '#8b93a7')
            else if (h.kind === 'system' && h.op_id?.startsWith('gh:pull:')) (label = tr('{0} 从 GitHub 拉取 {1}', h.user_name ?? tr('某位成员'), h.op_id.slice(8, 15))), (color = '#8b93a7')
            else if (h.kind === 'system' && h.op_id?.startsWith('gh:take:')) (label = tr('{0} 采用了 GitHub 上的版本', h.user_name ?? tr('某位成员'))), (color = '#8b93a7')
            else if (h.kind === 'system') label = h.first_seq === firstSeq ? (doc.source_name ? `${tr('导入 {0}', doc.source_name)}` : tr('创建项目')) : tr('系统写入')
            else if (h.kind === 'human') (label = `${tr('{0} 编辑', h.user_name ?? tr('某位成员'))}`), (color = userColor(String(h.user_name)))
            else if (h.kind === 'agent' && h.accepted_by) (label = `${tr('{0} 接受了 agent 的 {1} 处提议 · {2}', h.accepted_by, h.accepted_n ?? 1, h.task_title ?? tr('任务'))}`), (color = AGENT_COLOR)
            else if (h.kind === 'agent') (label = `${tr('{0} 指派 agent · {1}', h.user_name ?? tr('某位成员'), h.task_title ?? tr('任务'))}`), (color = AGENT_COLOR)
            else if (h.kind === 'rejected') {
              const said = h.comment ? ` <span class="muted">“${esc(h.comment)}”</span>` : ''
              return `<li style="--c:#8c7fc0"><div class="tl-t">${esc(tr('{0} 拒绝了 agent 的提议 · {1}', h.by ?? tr('某位成员'), h.task_title ?? tr('任务')))}</div><div class="tl-m">${esc(ago(h.at))} · ${h.before ? `<del>${esc(h.before)}</del>` : ''}${h.after ? `<ins>${esc(h.after)}</ins>` : ''}${said}</div></li>`
            }
            else if (h.kind === 'revert') (label = `${tr('{0} 撤回 · {1}', h.user_name ?? '', h.task_title ?? '')}`), (color = REVERT_COLOR)
            else label = tr('其他写入')
            const range = h.first_seq === h.last_seq ? `${tr('版本 {0}', h.last_seq)}` : `${tr('版本 {0}–{1}', h.first_seq, h.last_seq)}`
            return `<li style="--c:${color}"><div class="tl-t">${esc(label)}</div><div class="tl-m">${tr('{0} · {1} · {2} 次写入', esc(ago(h.last_at)), range, h.updates)}</div></li>`
          })
          .join('')}</ol>`
      : `<p class="muted">${tr('还没有历史。')}</p>`
  }

  // ------------------------------------------------------------ people
  const renderPeople = () => {
    const humans = new Map<string, { name: string; chars: number }>()
    for (const a of actors.values()) {
      if (a.kind !== 'human' || !a.user_id) continue
      const h = humans.get(a.user_id) ?? { name: a.user_name ?? tr('某位成员'), chars: 0 }
      h.chars += a.chars
      humans.set(a.user_id, h)
    }
    $('#people').innerHTML = `
      <div class="pane-h" style="padding:0 0 8px">${tr('在线 · {0}', online.length)}</div>
      <ul class="people">${online.map((p) => `<li><span class="avatar" style="--c:${esc(p.color)}">${esc(initials(p.name))}</span><span class="who">${esc(p.name)}${p.id === me.id ? tr('（你）') : ''}</span><span class="chip ok"><span class="dot"></span>${tr('在线')}</span></li>`).join('') || `<li class="muted">${tr('只有你')}</li>`}</ul>
      <div class="pane-h" style="padding:18px 0 8px">${tr('参与过编辑')}</div>
      <ul class="people">${[...humans.entries()].map(([uid, h]) => `<li><span class="avatar" style="--c:${userColor(uid)}">${esc(initials(h.name))}</span><span class="who">${esc(h.name)}${uid === me.id ? tr('（你）') : ''}</span><span class="muted num">${tr('{0} 字', h.chars)}</span></li>`).join('') || `<li class="muted">${tr('还没有人编辑源稿')}</li>`}</ul>
      <p class="muted small" style="margin-top:18px">${tr('分享链接给同事；对方登录后打开即可实时协作，每个人的修改分别记录。')}</p>`
  }

  const refreshTab = async () => {
    if (activeTab === 'review') review.render()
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
  /** decisions on proposals asked for in words, waiting for a person (or done) */
  interface Plan {
    items: Array<{ ids: string[]; action: 'accept' | 'reject'; comment: string | null }>
    status: 'waiting' | 'done' | 'cancelled'
    by_name?: string | null
    result?: { accepted: number; rejected: number; failed: number } | null
  }
  interface Msg {
    i18n?: { key: string; params: unknown[] } | null
    data?: { plan?: Plan; from_home?: string } | null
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
  // the model, the mode, and what the agent is pointed at
  let agentInfo: AgentInfo | null = null
  let agentMode: 'review' | 'direct' = localStorage.getItem('inktrace.agentMode') === 'direct' ? 'direct' : 'review'
  let selDismissed = ''

  const isReviewTask = (t: Task) => t.params?.mode === 'review' || t.kind === 'revise'
  const reviewTotals = (t: Task) => {
    const rv = t.review ?? ({} as NonNullable<Task['review']>)
    const pending = rv.pending ?? 0
    const accepted = rv.accepted ?? 0
    const rejected = rv.rejected ?? 0
    return { pending, accepted, rejected, total: pending + accepted + rejected }
  }
  const note = (t: Task) => {
    const p = t.progress ?? {}
    const r = t.report ?? {}
    const out: string[] = []
    const byModel = t.kind === 'edit' || t.kind === 'revise'
    if (t.status === 'queued') out.push(tr('等待开始。同一项目同一时间只运行一个写入任务。'))
    if (t.status === 'running' && byModel && !p.total) out.push(tr('{0} 正在读稿子、想怎么改…', esc(modelLabel(t.params))))
    else if (t.status === 'running' && isReviewTask(t)) out.push(tr('正在把每一处标成提议…'))
    else if (t.status === 'running') out.push(p.waiting ? tr('剩下的位置有人正在输入，agent 等他们停下再改。') : `${tr('正在修改{0}，改动会立即出现在所有人的源码里。', p.current_path ? ` ${esc(p.current_path)}` : '')}`)
    if ((t.status === 'completed' || t.status === 'partial') && isReviewTask(t)) {
      const v = reviewTotals(t)
      out.push(v.total ? tr('提出 {0} 处修改：待审 {1}，已接受 {2}，已拒绝 {3}。', v.total, v.pending, v.accepted, v.rejected) : tr('没有提出修改。'))
    } else if ((t.status === 'completed' || t.status === 'partial') && byModel) out.push(r.total ? tr('已写入 {0} 处修改（共 {1} 处）。', r.applied ?? 0, r.total) : tr('没有提出修改。'))
    else if (t.status === 'completed') out.push(`${tr('已替换 {0} 处{1}。', r.applied ?? 0, r.deferred ? `${tr('，其中 {0} 次因有人正在输入而延后', r.deferred)}` : '')}`)
    else if (t.status === 'partial') out.push(`${tr('已替换 {0} 处，还剩 {1} 处没有处理。', r.applied ?? 0, r.remaining ?? '?')}`)
    if (Array.isArray(r.skipped) && r.skipped.length) out.push(`<span class="warn">${tr('{0} 处没能对上原文，已跳过。', r.skipped.length)}</span>`)
    if (t.status === 'cancelled' && isReviewTask(t)) out.push(tr('已停止。还没审阅的提议已作废。'))
    else if (t.status === 'cancelled') out.push(`${tr('已停止。停止前完成的 {0} 处修改仍在源稿中；停止之后的写入全部被服务端拒绝。', r.applied ?? p.applied ?? 0)}`)
    if (t.status === 'failed') out.push(`<span class="warn">${tr('失败：{0}', esc(r.reason ?? tr('未知原因')))}</span>`)
    if (t.reverted_at && t.revert_report) {
      const rr = t.revert_report
      out.push(`${tr('已撤回：移除 agent 写的 {0} 字，恢复原文 {1} 字。', rr.removedChars, rr.restoredChars)}`)
      if (rr.interleaved?.length) {
        out.push(`<span class="warn">${tr('{0} 个文件里有人在 agent 的文字中间补充了内容，已原样保留，请人工对照：', rr.interleaved.length)}</span> ${rr.interleaved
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
    if (!list) return `<li class="muted">${tr('加载中…')}</li>`
    if (!list.length) return `<li class="muted">${tr('还没有操作。')}</li>`
    return list
      .map((r) => {
        const ok = r.status === 'applied'
        const what = r.before !== undefined ? `<del>${esc(r.before)}</del><ins>${esc(r.after ?? '')}</ins>` : esc(r.status)
        const why = ok ? '' : ` <span class="muted">${esc(r.status)}${r.reason ? ' · ' + esc(r.reason) : ''}</span>`
        const canRevert = ok && !r.reverted_at && !t.reverted_at
        const where = r.file_id ? `${r.file_id}:${r.start ?? 0}:${(r.start ?? 0) + String(r.after ?? '').length}` : ''
        return `<li class="rc"><span class="${ok ? 'ok' : 'bad'}">${ok ? icon('check') : icon('alert')}</span><span class="what">${what}${why}${r.reverted_at ? ` <span class="muted">· ${tr('已撤回')}</span>` : ''}</span>
          <span class="rc-acts">${where ? `<button class="link" data-locate="${esc(where)}" title="${esc(r.path ?? '')}">${tr('定位')}</button>` : ''}${canRevert ? `<button class="link" data-revert-op="${esc(r.op_id)}">${tr('撤回')}</button>` : ''}</span></li>`
      })
      .join('')
  }

  /** what the agent did in a step, in the reader's language */
  const stepAction = (a: StepAction) =>
    a.tool === 'compile' ? tr('编译') : a.tool === 'outline' ? tr('看大纲') : a.tool === 'search' ? tr('搜索“{0}”', a.text ?? '') : a.tool === 'read' ? tr('读 {0} 第 {1}–{2} 行', a.path ?? '', a.from ?? 1, a.to ?? a.from ?? 1) : a.tool === 'page' ? tr('看第 {0} 页', a.page ?? 1) : String(a.tool)
  const stepSaw = (s: NonNullable<StepSaw>) =>
    !s.ok ? tr('编译失败') : [s.pages ? tr('{0} 页', s.pages) : '', s.overfull ? tr('{0} 处 overfull', s.overfull) : '', s.errors ? tr('{0} 个错误', s.errors) : ''].filter(Boolean).join('，')
  const taskCard = (t: Task) => {
    const p = t.progress ?? {}
    const v = reviewTotals(t)
    const rv = isReviewTask(t)
    const total = rv ? v.total : Number(p.total ?? t.report?.total ?? 0)
    const done = rv ? v.accepted + v.rejected : Number(p.applied ?? t.report?.applied ?? 0)
    const written = rv ? v.accepted : done
    const mdl = modelLabel(t.params)
    const pct = total ? Math.round((100 * done) / total) : t.status === 'completed' ? 100 : 0
    const active = t.status === 'queued' || t.status === 'running'
    const [label, cls] = t.reverted_at ? [tr('已撤回'), ''] : STATUS[t.status]
    // a task the agent worked on in steps: where it is now, and what each step did
    const steps = (Array.isArray(t.report?.steps) ? t.report.steps : []) as Array<{ step: number; note: string; did: StepAction[]; saw: StepSaw }>
    const did = (xs: StepAction[] | undefined) => esc((Array.isArray(xs) ? xs : []).map(stepAction).join(' · '))
    const now = active && p.step ? `<div class="t-step">${tr('第 {0} 步：{1}', p.step, esc(String(p.note ?? '')))} <span class="muted small">${did(p.doing)}</span></div>` : ''
    const stepList = steps.length
      ? `<details class="t-steps" ${keepOpen('steps:' + t.id)}><summary>${tr('做了 {0} 步', steps.length)}</summary><ol>${steps.map((x) => `<li>${esc(x.note)} <span class="muted small">${did(x.did)}${x.saw ? ' → ' + esc(stepSaw(x.saw)) : ''}</span></li>`).join('')}</ol></details>`
      : ''
    return `<div class="task-card st-${t.status}" data-id="${esc(t.id)}">
      <div class="t-head"><strong>${esc(taskTitle(t))}</strong>${t.params?.parent ? `<span class="chip sm">${icon('spark')}${tr('来自我的 agent')}</span>` : ''}<span class="chip ${cls}">${label}</span></div>
      <div class="t-owner">${icon('user')}${tr('责任人：')}<b>${esc(nameOf(t.created_by))}</b><span class="muted">${tr('（指派 agent 的人；agent 的每处修改都记在这个人名下）')}</span></div>
      ${mdl ? `<div class="t-model">${icon('spark')}<span>${esc(mdl)}</span><span class="where ${t.params?.vendor ? 'out' : 'here'}">${esc(t.params?.where === 'local' ? (t.params?.vendor ? tr('从你的电脑发给 {0}', String(t.params.vendor)) : tr('在你的电脑上')) : whereLabel(String(t.params?.vendor ?? '')))}</span>${t.params?.where === 'local' && t.params?.host ? `<span class="muted small">${icon('laptop')}${esc(String(t.params.host))}</span>` : t.params?.where === 'key' ? `<span class="muted small">${icon('key')}${tr('你的 key')}</span>` : ''}${rv ? `<span class="chip sm">${tr('审阅')}</span>` : `<span class="chip sm">${tr('直接改')}</span>`}</div>` : rv ? `<div class="t-model"><span class="chip sm">${tr('审阅')}</span></div>` : ''}
      <div class="t-meta"><div class="meter"><i style="width:${pct}%"></i></div><span class="num">${done} / ${total || '—'}</span></div>
      <div class="t-note">${note(t)}</div>
      ${now}${stepList}
      <div class="t-actions">
        ${active ? `<button class="btn sm danger" data-act="stop">${icon('stop')}${tr('停止')}</button>` : ''}
        ${v.pending ? `<button class="btn sm primary" data-act="review">${icon('check')}${tr('去审阅（{0}）', v.pending)}</button>` : ''}
        ${!t.reverted_at && (written > 0 || active || v.pending > 0) ? `<button class="btn sm danger" data-act="revert">${icon('undo')}${tr('撤回本任务')}</button>` : ''}
        ${t.status === 'running' && p.current_file ? `<button class="btn sm" data-locate="${esc(p.current_file)}:${p.current_offset ?? 0}">${icon('locate')}${tr('跟到 agent')}</button>` : ''}
      </div>
      <details class="receipts" ${openReceipts.has(t.id) ? 'open' : ''}><summary>${tr('操作回执')}</summary><ol class="rc-list">${receiptList(t)}</ol></details>
    </div>`
  }

  const chatLog = $('#chat-log')
  const fmt = (s: string) => esc(s).replace(/\n/g, '<br>')
  const welcome = () => {
    const c = agentInfo?.current ? shown() : null
    const text = c
      ? `${tr('你好，我是 InkTrace agent，现在用的是 {0}。用自己的话告诉我要改什么；先在源码里选中一段，我就只改那一段。', esc(c.source.name + (c.model ? ' · ' + c.model : '')))}<br>${tr('「审阅」：我的每处改动先标出来，等你接受、拒绝，或拒绝并写意见。「直接改」：直接写进源稿，可以随时停止或撤回。我做的每一处都记在指派我的人名下。')}`
      : `${tr('你好，我是 InkTrace agent。我直接修改这个项目的 LaTeX 源稿，每一处修改都记在我的名下，你可以随时让我停止，或撤回整个任务、其中一项。')}<br>${tr('现在还没有接入语言模型，我能做的是在整个项目里查找替换。命令、注释和 \\label、\\cite 这类参数我不会碰；有人正在输入的段落我先跳过。')}`
    return `<li class="msg agent"><span class="avatar ai">${icon('spark')}</span><div class="bubble"><div class="who">agent</div>${text}</div></li>`
  }
  /** decisions asked for in words: go ahead without a card from now on (this browser) */
  const DECIDE = 'inktrace.decide'
  let proposalsById = new Map<string, ProposalView>()
  /** lists opened in the chat (a plan's pieces, a task's steps): they stay open when it is drawn again */
  const keptOpen = new Set<string>()
  const keepOpen = (key: string) => `data-keep-open="${esc(key)}"${keptOpen.has(key) ? ' open' : ''}`
  const planCard = (id: string, plan: Plan) => {
    const count = (a: 'accept' | 'reject') => plan.items.filter((x) => x.action === a).reduce((n, x) => n + x.ids.length, 0)
    const piece = (pid: string) => {
      const p = proposalsById.get(pid)
      if (!p) return ''
      const open = p.status === 'pending' ? ` <button type="button" class="link" data-plan-show="${esc(pid)}">${tr('定位')}</button>` : ''
      return `<li>${p.before ? `<del>${esc(p.before)}</del>` : ''}${p.after ? `<ins>${esc(p.after)}</ins>` : ''} <span class="muted small">${esc(p.path)}${p.line ? ':' + p.line : ''}</span>${open}</li>`
    }
    const items = plan.items
      .map(
        (x, i) => `<li class="plan-item">
          <span class="chip sm ${x.action === 'accept' ? 'ok' : 'warn'}">${x.action === 'accept' ? tr('接受 {0} 处', x.ids.length) : tr('拒绝 {0} 处', x.ids.length)}</span>
          ${x.comment ? `<span class="small">${tr('意见：{0}', esc(x.comment))}</span>` : ''}
          <details ${keepOpen(`${id}:${i}`)}><summary class="small">${tr('看是哪几处')}</summary><ol class="plan-pieces">${x.ids.map(piece).join('')}</ol></details>
        </li>`,
      )
      .join('')
    const foot =
      plan.status === 'waiting'
        ? canEdit
          ? `<div class="plan-acts"><button type="button" class="btn sm primary" data-plan-go="${esc(id)}">${icon('check')}${tr('确认执行')}</button><button type="button" class="btn sm ghost" data-plan-cancel="${esc(id)}">${tr('取消')}</button>
             <label class="small plan-auto"><input type="checkbox" data-plan-auto${localStorage.getItem(DECIDE) === 'auto' ? ' checked' : ''}> ${tr('以后直接执行，不用确认')}</label></div>`
          : ''
        : plan.status === 'done'
          ? `<p class="muted small">${tr('{0} 确认执行：接受 {1} 处，拒绝 {2} 处', esc(plan.by_name ?? ''), plan.result?.accepted ?? 0, plan.result?.rejected ?? 0)}${plan.result?.failed ? ' · ' + tr('{0} 处没有成功（原文已改，或已经处理过）', plan.result.failed) : ''}</p>`
          : `<p class="muted small">${tr('{0} 取消了', esc(plan.by_name ?? ''))}</p>`
    // a summary only when there is more than one kind of decision to sum up
    const sum = plan.items.length > 1 ? [count('accept') ? tr('接受 {0} 处', count('accept')) : '', count('reject') ? tr('拒绝 {0} 处', count('reject')) : ''].filter(Boolean).join(' · ') : ''
    return `<div class="plan-card ${plan.status}"><div class="plan-h"><b>${tr('要处理的提议')}</b>${sum ? `<span class="muted small">${sum}</span>` : ''}</div><ul class="plan-items">${items}</ul>${foot}</div>`
  }

  const renderChat = () => {
    const stick = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 90
    const byId = new Map(tasks.map((t) => [t.id, t]))
    const carded = new Set<string>()
    chatLog.innerHTML =
      welcome() +
      messages
        .map((m) => {
          if (m.role === 'user') {
            const mine = m.user_id === me.id
            // said while their request was being worked on (it went to that task), or handed here by their own agent
            const tag = m.task_id ? `<span class="chip sm">${tr('给正在做的任务')}</span>` : m.data?.from_home ? `<span class="chip sm">${icon('spark')}${tr('来自我的 agent')}</span>` : ''
            return `<li class="msg user${mine ? ' me' : ''}"><span class="avatar" style="--c:${userColor(m.user_id ?? '')}">${esc(initials(m.user_name ?? '?'))}</span><div class="bubble"><div class="who">${esc(m.user_name ?? tr('成员'))}${mine ? tr('（你）') : ''} · ${esc(ago(m.created_at))} ${tag}</div>${fmt(m.text)}</div></li>`
          }
          const t = m.task_id ? byId.get(m.task_id) : undefined
          const card = t && !carded.has(t.id) ? (carded.add(t.id), taskCard(t)) : ''
          return `<li class="msg agent"><span class="avatar ai">${icon('spark')}</span><div class="bubble"><div class="who">agent · ${esc(ago(m.created_at))}</div>${m.i18n ? fmt(tr(m.i18n.key, ...m.i18n.params)) : renderMarkdown(m.text)}${m.data?.plan ? planCard(m.id, m.data.plan) : ''}${card}</div></li>`
        })
        .join('')
    if (stick) chatLog.scrollTop = chatLog.scrollHeight
    // this person's own agent at work (a co-author's shows in the banner above)
    const running = tasks.some((t) => (t.status === 'running' || t.status === 'queued') && t.created_by === me.id)
    $('#chat-running').hidden = !running
    // their own request is being worked on: what they say now goes to it
    const mineRunning = tasks.some((t) => t.status === 'running' && t.kind === 'edit' && t.created_by === me.id)
    $<HTMLTextAreaElement>('#chat-text').placeholder = mineRunning
      ? tr('agent 正在做你的请求：现在说的话，它下一步就会看到（Shift + Enter 发送）')
      : tr('告诉 agent 要改什么，例如：把“方法”替换为“分析框架”（Shift + Enter 发送，Enter 换行）')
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
    const thinking = (t.kind === 'edit' || t.kind === 'revise') && !p.total
    const doing = thinking && p.step ? tr('{0} · 第 {1} 步 · {2}', esc(modelLabel(t.params)), p.step, esc(String(p.note ?? ''))) : ''
    // a co-author's request: its conversation is theirs, so the banner says whose it is
    const whose = t.created_by && t.created_by !== me.id ? ' · ' + tr('{0} 的请求', esc(nameOf(t.created_by))) : ''
    banner.innerHTML = `<span class="pulse"></span><span>${doing || (thinking ? tr('{0} 正在读稿子、想怎么改…', esc(modelLabel(t.params))) + ' · ' + esc(taskTitle(t)) : tr('agent 正在修改 · {0} · {1}/{2}', esc(taskTitle(t)), p.applied ?? 0, p.total ?? '?'))}${whose}</span>
      <button class="btn sm" id="follow" aria-pressed="${follow}">${follow ? tr('跟随中') : tr('跟随')}</button>
      <button class="btn sm" data-banner-stop="${esc(t.id)}">${icon('stop')}${tr('停止')}</button>`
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
    const [t, c, p] = await Promise.all([
      api(`/v1/docs/${docId}/tasks`).catch(() => null),
      api(`/v1/docs/${docId}/chat`).catch(() => null),
      api<{ proposals: ProposalView[] }>(`/v1/docs/${docId}/proposals`).catch(() => null),
    ])
    if (!t || !c) return
    for (const id of openReceipts) await loadReceipts(id)
    // positions move as people type; compare only what was decided
    const props = p ? p.proposals.map((x) => x.id + x.status).join() : ''
    const json = JSON.stringify(t.tasks) + JSON.stringify(c.messages) + props + JSON.stringify([...openReceipts].map((id) => receiptCache.get(id)))
    if (json === agentJson) return
    agentJson = json
    tasks = t.tasks
    messages = c.messages
    if (p) {
      review.set(p.proposals)
      proposalsById = new Map(p.proposals.map((x) => [x.id, x]))
    }
    review.render()
    scheduleProposals(0)
    schedulePdfMarks(300)
    renderChat()
    renderBanner()
  }
  every(1000, pollAgent)
  pollAgent().then(() => (chatLog.scrollTop = chatLog.scrollHeight))

  // voice input into the chat box, while it listens
  let voice: Dictation | null = null
  // `command`: what the chat buttons mean, so they work whatever the interface language
  const send = async (text: string, command?: string, extra: Record<string, unknown> = {}) => {
    text = text.trim()
    if (!text) return
    voice?.abort() // what it would still hear would land in the emptied box
    const ta = $<HTMLTextAreaElement>('#chat-text')
    ta.value = ''
    sizeInput()
    const scope = command || extra.issue ? null : selScope()
    if (scope) selDismissed = selKey()
    try {
      const decide = localStorage.getItem(DECIDE) === 'auto' ? { decide: 'auto' } : {}
      const r = await api<{ messages: Msg[] }>(`/v1/docs/${docId}/chat`, { text, mode: agentMode, ...modelPick(), ...decide, ...(command ? { command } : {}), ...(scope ? { scope } : {}), ...extra })
      paintSelection()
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
    ta.style.height = Math.min(320, ta.scrollHeight) + 'px'
  }
  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault()
    send($<HTMLTextAreaElement>('#chat-text').value)
  })
  $('#chat-text').addEventListener('input', sizeInput)
  $('#chat-text').addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.shiftKey && !e.isComposing) {
      e.preventDefault()
      send($<HTMLTextAreaElement>('#chat-text').value)
    } else if (e.key === 'Escape' && voice) {
      e.preventDefault()
      voice.stop()
    }
  })
  const mic = app.querySelector<HTMLButtonElement>('#chat-mic')
  const paintMic = () => {
    if (!mic) return
    mic.setAttribute('aria-pressed', String(!!voice))
    mic.classList.toggle('listening', !!voice)
    mic.title = voice ? voiceStopTitle() : voiceTitle()
  }
  if (mic)
    mic.onclick = () => {
      if (voice) return voice.stop()
      const ta = $<HTMLTextAreaElement>('#chat-text')
      ta.focus()
      try {
        voice = dictate(ta, {
          change: sizeInput,
          end: (error) => {
            voice = null
            paintMic()
            if (error) toast(error, 'err')
          },
        })
      } catch (err) {
        toast(String(err), 'err')
      }
      paintMic()
    }
  left.addEventListener('abort', () => voice?.abort())
  app.querySelectorAll<HTMLButtonElement>('[data-say]').forEach((b) => (b.onclick = () => send(b.dataset.say!, b.dataset.cmd)))

  const paintMode = () => app.querySelectorAll<HTMLButtonElement>('#agent-mode [data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === agentMode)))
  app.querySelectorAll<HTMLButtonElement>('#agent-mode [data-mode]').forEach(
    (b) =>
      (b.onclick = () => {
        agentMode = b.dataset.mode === 'direct' ? 'direct' : 'review'
        localStorage.setItem('inktrace.agentMode', agentMode)
        paintMode()
      }),
  )
  paintMode()

  // a selection in the source bounds the next request
  const selKey = () => {
    const s = ed.selection()
    return s && currentId ? `${currentId}:${s.from}:${s.to}` : ''
  }
  const paintSelection = () => {
    const chip = app.querySelector<HTMLElement>('#sel-chip')
    if (!chip) return
    const s = ed.selection()
    if (!canEdit || !s || !currentId || !agentInfo?.current || selKey() === selDismissed) {
      chip.hidden = true
      return
    }
    chip.hidden = false
    chip.innerHTML = `${icon('source')}<span>${tr('只改选中的 {0} 个字符', s.to - s.from)}</span><button type="button" title="${tr('不限于选中的文字')}">${icon('x')}</button>`
  }
  const selScope = () => {
    const s = ed.selection()
    const chip = app.querySelector<HTMLElement>('#sel-chip')
    return s && currentId && chip && !chip.hidden ? { file_id: currentId, start: s.from, end: s.to } : null
  }
  app.querySelector('#sel-chip')?.addEventListener('click', (e) => {
    if (!(e.target as HTMLElement).closest('button')) return
    selDismissed = selKey()
    paintSelection()
  })

  // which model the agent uses: chosen by the owner, since it decides where the text goes
  let agentRetry = 0
  const loadAgent = async (fresh = false) => {
    agentInfo = await api<AgentInfo>(`/v1/docs/${docId}/agent${fresh ? '?fresh=1' : ''}`).catch(() => null)
    paintModel()
    renderChat()
    renderIssues()
    clearTimeout(agentRetry)
    // while models are being checked (here or on the person's computer), look again until the answer is in
    const loc = agentInfo?.mine?.local
    const localBusy = !!loc?.online && (!!loc.rescanning || loc.sources.some((s) => s.checking))
    if ((localBusy || agentInfo?.sources.some((s) => s.checking)) && !disposed)
      agentRetry = window.setTimeout(async () => {
        await loadAgent()
        if (!app.querySelector<HTMLElement>('#model-menu')?.hidden) renderModelMenu()
      }, localBusy ? 2500 : 6000)
  }
  // which model: each person's own (the agent on their computer, their keys) or the server's; remembered in this browser
  const PICK = 'inktrace.agentModel'
  const EFFORT = 'inktrace.agentEffort'
  type MenuSource = AgentSource & { group: 'local' | 'key' | 'server' }
  const allSources = (): MenuSource[] => {
    if (!agentInfo) return []
    const out: MenuSource[] = []
    const loc = agentInfo.mine?.local
    if (loc?.online) for (const s of loc.sources) out.push({ ...s, id: 'local:' + s.id, group: 'local', checking: s.checking || (!!loc.rescanning && s.id === 'claude-code') })
    for (const k of agentInfo.mine?.keys ?? []) out.push({ id: 'key:' + k.id, kind: 'local', name: k.name, vendor: k.vendor, available: true, detail: '····' + k.last4, models: k.models, efforts: [''], group: 'key' })
    for (const s of agentInfo.sources) out.push({ ...s, group: 'server' })
    return out
  }
  const valueOf = (source: string, model: string) => source + (model ? ':' + model : '')
  const sourceOfValue = (v: string) =>
    allSources()
      .filter((s) => v === s.id || v.startsWith(s.id + ':'))
      .sort((x, y) => y.id.length - x.id.length)[0] ?? null
  const modelOf = (s: AgentSource, id: string) => s.models.find((m) => m.id === id)
  const titleOf = (s: AgentSource, id: string) => modelOf(s, id)?.name || id
  const effortsFor = (s: AgentSource, id: string) => modelOf(s, id)?.efforts ?? s.efforts
  const myPick = () => {
    const v = localStorage.getItem(PICK)
    const s = v ? sourceOfValue(v) : null
    if (!v || !s || !s.available) return null
    const model = v === s.id ? '' : v.slice(s.id.length + 1)
    // a model this account turned out not to have falls back to the default
    return modelOf(s, model)?.available !== false ? { value: v, source: s, model } : null
  }
  /** what a request without a pick gets: the person's own computer, then their first key, then the project's or server's (as the server decides) */
  const fallback = () => {
    const all = allSources()
    const loc = all.find((s) => s.group === 'local' && s.available)
    if (loc) return { value: loc.id, source: loc, model: '' }
    const key = all.find((s) => s.group === 'key' && s.models.length)
    if (key) return { value: valueOf(key.id, key.models[0].id), source: key, model: key.models[0].id }
    const c = agentInfo?.current
    const s = c && all.find((x) => x.group === 'server' && x.id === c.source)
    return c && s ? { value: valueOf(c.source, c.model), source: s, model: c.model } : null
  }
  const shown = () => myPick() ?? fallback()
  const myEffort = () => {
    const e = localStorage.getItem(EFFORT) ?? ''
    const p = myPick()
    return p && e && effortsFor(p.source, p.model).includes(e) ? e : ''
  }
  /** what a request carries: the person's own pick, if any */
  const modelPick = () => {
    const p = myPick()
    return p ? { model: p.value, ...(myEffort() ? { effort: myEffort() } : {}) } : {}
  }
  const paintModel = () => {
    const b = app.querySelector<HTMLButtonElement>('#agent-model')
    if (!b) return
    const c = shown()
    b.hidden = !agentInfo
    b.title = tr('换 agent 用的模型')
    const where = (s: MenuSource) => (s.group === 'local' ? (s.vendor ? tr('从你的电脑发给 {0}', s.vendor) : tr('在你的电脑上')) : whereLabel(s.vendor))
    b.innerHTML = c
      ? `${icon(c.source.group === 'local' ? 'laptop' : c.source.group === 'key' ? 'key' : 'spark')}<span>${esc(c.source.name)}${c.model ? ' · ' + esc(titleOf(c.source, c.model)) : ''}${myEffort() ? ' · ' + esc(myEffort()) : ''}</span><span class="where ${c.source.vendor ? 'out' : 'here'}">${esc(where(c.source))}</span>${icon('chevron')}`
      : `${icon('key')}<span>${tr('没有模型 · 添加自己的 key')}</span>${icon('chevron')}`
    const ta = app.querySelector<HTMLTextAreaElement>('#chat-text')
    if (ta && c) ta.placeholder = tr('告诉 agent 要改什么，例如：把“方法”替换为“分析框架”（Shift + Enter 发送，Enter 换行）')
  }
  const renderModelMenu = () => {
    const menu = app.querySelector<HTMLElement>('#model-menu')
    if (!menu || !agentInfo) return
    const cur = shown()
    const projectDefault = agentInfo.current ? valueOf(agentInfo.current.source, agentInfo.current.model) : ''
    const all = allSources()
    const sourceHtml = (s: MenuSource) => {
      const where = s.group === 'local' ? (s.vendor ? tr('从你的电脑发给 {0}', s.vendor) : tr('在你的电脑上')) : whereLabel(s.vendor)
      const head = `<div class="m-src"><b>${esc(s.name)}</b>${s.available ? `<span class="where ${s.vendor ? 'out' : 'here'}">${esc(where)}</span>` : `<span class="muted small">${esc(s.detail)}</span>`}${s.group === 'key' ? `<span class="muted small">${esc(s.detail)}</span>` : ''}${s.checking ? `<span class="muted small">${tr('正在检测这个账户能用哪些模型…')}</span>` : ''}</div>`
      if (!s.available) return head
      const ms = s.models.length ? s.models : [{ id: '', name: '' } as AgentSource['models'][number]]
      return (
        head +
        ms
          .map((m) => {
            const v = valueOf(s.id, m.id)
            const off = m.available === false
            const label = m.id ? m.name || m.id : `${tr('{0} 自己的默认模型', s.name)}${m.detail ? ' · ' + m.detail : ''}`
            const why = off ? (m.needs ? tr('需要更新 Claude Code 到 {0} 或更新的版本', m.needs) : tr('这个账户用不了')) : ''
            const notes = [s.group === 'server' && v === projectDefault ? tr('本项目默认') : '', why, m.id && m.id !== m.name ? m.id : ''].filter(Boolean)
            return `<button type="button" role="menuitemradio" data-pick="${esc(v)}" class="${cur?.value === v ? 'on' : ''}${off ? ' off' : ''}" ${off ? `disabled title="${esc(m.detail ?? '')}"` : ''}>${icon('check')}<span><span class="m-t">${esc(label)}</span>${notes.length ? `<span class="m-d">${esc(notes.join(' · '))}</span>` : ''}</span></button>`
          })
          .join('')
      )
    }
    const loc = agentInfo.mine?.local
    const group = (g: MenuSource['group'], title: string, extra = '') => {
      const list = all.filter((s) => s.group === g)
      return list.length || extra ? `<div class="m-group">${title}</div>${list.map(sourceHtml).join('')}${extra}` : ''
    }
    const groups =
      group('local', `${icon('laptop')}${tr('我的电脑')}${loc?.online && loc.host ? ` · ${esc(loc.host)}` : ''}`, loc?.online ? '' : `<button type="button" data-model-act="local">${icon('laptop')}<span><span class="m-t">${desktop ? tr('用这台电脑上的 agent') : loc ? tr('你电脑上的 agent 没有连上') : tr('在你的电脑上运行 agent')}</span><span class="m-d">${tr('用你电脑上的 Claude Code、Codex 或 Ollama')}</span></span></button>`) +
      group('key', `${icon('key')}${tr('我的 key')}`, (agentInfo.mine?.keys ?? []).length ? '' : `<button type="button" data-model-act="keys">${icon('plus')}<span><span class="m-t">${tr('添加自己的 API key')}</span><span class="m-d">Anthropic · OpenAI · OpenRouter · …</span></span></button>`) +
      group('server', `${icon('spark')}${tr('服务器提供')}`)
    const efforts = cur ? effortsFor(cur.source, cur.model) : []
    const effortRow =
      efforts.length > 1
        ? `<div class="m-sep"></div><div class="m-effort"><span class="muted small">${tr('思考强度')}</span><div class="seg sm">${efforts
            .map((e) => `<button type="button" data-effort="${esc(e)}" aria-pressed="${(myPick() ? myEffort() : agentInfo!.effort || '') === e}">${e ? esc(e) : tr('默认')}</button>`)
            .join('')}</div></div>`
        : ''
    menu.innerHTML = `<div class="m-head">${tr('选 agent 用的模型：只影响你自己发出的请求，随时可以换。')}</div>${groups}${effortRow}<div class="m-sep"></div>
      <button type="button" data-model-act="mine">${icon('key')}<span class="m-t">${tr('我的连接…')}</span></button>
      <button type="button" data-model-act="memory">${icon('spark')}<span class="m-t">${tr('agent 记住的…')}</span></button>
      <button type="button" data-model-act="rescan">${icon('refresh')}<span class="m-t">${tr('重新检测')}</span></button>
      ${agentInfo.can_change && cur && cur.source.group === 'server' && cur.value !== projectDefault ? `<button type="button" data-model-act="default">${icon('check')}<span><span class="m-t">${tr('设为本项目默认')}</span><span class="m-d">${tr('其他人没选模型时用它')}</span></span></button>` : ''}`
  }
  app.querySelector('#agent-model')?.addEventListener('click', (e) => {
    e.stopPropagation()
    renderModelMenu()
    toggleMenu($('#model-menu'))
  })
  app.querySelector('#model-menu')?.addEventListener('click', async (e) => {
    e.stopPropagation()
    const t = e.target as HTMLElement
    const pick = t.closest<HTMLElement>('[data-pick]')
    const eff = t.closest<HTMLElement>('[data-effort]')
    const act = t.closest<HTMLElement>('[data-model-act]')?.dataset.modelAct
    if (pick) {
      localStorage.setItem(PICK, pick.dataset.pick!)
      const p = myPick()
      if (!p || !effortsFor(p.source, p.model).includes(localStorage.getItem(EFFORT) ?? '')) localStorage.removeItem(EFFORT)
      paintModel()
      renderModelMenu()
      toast(tr('之后你发给 agent 的请求用 {0}', pick.querySelector('.m-t')?.textContent ?? pick.dataset.pick!))
    } else if (eff) {
      if (!myPick() && shown()) localStorage.setItem(PICK, shown()!.value)
      if (eff.dataset.effort) localStorage.setItem(EFFORT, eff.dataset.effort)
      else localStorage.removeItem(EFFORT)
      paintModel()
      renderModelMenu()
    } else if (act === 'local' || act === 'mine' || act === 'keys') {
      $('#model-menu').hidden = true
      // in the desktop app, one click: a token for its agent, which starts here
      if (act === 'local' && desktop) {
        const st = await desktop.status().catch(() => null)
        if (st && (!st.has_token || st.code === 'token_refused')) {
          toast(tr('正在连接这台电脑上的 agent…'))
          await connectThisComputer()
          if (await untilOnline()) toast(tr('这台电脑上的 agent 已连接'))
          return void (await loadAgent(true))
        }
        if (st?.paused) {
          await desktop.pause(false)
          if (await untilOnline()) toast(tr('这台电脑上的 agent 已连接'))
          return void (await loadAgent(true))
        }
      }
      myModelsDialog(() => loadAgent(), act === 'keys' ? 'keys' : null)
    } else if (act === 'memory') {
      $('#model-menu').hidden = true
      memoryDialog()
    } else if (act === 'rescan') {
      const b = t.closest<HTMLButtonElement>('[data-model-act]')!
      b.disabled = true
      b.querySelector('.m-t')!.textContent = tr('正在检测这个账户能用哪些模型…')
      await loadAgent(true)
      renderModelMenu()
      const loc = agentInfo?.mine?.local
      if (loc?.online && !loc.can_rescan) toast(tr('要重新检测你电脑上的模型，请重启电脑上的 agent'))
    } else if (act === 'default') {
      const c = shown()
      if (!c) return
      try {
        await api(`/v1/docs/${docId}/settings`, { agent_model: c.value, agent_effort: myEffort() || null })
        await loadAgent()
        renderModelMenu()
        toast(tr('已设为本项目默认'))
      } catch (err) {
        toast(err instanceof ApiError ? err.message : String(err), 'err')
      }
    }
  })
  // the agent on this person's computer may come and go
  every(30_000, () => loadAgent())

  // a compile error or warning group, handed to the agent from the log
  $('#issues').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-to-agent]')
    if (!b) return
    e.preventDefault()
    const issue = JSON.parse(b.dataset.toAgent!)
    const what = issue.level === 'error' ? tr('错误') : tr('警告')
    send(tr('请处理这条{0}：{1}', what, issue.message.length > 160 ? issue.message.slice(0, 159) + '…' : issue.message), undefined, { issue })
    $('#chat-text').scrollIntoView({ block: 'nearest' })
  })
  loadAgent()

  // the plan of decisions asked for in words
  chatLog.addEventListener(
    'toggle',
    (e) => {
      const d = e.target as HTMLDetailsElement
      const key = d.dataset?.keepOpen
      if (key) d.open ? keptOpen.add(key) : keptOpen.delete(key)
    },
    true,
  )
  chatLog.addEventListener('change', (e) => {
    const box = (e.target as HTMLElement).closest<HTMLInputElement>('[data-plan-auto]')
    if (!box) return
    if (box.checked) localStorage.setItem(DECIDE, 'auto')
    else localStorage.removeItem(DECIDE)
    toast(box.checked ? tr('以后你说要接受或拒绝哪些提议，agent 挑出来就直接执行。') : tr('以后 agent 挑出来先给你确认。'))
  })
  chatLog.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    const show = t.closest<HTMLElement>('[data-plan-show]')
    if (show) {
      showTab('review')
      review.focus(show.dataset.planShow!)
      return
    }
    const b = t.closest<HTMLButtonElement>('[data-plan-go], [data-plan-cancel]')
    if (!b) return
    b.disabled = true
    const go = b.dataset.planGo !== undefined
    try {
      const r = await api<{ message: Msg }>(`/v1/docs/${docId}/plans/${encodeURIComponent((go ? b.dataset.planGo : b.dataset.planCancel)!)}`, { action: go ? 'confirm' : 'cancel', ...modelPick() })
      const res = r.message.data?.plan?.result
      if (go && res) toast(tr('已接受 {0} 处，拒绝 {1} 处', res.accepted, res.rejected) + (res.failed ? ' · ' + tr('{0} 处没有成功（原文已改，或已经处理过）', res.failed) : ''))
    } catch (err) {
      b.disabled = false
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
    agentJson = ''
    await pollAgent()
  })
  chatLog.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    const card = t.closest<HTMLElement>('.task-card')
    if (!card) return
    const id = card.dataset.id!
    const actBtn = t.closest<HTMLButtonElement>('[data-act]')
    const opBtn = t.closest<HTMLElement>('[data-revert-op]')
    try {
      if (actBtn?.dataset.act === 'review') {
        showTab('review')
        const first = review.placed().find((x) => x.p.task_id === id)
        if (first) review.focus(first.p.id)
        return
      }
      if (actBtn?.dataset.act === 'stop') {
        await api(`/v1/tasks/${encodeURIComponent(id)}/stop`, {})
        toast(tr('已停止。之后的写入会被服务端拒绝。'))
      }
      if (actBtn?.dataset.act === 'revert') {
        if (actBtn.dataset.armed !== '1') {
          actBtn.dataset.armed = '1'
          actBtn.classList.add('armed')
          actBtn.innerHTML = `${icon('undo')}${tr('确认撤回？他人的后续文字会保留')}`
          setTimeout(() => {
            if (actBtn.isConnected && actBtn.dataset.armed === '1') {
              actBtn.dataset.armed = ''
              actBtn.classList.remove('armed')
              actBtn.innerHTML = `${icon('undo')}${tr('撤回本任务')}`
            }
          }, 5000)
          return
        }
        actBtn.disabled = true
        actBtn.textContent = tr('正在撤回…')
        const res = await api(`/v1/tasks/${encodeURIComponent(id)}/revert`, {})
        const rr = res.report ?? {}
        toast(`${tr('已撤回：移除 {0} 字，恢复 {1} 字{2}', rr.removedChars ?? 0, rr.restoredChars ?? 0, rr.interleaved?.length ? `${tr('；{0} 个文件需要人工对照', rr.interleaved.length)}` : '')}`)
      }
      if (opBtn) {
        await api(`/v1/ops/${encodeURIComponent(opBtn.dataset.revertOp!)}/revert`, {})
        await loadReceipts(id)
        toast(tr('已撤回这一项。'))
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
    scheduleProposals()
    scheduleReview()
    schedulePdfMarks(800)
    scheduleCompile()
  })

  if (!canEdit) {
    // signers and viewers: read-only source, no file changes, no agent instructions
    $('#new-file').hidden = true
    $('#new-figure').hidden = true
    $('#upload').hidden = true
    $('#chat-form').innerHTML = `<p class="chat-ro">${icon('lock')}${tr('你在这个项目里是「{0}」：源码只读，不能指派 agent。{1}', esc(ROLE_LABEL[myRole]), canSign ? tr('需要你签字、盖章的地方在右侧“签署”里。') : '')}</p>`
    app.querySelectorAll<HTMLElement>('[data-compiler]').forEach((b) => (b.hidden = true))
  }
  const start = async () => {
    synced = true
    await loadMembers()
    agentJson = '' // the chat and banner name people: drawn again now that names are known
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
    window.removeEventListener('keydown', onReviewKeys)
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
