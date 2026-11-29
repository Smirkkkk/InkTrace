import './styles.css'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import type { EditorView } from 'prosemirror-view'
import { blockRuns, contributors, getFragment, sentenceAt } from '@inktrace/document-core'
import { api, auth, wsBase, ApiError } from './api'
import { commands, createEditor, refreshSources, type SourceStyle } from './editor'

const app = document.getElementById('app')!

// ------------------------------------------------------------------ helpers
const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

function hueOf(s: string) {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return h % 360
}
const userColor = (id: string) => `hsl(${hueOf(id)} 62% 42%)`
const AGENT_COLOR = '#c8102e'
const REVERT_COLOR = '#5b6b62'

interface Actor {
  client_id: number
  kind: 'system' | 'human' | 'agent' | 'revert'
  user_id: string | null
  user_name: string | null
  task_id: string | null
  task_title: string | null
}

interface Task {
  id: string
  title: string
  status: 'queued' | 'running' | 'completed' | 'partial' | 'cancelled' | 'failed'
  epoch: number
  progress: { applied?: number; total?: number; current_block?: string | null }
  report: Record<string, any> | null
  revert_report: Record<string, any> | null
  reverted_at: string | null
  created_at: string
}

const STATUS: Record<Task['status'], string> = {
  queued: '排队中',
  running: '运行中',
  completed: '已完成',
  partial: '部分完成',
  cancelled: '已停止',
  failed: '失败',
}

function actorLabel(a: Actor | undefined): string {
  if (!a) return '未知来源'
  if (a.kind === 'agent') return `agent · ${a.task_title ?? '任务'}`
  if (a.kind === 'revert') return `撤回 · ${a.user_name ?? ''}`
  if (a.kind === 'system') return '原稿'
  return a.user_name ?? '成员'
}

// ------------------------------------------------------------------ pages
function renderLogin(message = '') {
  app.innerHTML = `
    <main class="center">
      <form class="card login" id="login">
        <h1>InkTrace</h1>
        <p class="muted">人和 agent 在同一份文档里协作，每处修改都能追到来源、可以有边界地撤回。</p>
        <label for="name">你的名字</label>
        <input id="name" name="name" autocomplete="name" maxlength="40" required placeholder="例如：林老师">
        <button class="primary" type="submit">进入</button>
        <p class="muted small">开发版登录：只用名字区分成员，不需要密码。</p>
        ${message ? `<p class="error">${esc(message)}</p>` : ''}
      </form>
    </main>`
  const form = document.getElementById('login') as HTMLFormElement
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const name = (document.getElementById('name') as HTMLInputElement).value.trim()
    try {
      const r = await api('/v1/dev/login', { name })
      auth.save(r.token, r.user)
      boot()
    } catch (err) {
      renderLogin(err instanceof Error ? err.message : String(err))
    }
  })
}

async function renderHome() {
  app.innerHTML = `
    <header class="bar">
      <a class="brand" href="/">InkTrace</a>
      <span class="spacer"></span>
      <span class="who">${esc(auth.user?.name)}</span>
      <button class="ghost" id="logout">退出</button>
    </header>
    <main class="home">
      <section class="home-head">
        <h1>文档</h1>
        <div class="row">
          <button class="primary" id="new-sample">新建示例文档</button>
          <button id="new-blank">新建空白文档</button>
        </div>
      </section>
      <ol class="docs" id="docs"><li class="muted">加载中…</li></ol>
    </main>`
  document.getElementById('logout')!.onclick = () => {
    auth.clear()
    boot()
  }
  const create = async (body: object) => {
    const { doc } = await api('/v1/docs', body)
    location.search = '?doc=' + encodeURIComponent(doc.id)
  }
  document.getElementById('new-sample')!.onclick = () => create({ title: '示例：协作写作中的修改追踪', sample: true })
  document.getElementById('new-blank')!.onclick = () => create({ title: '未命名文档', paragraphs: [''] })
  const { docs } = await api('/v1/docs')
  const list = document.getElementById('docs')!
  list.innerHTML = docs.length
    ? docs
        .map(
          (d: any) =>
            `<li><a href="?doc=${encodeURIComponent(d.id)}"><strong>${esc(d.title)}</strong><span class="muted">${new Date(d.created_at).toLocaleString()}</span></a></li>`,
        )
        .join('')
    : '<li class="muted">还没有文档。新建一份示例文档试试 agent。</li>'
}

// ------------------------------------------------------------------ editor page
async function openDocument(docId: string) {
  const { doc, status } = await api(`/v1/docs/${encodeURIComponent(docId)}`)
  const session = await api(`/v1/docs/${encodeURIComponent(docId)}/sessions`, {})
  const me = auth.user!

  app.innerHTML = `
    <header class="bar">
      <a class="brand" href="/">InkTrace</a>
      <span class="title">${esc(doc.title)}</span>
      <span class="spacer"></span>
      <span class="presence" id="presence"></span>
      <span class="status" id="conn">连接中…</span>
      <span class="status" id="saved"></span>
    </header>
    <main class="work">
      <section class="canvas">
        <div class="toolbar" role="toolbar" aria-label="格式">
          <button data-cmd="bold" title="加粗 (⌘B)"><b>B</b></button>
          <button data-cmd="italic" title="斜体 (⌘I)"><i>I</i></button>
          <button data-cmd="paragraph">正文</button>
          <button data-cmd="heading">标题</button>
          <span class="sep"></span>
          <button data-cmd="undo" title="只撤销你自己的编辑 (⌘Z)">撤销</button>
          <button data-cmd="redo" title="重做 (⌘⇧Z)">重做</button>
          <span class="sep"></span>
          <label class="toggle"><input type="checkbox" id="show-src" checked> 来源着色</label>
        </div>
        <div class="page"><div id="editor" class="loading">正在同步文档…</div></div>
      </section>
      <aside class="side">
        <div class="tabs" role="tablist">
          <button role="tab" data-tab="agent" aria-selected="true">Agent</button>
          <button role="tab" data-tab="source" aria-selected="false">来源</button>
        </div>
        <section class="pane" data-pane="agent">
          <form id="task-form" class="task-form">
            <div class="field"><label for="find">查找</label><input id="find" required maxlength="200" value="方法"></div>
            <div class="field"><label for="replace">替换为</label><input id="replace" maxlength="200" value="框架"></div>
            <button class="primary" type="submit">交给 agent</button>
          </form>
          <p class="muted small">agent 逐处修改，修改立即进入共同文稿；有人正在输入的段落会先跳过。可以随时停止，也可以撤回整个任务或其中一项。</p>
          <p class="error small" id="task-error" role="alert" hidden></p>
          <ol class="tasks" id="tasks"></ol>
        </section>
        <section class="pane" data-pane="source" hidden>
          <div id="source"><p class="muted">把光标放在任意一句话里，这里显示这句话每个字是谁写的。</p></div>
          <h3>本文档的参与者</h3>
          <ul class="legend" id="legend"></ul>
        </section>
      </aside>
    </main>`

  // ---- shared document
  const ydoc = new Y.Doc()
  ydoc.clientID = session.client_id
  const provider = new WebsocketProvider(wsBase(), docId, ydoc, {
    params: { session: session.session_id, token: auth.token! },
    disableBc: true,
  })
  const color = userColor(me.id)
  provider.awareness.setLocalStateField('user', { name: me.name, color, id: me.id })

  // ---- actors (clientID -> who)
  const actors = new Map<number, Actor>()
  let actorsAt = 0
  let actorsPending = false
  let view: EditorView | null = null
  const loadActors = async () => {
    if (actorsPending) return
    actorsPending = true
    try {
      const r = await api(`/v1/docs/${encodeURIComponent(docId)}/actors`)
      for (const a of r.actors as Actor[]) actors.set(Number(a.client_id), a)
      actorsAt = Date.now()
      renderLegend()
      if (view) refreshSources(view)
    } finally {
      actorsPending = false
    }
  }
  const showSrc = document.getElementById('show-src') as HTMLInputElement
  const styleFor = (client: number): SourceStyle | null => {
    const a = actors.get(client)
    if (!a) {
      if (Date.now() - actorsAt > 1000) loadActors()
      return null
    }
    if (a.kind === 'agent') return { cls: 'src-agent', color: AGENT_COLOR }
    if (a.kind === 'revert') return { cls: 'src-revert', color: REVERT_COLOR }
    if (a.kind === 'system') return null
    if (a.user_id === me.id) return null
    return { cls: 'src-human', color: userColor(a.user_id ?? String(client)) }
  }

  // ---- tasks state (also drives the "agent is working here" marker)
  let tasks: Task[] = []
  const running = () => tasks.find((t) => t.status === 'running' && t.progress?.current_block)

  // ---- connection + save status
  const conn = document.getElementById('conn')!
  provider.on('status', (e: { status: string }) => {
    conn.textContent = e.status === 'connected' ? '已连接' : e.status === 'connecting' ? '连接中…' : '已断开，正在重连'
    conn.className = 'status ' + (e.status === 'connected' ? 'ok' : 'warn')
  })
  const saved = document.getElementById('saved')!
  const pollSaved = async () => {
    try {
      const r = await api(`/v1/docs/${encodeURIComponent(docId)}`)
      const s = r.status
      saved.textContent = !s.healthy ? '保存异常：agent 写入已暂停' : s.seq === s.persisted_seq ? `已保存到协作服务 · 版本 ${s.seq}` : '保存中…'
      saved.className = 'status ' + (!s.healthy ? 'warn' : '')
    } catch {
      /* transient */
    }
  }
  saved.textContent = `版本 ${status.seq}`

  // ---- presence
  const presence = document.getElementById('presence')!
  const renderPresence = () => {
    const people = [...provider.awareness.getStates().values()].map((s: any) => s.user).filter(Boolean)
    const uniq = new Map<string, { name: string; color: string }>()
    for (const p of people) uniq.set(p.id ?? p.name, p)
    presence.innerHTML = [...uniq.values()]
      .map((p) => `<span class="avatar" style="--c:${esc(p.color)}" title="${esc(p.name)}">${esc(String(p.name).slice(0, 1))}</span>`)
      .join('')
  }
  provider.awareness.on('change', renderPresence)

  // ---- source pane
  const sourceEl = document.getElementById('source')!
  const legendEl = document.getElementById('legend')!
  function swatch(client: number) {
    const st = styleFor(client)
    const a = actors.get(client)
    const c = st?.color ?? (a?.kind === 'human' ? userColor(a.user_id ?? '') : '#8a8580')
    return `<i class="sw" style="--c:${c}"></i>`
  }
  function renderLegend() {
    const rows = [...actors.values()].filter((a) => a.kind !== 'human' || a.user_id)
    const seen = new Set<string>()
    legendEl.innerHTML = rows
      .filter((a) => {
        const key = a.kind === 'human' ? 'u:' + a.user_id : a.kind + ':' + (a.task_id ?? a.client_id)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .map((a) => `<li>${swatch(a.client_id)}${esc(actorLabel(a))}${a.user_id === me.id && a.kind === 'human' ? '（你）' : ''}</li>`)
      .join('')
  }
  function renderSource(v: EditorView) {
    const { $from } = v.state.selection
    const idx = $from.index(0)
    const el = getFragment(ydoc).get(idx)
    if (!(el instanceof Y.XmlElement) || $from.depth < 1) return
    const runs = blockRuns(el)
    const text = runs.map((r) => r.text).join('')
    const s = sentenceAt(text, $from.parentOffset)
    if (!s) {
      sourceEl.innerHTML = '<p class="muted">这一段还没有文字。</p>'
      return
    }
    const pieces = runs
      .filter((r) => r.end > s.start && r.start < s.end)
      .map((r) => {
        const part = text.slice(Math.max(r.start, s.start), Math.min(r.end, s.end))
        const st = styleFor(r.client)
        const a = actors.get(r.client)
        return `<span class="piece ${st ? st.cls : ''}" style="--src:${st?.color ?? 'transparent'}" title="${esc(actorLabel(a))}">${esc(part)}</span>`
      })
      .join('')
    const list = contributors(runs, s.start, s.end)
      .map((c) => `<li>${swatch(c.client)}<span>${esc(actorLabel(actors.get(c.client)))}${actors.get(c.client)?.user_id === me.id && actors.get(c.client)?.kind === 'human' ? '（你）' : ''}</span><span class="num">${c.chars} 字</span></li>`)
      .join('')
    sourceEl.innerHTML = `
      <h3>这句话的来源</h3>
      <p class="sentence">${pieces}</p>
      <ul class="contrib">${list}</ul>
      <p class="muted small">按当前可见文字统计。被删除文字的历史和按时间回看将在下一阶段提供。</p>`
  }

  // ---- tabs
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) =>
    b.addEventListener('click', () => {
      document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((x) => x.setAttribute('aria-selected', String(x === b)))
      document.querySelectorAll<HTMLElement>('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab))
    }),
  )

  // ---- tasks pane
  const tasksEl = document.getElementById('tasks')!
  const errorEl = document.getElementById('task-error')!
  let errorTimer = 0
  const showError = (err: unknown) => {
    errorEl.textContent = err instanceof ApiError ? err.message : String(err)
    errorEl.hidden = false
    clearTimeout(errorTimer)
    errorTimer = window.setTimeout(() => (errorEl.hidden = true), 6000)
  }
  const openReceipts = new Set<string>()
  const receiptCache = new Map<string, any[]>()
  let lastTasksJson = ''

  const describe = (t: Task) => {
    const p = t.progress ?? {}
    const r = t.report ?? {}
    const lines: string[] = []
    if (t.status === 'queued') lines.push('等待开始。同一文档同一时间只运行一个写入任务。')
    if (t.status === 'running') {
      lines.push(p.current_block ? '正在修改文档中高亮的段落。' : '正在读取文档。')
    }
    if (t.status === 'completed') lines.push(`已替换 ${r.applied ?? 0} 处${r.deferred ? `，其中 ${r.deferred} 次因有人正在输入而延后` : ''}。`)
    if (t.status === 'partial') lines.push(`已替换 ${r.applied ?? 0} 处，还剩 ${r.remaining ?? '?'} 处没有处理${r.skipped?.length ? `（${r.skipped.length} 段跳过）` : ''}。`)
    if (t.status === 'cancelled') lines.push(`已停止。停止前完成的 ${p.applied ?? r.applied ?? 0} 处修改仍在文稿中。`)
    if (t.status === 'failed') lines.push(`失败：${esc(r.reason ?? '未知原因')}`)
    if (t.reverted_at && t.revert_report) {
      const rr = t.revert_report
      lines.push(`已撤回：移除 agent 写的 ${rr.removedChars} 字，恢复原文 ${rr.restoredChars} 字。`)
      if (rr.interleaved?.length) {
        lines.push(
          `<span class="warn-text">${rr.interleaved.length} 段里有人在 agent 的文字中间补充了内容，已原样保留，请人工对照。</span> ` +
            rr.interleaved.map((id: string, i: number) => `<button class="link" data-locate="${esc(id)}">定位 ${i + 1}</button>`).join(' '),
        )
      }
    }
    return lines.map((l) => `<p>${l}</p>`).join('')
  }

  const renderReceipts = (t: Task) => {
    const list = receiptCache.get(t.id)
    if (!list) return '<li class="muted">加载中…</li>'
    if (!list.length) return '<li class="muted">还没有操作。</li>'
    return list
      .map((r) => {
        const label =
          r.status === 'applied' ? '已应用' : r.status === 'conflict' ? `冲突：${r.reason}` : r.status === 'denied' ? `拒绝：${r.reason}` : r.status
        const canRevert = r.status === 'applied' && !r.reverted_at && !t.reverted_at
        return `<li class="rc rc-${esc(r.status)}"><span>${esc(label)}</span>${r.block_id ? `<button class="link" data-locate="${esc(r.block_id)}">定位</button>` : ''}${
          r.reverted_at ? '<span class="muted">已撤回</span>' : canRevert ? `<button class="link" data-revert-op="${esc(r.op_id)}">撤回这一项</button>` : ''
        }</li>`
      })
      .join('')
  }

  const renderTasks = () => {
    tasksEl.innerHTML = tasks.length
      ? tasks
          .map((t) => {
            const p = t.progress ?? {}
            const total = Number(p.total ?? 0)
            const done = Number(p.applied ?? 0)
            const pct = total ? Math.round((100 * done) / total) : t.status === 'completed' ? 100 : 0
            const active = t.status === 'queued' || t.status === 'running'
            const chip = t.reverted_at ? '已撤回' : STATUS[t.status]
            return `<li class="task st-${t.status}${t.reverted_at ? ' reverted' : ''}" data-id="${esc(t.id)}">
              <div class="t-head"><strong>${esc(t.title)}</strong><span class="chip">${chip}</span></div>
              <div class="t-prog"><div class="meter"><i style="width:${pct}%"></i></div><span class="num">${done} / ${total || '—'}</span></div>
              <div class="t-note">${describe(t)}</div>
              <div class="t-actions">
                ${active ? '<button data-act="stop">停止</button>' : ''}
                ${!t.reverted_at && (done > 0 || active) ? '<button data-act="revert">撤回本任务</button>' : ''}
                ${t.status === 'running' && p.current_block ? `<button class="link" data-locate="${esc(p.current_block)}">跟到 agent</button>` : ''}
              </div>
              <details data-receipts ${openReceipts.has(t.id) ? 'open' : ''}><summary>操作回执</summary><ol class="receipts">${renderReceipts(t)}</ol></details>
            </li>`
          })
          .join('')
      : '<li class="muted empty">还没有任务。</li>'
  }

  const loadReceipts = async (taskId: string) => {
    const r = await api(`/v1/docs/${encodeURIComponent(docId)}/receipts?task=${encodeURIComponent(taskId)}`)
    receiptCache.set(taskId, r.receipts)
  }

  const pollTasks = async () => {
    try {
      const r = await api(`/v1/docs/${encodeURIComponent(docId)}/tasks`)
      const json = JSON.stringify(r.tasks)
      for (const id of openReceipts) await loadReceipts(id).catch(() => {})
      const receiptsJson = JSON.stringify([...openReceipts].map((id) => receiptCache.get(id)))
      if (json + receiptsJson !== lastTasksJson) {
        lastTasksJson = json + receiptsJson
        const before = running()?.progress.current_block
        tasks = r.tasks
        renderTasks()
        if (view && running()?.progress.current_block !== before) refreshSources(view)
        if (r.tasks.length !== actors.size) loadActors()
      }
    } catch {
      /* transient */
    }
  }

  const locate = (blockId: string) => {
    const el = document.querySelector(`[data-block="${CSS.escape(blockId)}"]`)
    if (!el) return
    el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    el.classList.remove('flash')
    void (el as HTMLElement).offsetWidth
    el.classList.add('flash')
  }

  tasksEl.addEventListener('click', async (e) => {
    const target = e.target as HTMLElement
    const loc = target.closest<HTMLElement>('[data-locate]')
    if (loc) return locate(loc.dataset.locate!)
    const li = target.closest<HTMLElement>('.task')
    if (!li) return
    const id = li.dataset.id!
    const act = target.closest<HTMLElement>('[data-act]')?.dataset.act
    const opId = target.closest<HTMLElement>('[data-revert-op]')?.dataset.revertOp
    try {
      if (act === 'stop') await api(`/v1/tasks/${encodeURIComponent(id)}/stop`, {})
      if (act === 'revert') {
        const btn = target.closest<HTMLButtonElement>('[data-act]')!
        if (btn.dataset.armed !== '1') {
          // two-step confirm on the button itself
          btn.dataset.armed = '1'
          btn.textContent = '确认撤回？合作者的文字会保留'
          btn.classList.add('armed')
          setTimeout(() => {
            if (btn.isConnected && btn.dataset.armed === '1') {
              btn.dataset.armed = ''
              btn.textContent = '撤回本任务'
              btn.classList.remove('armed')
            }
          }, 5000)
          return
        }
        await api(`/v1/tasks/${encodeURIComponent(id)}/revert`, {})
      }
      if (opId) {
        await api(`/v1/ops/${encodeURIComponent(opId)}/revert`, {})
        await loadReceipts(id)
      }
      lastTasksJson = ''
      await pollTasks()
    } catch (err) {
      showError(err)
    }
  })
  tasksEl.addEventListener(
    'toggle',
    async (e) => {
      const d = e.target as HTMLDetailsElement
      if (!d.matches('[data-receipts]')) return
      const id = d.closest<HTMLElement>('.task')!.dataset.id!
      if (d.open) {
        openReceipts.add(id)
        await loadReceipts(id)
        lastTasksJson = ''
        pollTasks()
      } else openReceipts.delete(id)
    },
    true,
  )
  sourceEl.addEventListener('click', (e) => {
    const loc = (e.target as HTMLElement).closest<HTMLElement>('[data-locate]')
    if (loc) locate(loc.dataset.locate!)
  })

  document.getElementById('task-form')!.addEventListener('submit', async (e) => {
    e.preventDefault()
    const find = (document.getElementById('find') as HTMLInputElement).value
    const replace = (document.getElementById('replace') as HTMLInputElement).value
    try {
      await api(`/v1/docs/${encodeURIComponent(docId)}/tasks`, { kind: 'replace_term', find, replace })
      lastTasksJson = ''
      await pollTasks()
      await loadActors()
    } catch (err) {
      showError(err)
    }
  })

  // ---- start the editor once the first sync arrived (avoids writing an empty doc)
  await new Promise<void>((resolve) => {
    if (provider.synced) return resolve()
    const h = (ok: boolean) => {
      if (ok) {
        provider.off('sync', h)
        resolve()
      }
    }
    provider.on('sync', h)
  })
  await loadActors()
  const mount = document.getElementById('editor')!
  mount.classList.remove('loading')
  mount.textContent = ''
  view = createEditor(mount, {
    ydoc,
    awareness: provider.awareness,
    styleFor,
    showSources: () => showSrc.checked,
    agentTarget: () => {
      const t = running()
      return t ? { blockId: String(t.progress.current_block), label: 'agent 正在修改这里' } : null
    },
    onSelection: (v) => renderSource(v),
  })
  showSrc.addEventListener('change', () => view && refreshSources(view))
  document.querySelectorAll<HTMLButtonElement>('[data-cmd]').forEach((b) =>
    b.addEventListener('mousedown', (e) => {
      e.preventDefault()
      const cmd = commands[b.dataset.cmd as keyof typeof commands]
      if (view) cmd(view.state, view.dispatch)
      view?.focus()
    }),
  )
  renderPresence()
  await pollTasks()
  setInterval(pollTasks, 1000)
  setInterval(pollSaved, 2000)
  setInterval(loadActors, 5000)
  pollSaved()
}

// ------------------------------------------------------------------ boot
async function boot() {
  if (!auth.token) return renderLogin()
  const docId = new URLSearchParams(location.search).get('doc')
  try {
    if (docId) await openDocument(docId)
    else await renderHome()
  } catch (err) {
    app.innerHTML = `<main class="center"><div class="card"><h1>出错了</h1><p>${esc(err instanceof Error ? err.message : err)}</p><p><a href="/">回到文档列表</a></p></div></main>`
  }
}

boot()
