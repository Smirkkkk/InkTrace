import 'superdoc/style.css'
import { SuperDoc } from 'superdoc'
import { api, auth, uploadFile, withToken, wsBase, ApiError } from '../api'
import { AGENT_COLOR, REVERT_COLOR, ago, esc, icon, initials, toast, toggleMenu, userColor } from '../ui'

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
  progress: { applied?: number; total?: number; current_block?: string | null; waiting?: boolean }
  report: Record<string, any> | null
  revert_report: Record<string, any> | null
  reverted_at: string | null
  created_at: string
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
interface Run {
  text: string
  client: number
  start: number
  end: number
}
interface Block {
  id: string
  kind: string
  style: string | null
  level: number | null
  text: string
  runs?: Run[]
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

export async function renderWorkspace(app: HTMLElement, projectId: string, docParam: string | null, go: (p: string) => void): Promise<() => void> {
  const me = auth.user!
  const timers: number[] = []
  let superdoc: any = null
  let disposed = false
  const every = (ms: number, fn: () => void) => timers.push(window.setInterval(() => !disposed && fn(), ms))

  const { project, documents } = await api<{ project: { id: string; title: string }; documents: Doc[] }>(`/v1/projects/${encodeURIComponent(projectId)}`)
  let doc: Doc | undefined = documents.find((d) => d.id === docParam) ?? documents[0]
  const docUrl = (d: string) => `/project/${encodeURIComponent(projectId)}?doc=${encodeURIComponent(d)}`

  app.innerHTML = `
  <div class="ws">
    <header class="ws-top">
      <button class="btn ghost" data-go="/" title="返回项目列表">${icon('home')}</button>
      <button class="btn ghost" id="toggle-left" title="文件与大纲">${icon('sidebar')}</button>
      <div class="crumbs"><span class="proj">${esc(project.title)}</span>${doc ? `<span class="sep">/</span><span class="docname">${esc(doc.title)}</span>` : ''}</div>
      <div class="grow"></div>
      <div class="seg" role="group" aria-label="文档模式">
        <button data-mode="editing" aria-pressed="true">编辑</button><button data-mode="suggesting" aria-pressed="false">建议</button><button data-mode="viewing" aria-pressed="false">只读</button>
      </div>
      <div class="grow"></div>
      <div class="presence" id="presence"></div>
      <span class="pill" id="conn"><span class="dot"></span><span class="txt">连接中…</span></span>
      <button class="btn ghost" id="share">${icon('share')}<span>分享</span></button>
      <div class="dd"><button class="btn ghost" id="dl">${icon('download')}<span>下载</span>${icon('chevron')}</button>
        <div class="menu" id="dl-menu" hidden>
          ${doc ? `<a href="${esc(withToken(`/v1/docs/${doc.id}/export`))}" download>${icon('download')}<span><span class="m-t">当前稿（DOCX）</span><span class="m-d">包含所有已生效的修改</span></span></a>
          <a href="${esc(withToken(`/v1/docs/${doc.id}/source`))}" download>${icon('file')}<span><span class="m-t">原始上传</span><span class="m-d">${esc(doc.source_name ?? '')}</span></span></a>` : ''}
        </div>
      </div>
      <button class="btn ghost" id="toggle-right" title="面板">${icon('panel')}</button>
    </header>
    <div class="ws-body" id="body">
      <aside class="ws-left" aria-label="文件与大纲">
        <div class="pane-h">文件<button class="btn ghost sm" id="upload-doc" title="上传 DOCX 到这个项目">${icon('upload')}</button></div>
        <ul class="files" id="files"></ul>
        <div class="pane-h">大纲</div>
        <ul class="outline" id="outline"><li class="muted small" style="padding:4px 8px">加载中…</li></ul>
        <input type="file" id="doc-file" accept=".docx" hidden>
      </aside>
      <section class="ws-center">
        <div class="sd-toolbar-wrap"><div id="sd-toolbar"></div></div>
        <div id="sd-editor"></div>
        <div class="agent-banner" id="agent-banner" hidden></div>
      </section>
      <aside class="ws-right" aria-label="面板">
        <div class="tabs" role="tablist">
          <button role="tab" data-tab="agent" aria-selected="true">${icon('spark')}Agent<span class="count" id="task-count" hidden></span></button>
          <button role="tab" data-tab="source" aria-selected="false">${icon('source')}来源</button>
          <button role="tab" data-tab="history" aria-selected="false">${icon('history')}历史</button>
          <button role="tab" data-tab="people" aria-selected="false">${icon('users')}成员</button>
        </div>
        <section class="pane" data-pane="agent">
          <form class="card composer" id="task-form">
            <div><strong>交给 agent</strong><div class="muted small">逐处修改并立即进入共同文稿；有人正在输入的段落会先跳过。随时可以停止，或撤回整个任务、其中一项。</div></div>
            <div class="two">
              <div><label class="lbl" for="find">查找</label><input class="field" id="find" required maxlength="200" value="方法"></div>
              <div><label class="lbl" for="replace">替换为</label><input class="field" id="replace" maxlength="200" value="分析框架"></div>
            </div>
            <div class="presets">${PRESETS.map(([f, r]) => `<button type="button" data-preset="${esc(f)}|${esc(r)}">${esc(f)} → ${esc(r)}</button>`).join('')}</div>
            <button class="btn primary" type="submit">${icon('spark')}开始</button>
          </form>
          <ol class="tasks" id="tasks"></ol>
        </section>
        <section class="pane" data-pane="source" hidden><div id="source"></div></section>
        <section class="pane" data-pane="history" hidden><div id="history"></div></section>
        <section class="pane" data-pane="people" hidden><div id="people"></div></section>
      </aside>
    </div>
  </div>`

  const $ = <T extends HTMLElement = HTMLElement>(sel: string) => app.querySelector<T>(sel)!
  const body = $('#body')
  let activeTab = 'agent'

  // ------------------------------------------------------------ chrome
  $('#toggle-left').onclick = () => {
    body.classList.toggle(matchMedia('(max-width: 1180px)').matches ? 'show-left' : 'no-left')
  }
  $('#toggle-right').onclick = () => body.classList.toggle('no-right')
  $('#dl').onclick = (e) => (e.stopPropagation(), toggleMenu($('#dl-menu')))
  $('#share').onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.href)
      toast('链接已复制。对方登录后即可一起编辑。')
    } catch {
      toast(location.href)
    }
  }
  app.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) =>
    b.addEventListener('click', () => {
      activeTab = b.dataset.tab!
      app.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((x) => x.setAttribute('aria-selected', String(x === b)))
      app.querySelectorAll<HTMLElement>('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== activeTab))
      refreshTab()
    }),
  )
  app.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) =>
    b.addEventListener('click', () => {
      app.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
      superdoc?.setDocumentMode?.(b.dataset.mode)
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
    if (loc) locate(loc.dataset.locate!)
  })

  // ------------------------------------------------------------ files
  const renderFiles = () => {
    $('#files').innerHTML = documents
      .map((d) => {
        const badge = d.state === 'ready' ? '' : d.state === 'failed' ? '<span class="chip warn">失败</span>' : '<span class="chip">导入中</span>'
        return `<li><button data-go="${esc(docUrl(d.id))}" aria-current="${d.id === doc?.id}">${icon('file')}<span class="name">${esc(d.title)}</span>${badge}</button></li>`
      })
      .join('')
  }
  renderFiles()
  const fileInput = $<HTMLInputElement>('#doc-file')
  $('#upload-doc').onclick = () => fileInput.click()
  fileInput.onchange = async () => {
    const f = fileInput.files?.[0]
    if (!f) return
    toast(`正在导入 ${f.name}…`)
    try {
      const r = await uploadFile(`/v1/projects/${encodeURIComponent(projectId)}/documents?filename=${encodeURIComponent(f.name)}`, f)
      go(docUrl(r.document.id))
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
  }

  const editorEl = $('#sd-editor')
  if (!doc) {
    editorEl.innerHTML = `<div class="canvas-msg"><div><h3>这个项目还没有文档</h3><p>用左侧的上传按钮导入一份 DOCX。</p></div></div>`
    return () => {}
  }
  const docId = doc.id

  // wait for import to finish
  if (doc.state !== 'ready') {
    editorEl.innerHTML = `<div class="canvas-msg"><div><h3>${doc.state === 'failed' ? '这份文档导入失败' : '正在导入文档…'}</h3><p>${
      doc.state === 'failed' ? `可以<a href="${esc(withToken(`/v1/docs/${docId}/source`))}" download>下载原始文件</a>检查，或重新上传。` : '服务端正在用 SuperDoc 建立协作房间。'
    }</p></div></div>`
    if (doc.state === 'initializing') {
      every(1500, async () => {
        const r = await api(`/v1/docs/${docId}`).catch(() => null)
        if (r?.document?.state && r.document.state !== 'initializing') go(docUrl(docId))
      })
    }
    return () => {
      disposed = true
      timers.forEach(clearInterval)
    }
  }

  // ------------------------------------------------------------ SuperDoc
  const setConn = (cls: 'ok' | 'warn' | 'bad' | '', text: string) => {
    const el = $('#conn')
    el.className = 'pill ' + cls
    el.querySelector('.txt')!.textContent = text
  }
  let connState = 'connecting'
  let saved = ''
  const paintConn = () => {
    if (connState === 'synced') setConn('ok', saved || '已同步')
    else if (connState === 'degraded') setConn('warn', '已断开，正在重连…')
    else if (connState === 'failed') setConn('bad', '连接失败')
    else setConn('', '连接中…')
  }
  const session = await api(`/v1/docs/${encodeURIComponent(docId)}/sessions`, {})
  try {
    superdoc = new SuperDoc({
      selector: '#sd-editor',
      toolbar: '#sd-toolbar',
      documentMode: 'editing',
      rulers: true,
      user: { id: me.id, name: me.name, email: `${me.id.slice(0, 8)}@inktrace.local` },
      document: {
        url: withToken(`/v1/docs/${docId}/source`),
        collaboration: {
          providerType: 'y-websocket',
          serverUrl: wsBase(),
          documentId: docId,
          roomMode: 'join',
          params: { session: session.session_id, auth: session.auth },
        },
      } as any,
      onCollaborationConnectionChange: (p: any) => {
        connState = p.state
        paintConn()
      },
      onCollaborationReady: () => {
        connState = 'synced'
        paintConn()
        // fit the page to the canvas when the canvas is narrower than the page
        try {
          if (editorEl.clientWidth < 900) superdoc?.setZoomMode?.('fit-width')
        } catch {
          /* older runtime */
        }
      },
      onAwarenessUpdate: (p: any) => renderPresence(p.states ?? []),
      onException: (p: any) => {
        const msg = p?.error?.message ?? p?.message ?? String(p?.error ?? '编辑器出错')
        toast(`编辑器：${msg}`, 'err')
      },
    } as any)
  } catch (err) {
    editorEl.innerHTML = `<div class="canvas-msg"><div><h3>编辑器没有启动</h3><p>${esc(err instanceof Error ? err.message : err)}</p></div></div>`
  }

  const renderPresence = (states: any[]) => {
    const seen = new Map<string, { name: string; color: string }>()
    for (const s of states) {
      const key = String(s.id ?? s.email ?? s.name ?? s.clientId)
      if (!seen.has(key)) seen.set(key, { name: String(s.name ?? '成员'), color: String(s.color ?? userColor(key)) })
    }
    const people = [...seen.values()]
    $('#presence').innerHTML = people
      .slice(0, 6)
      .map((p) => `<span class="avatar" style="--c:${esc(p.color)}" title="${esc(p.name)}">${esc(initials(p.name))}</span>`)
      .join('') + (people.length > 6 ? `<span class="avatar" style="--c:#475569">+${people.length - 6}</span>` : '')
    online = people
    if (activeTab === 'people') renderPeople()
  }
  let online: Array<{ name: string; color: string }> = []

  const locate = async (blockId: string, text?: string) => {
    if (!superdoc) return
    try {
      const ok = await superdoc.navigateTo({ kind: 'block', nodeType: 'paragraph', nodeId: blockId })
      if (ok) return
    } catch {
      /* fall back to search */
    }
    const t = text ?? blocks.find((b) => b.id === blockId)?.text
    if (t) {
      const m = superdoc.search?.(t.slice(0, 24))
      if (m?.length) superdoc.goToSearchResult(m[0])
    }
  }

  // ------------------------------------------------------------ status
  const pollStatus = async () => {
    const r = await api(`/v1/docs/${docId}`).catch(() => null)
    if (!r) return
    const s = r.status
    saved = !s.healthy ? '保存异常' : s.seq === s.persisted_seq ? `已保存 · 版本 ${s.seq}` : '保存中…'
    paintConn()
  }
  every(2000, pollStatus)
  pollStatus()

  // ------------------------------------------------------------ outline
  let outlineJson = ''
  const loadOutline = async () => {
    const r = await api(`/v1/docs/${docId}/outline`).catch(() => null)
    if (!r) return
    const json = JSON.stringify(r.outline)
    if (json === outlineJson) return
    outlineJson = json
    $('#outline').innerHTML = r.outline.length
      ? r.outline.map((o: any) => `<li><button class="l${Math.min(o.level, 3)}" data-locate="${esc(o.id)}" title="${esc(o.text)}">${esc(o.text)}</button></li>`).join('')
      : '<li class="muted small" style="padding:4px 8px">没有使用标题样式的段落</li>'
  }
  every(4000, loadOutline)
  loadOutline()

  // ------------------------------------------------------------ actors + blocks (sources)
  const actors = new Map<number, Actor>()
  let blocks: Block[] = []
  const loadActors = async () => {
    const r = await api(`/v1/docs/${docId}/actors`).catch(() => null)
    if (!r) return
    actors.clear()
    for (const a of r.actors as Actor[]) actors.set(Number(a.client_id), a)
  }
  const keyOf = (client: number): string => {
    const a = actors.get(client)
    if (!a) return client >= 2 ** 32 ? 'upkeep' : 'unknown'
    if (a.kind === 'system') return 'orig'
    if (a.kind === 'human') return 'u:' + a.user_id
    if (a.kind === 'agent') return 't:' + a.task_id
    return 'r'
  }
  const describeKey = (key: string): { label: string; color: string; cls: string } => {
    if (key === 'orig') return { label: '原稿', color: '#cfd5dc', cls: '' }
    if (key === 'upkeep' || key === 'unknown') return { label: key === 'upkeep' ? 'SuperDoc 维护' : '未知来源', color: '#a3acb6', cls: '' }
    if (key === 'r') return { label: '撤回', color: REVERT_COLOR, cls: 'revert' }
    if (key.startsWith('t:')) {
      const a = [...actors.values()].find((x) => 't:' + x.task_id === key)
      return { label: `agent · ${a?.task_title ?? '任务'}`, color: AGENT_COLOR, cls: 'agent' }
    }
    const uid = key.slice(2)
    const a = [...actors.values()].find((x) => x.user_id === uid && x.kind === 'human')
    return { label: (a?.user_name ?? '成员') + (uid === me.id ? '（你）' : ''), color: userColor(uid), cls: 'human' }
  }

  let sourceFilter = 'changed'
  const renderSource = () => {
    const totals = new Map<string, number>()
    let all = 0
    for (const b of blocks) for (const r of b.runs ?? []) {
      const k = keyOf(r.client)
      totals.set(k, (totals.get(k) ?? 0) + (r.end - r.start))
      all += r.end - r.start
    }
    const keys = [...totals.entries()].sort((a, b) => (a[0] === 'orig' ? -1 : b[0] === 'orig' ? 1 : b[1] - a[1]))
    const bar = keys.map(([k, n]) => `<i style="width:${((100 * n) / Math.max(all, 1)).toFixed(2)}%;background:${describeKey(k).color}" title="${esc(describeKey(k).label)} ${n} 字"></i>`).join('')
    const legend = [['changed', '有修改的段落', '#17202b'] as const, ['all', '全部段落', '#9aa3ad'] as const]
      .map(([k, label, c]) => `<button data-src="${k}" aria-pressed="${sourceFilter === k}"><span class="sw" style="--c:${c}"></span>${label}</button>`)
      .concat(keys.filter(([k]) => k !== 'orig').map(([k, n]) => {
        const d = describeKey(k)
        return `<button data-src="${esc(k)}" aria-pressed="${sourceFilter === k}"><span class="sw" style="--c:${d.color}"></span>${esc(d.label)}<span class="muted num">${n}</span></button>`
      }))
      .join('')
    const shown = blocks
      .map((b, i) => ({ b, i }))
      .filter(({ b }) => {
        const ks = new Set((b.runs ?? []).map((r) => keyOf(r.client)))
        if (sourceFilter === 'all') return b.text.trim().length > 0
        if (sourceFilter === 'changed') return [...ks].some((k) => k !== 'orig')
        return ks.has(sourceFilter)
      })
    const paras = shown
      .slice(0, 300)
      .map(({ b, i }) => {
        const spans = (b.runs ?? [])
          .map((r) => {
            const k = keyOf(r.client)
            if (k === 'orig') return esc(r.text)
            const d = describeKey(k)
            return `<span class="run ${d.cls}" style="--c:${d.color}" title="${esc(d.label)}">${esc(r.text)}</span>`
          })
          .join('')
        const who = [...new Set((b.runs ?? []).map((r) => keyOf(r.client)).filter((k) => k !== 'orig'))].map((k) => describeKey(k).label).join('、')
        return `<button class="para" data-locate="${esc(b.id)}"><div class="p-h"><span>第 ${i + 1} 段${b.level !== null ? ' · 标题' : ''}</span><span>${esc(who)}</span></div><div class="p-t">${spans || '<span class="muted">（空段落）</span>'}</div></button>`
      })
      .join('')
    $('#source').innerHTML = `
      <div class="card"><strong>正文来源</strong><span class="muted small">　按当前可见文字统计，共 ${all} 字</span>
        <div class="share-bar">${bar}</div><div class="legend">${legend}</div>
        <p class="muted small" style="margin:0">每个字的来源由服务端绑定的写入身份决定，不依赖客户端自报。</p></div>
      <div class="paras" style="margin-top:12px">${paras || '<p class="muted">还没有修改过的段落。</p>'}</div>`
  }
  $('#source').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-src]')
    if (b) {
      sourceFilter = b.dataset.src!
      renderSource()
    }
  })
  const loadSource = async () => {
    const r = await api(`/v1/docs/${docId}/blocks?runs=1`).catch(() => null)
    if (!r) return
    blocks = r.blocks
    await loadActors()
    renderSource()
  }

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
            let color = '#94a3b8'
            if (h.kind === 'system') label = h.first_seq === firstSeq ? '导入 DOCX，建立协作房间' : '系统操作'
            else if (h.kind === 'human') (label = `${h.user_name ?? '成员'} 编辑`), (color = userColor(String(h.user_name)))
            else if (h.kind === 'agent') (label = `agent · ${h.task_title ?? '任务'}`), (color = AGENT_COLOR)
            else if (h.kind === 'revert') (label = `${h.user_name ?? ''} 撤回 · ${h.task_title ?? ''}`), (color = REVERT_COLOR)
            else label = 'SuperDoc 维护'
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
      <ul class="people">${online.map((p) => `<li><span class="avatar" style="--c:${esc(p.color)}">${esc(initials(p.name))}</span><span class="who">${esc(p.name)}</span><span class="chip ok"><span class="dot"></span>在线</span></li>`).join('') || '<li class="muted">只有你</li>'}</ul>
      <div class="pane-h" style="padding:18px 0 8px">参与过编辑</div>
      <ul class="people">${[...humans.entries()].map(([uid, h]) => `<li><span class="avatar" style="--c:${userColor(uid)}">${esc(initials(h.name))}</span><span class="who">${esc(h.name)}${uid === me.id ? '（你）' : ''}</span><span class="muted num">${h.chars} 字</span></li>`).join('') || '<li class="muted">还没有人编辑正文</li>'}</ul>
      <p class="muted small" style="margin-top:18px">分享链接给同事；对方登录后打开即可实时协作，每个人的修改分别记录。</p>`
  }

  const refreshTab = async () => {
    if (activeTab === 'source') await loadSource()
    if (activeTab === 'history') await loadHistory()
    if (activeTab === 'people') {
      await loadActors()
      renderPeople()
    }
  }
  every(3000, () => activeTab !== 'agent' && refreshTab())

  // ------------------------------------------------------------ agent tasks
  let tasks: Task[] = []
  let tasksJson = ''
  const openReceipts = new Set<string>()
  const receiptCache = new Map<string, any[]>()
  let follow = false
  let lastTarget: string | null = null

  const note = (t: Task) => {
    const p = t.progress ?? {}
    const r = t.report ?? {}
    const out: string[] = []
    if (t.status === 'queued') out.push('等待开始。同一文档同一时间只运行一个写入任务。')
    if (t.status === 'running') out.push(p.waiting ? '剩下的位置有人正在输入，agent 等他们停下再改。' : '正在修改，改动会立即出现在所有人的画布上。')
    if (t.status === 'completed') out.push(`已替换 ${r.applied ?? 0} 处${r.deferred ? `，其中 ${r.deferred} 次因有人正在输入而延后` : ''}。`)
    if (t.status === 'partial') out.push(`已替换 ${r.applied ?? 0} 处，还剩 ${r.remaining ?? '?'} 处没有处理。`)
    if (t.status === 'cancelled') out.push(`已停止。停止前完成的 ${r.applied ?? p.applied ?? 0} 处修改仍在文稿中；停止之后的写入全部被服务端拒绝。`)
    if (t.status === 'failed') out.push(`<span class="warn">失败：${esc(r.reason ?? '未知原因')}</span>`)
    if (t.reverted_at && t.revert_report) {
      const rr = t.revert_report
      out.push(`已撤回：移除 agent 写的 ${rr.removedChars} 字，恢复原文 ${rr.restoredChars} 字。`)
      if (rr.interleaved?.length) {
        out.push(`<span class="warn">${rr.interleaved.length} 段里有人在 agent 的文字中间补充了内容，已原样保留，请人工对照：</span> ${rr.interleaved.map((id: string, i: number) => `<button class="link" data-locate="${esc(id)}">第 ${i + 1} 处</button>`).join(' ')}`)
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
        return `<li class="rc"><span class="${ok ? 'ok' : 'bad'}">${ok ? icon('check') : icon('alert')}</span><span class="what">${what}${why}${r.reverted_at ? ' <span class="muted">· 已撤回</span>' : ''}</span>
          <span class="rc-acts">${r.block_id ? `<button class="link" data-locate="${esc(r.block_id)}">定位</button>` : ''}${canRevert ? `<button class="link" data-revert-op="${esc(r.op_id)}">撤回</button>` : ''}</span></li>`
      })
      .join('')
  }

  const renderTasks = () => {
    const running = tasks.filter((t) => t.status === 'running' || t.status === 'queued').length
    const cnt = $('#task-count')
    cnt.hidden = !running
    cnt.textContent = String(running)
    $('#tasks').innerHTML = tasks
      .map((t) => {
        const p = t.progress ?? {}
        const total = Number(p.total ?? t.report?.total ?? 0)
        const done = Number(p.applied ?? t.report?.applied ?? 0)
        const pct = total ? Math.round((100 * done) / total) : t.status === 'completed' ? 100 : 0
        const active = t.status === 'queued' || t.status === 'running'
        const [label, cls] = t.reverted_at ? ['已撤回', ''] : STATUS[t.status]
        return `<li class="card task st-${t.status}" data-id="${esc(t.id)}">
          <div class="t-head"><strong>${esc(t.title)}</strong><span class="chip ${cls}">${label}</span></div>
          <div class="t-meta"><div class="meter"><i style="width:${pct}%"></i></div><span class="num">${done} / ${total || '—'}</span><span>${esc(ago(t.created_at))}</span></div>
          <div class="t-note">${note(t)}</div>
          <div class="t-actions">
            ${active ? `<button class="btn sm danger" data-act="stop">${icon('stop')}停止</button>` : ''}
            ${!t.reverted_at && (done > 0 || active) ? `<button class="btn sm danger" data-act="revert">${icon('undo')}撤回本任务</button>` : ''}
            ${t.status === 'running' && p.current_block ? `<button class="btn sm" data-locate="${esc(p.current_block)}">${icon('locate')}跟到 agent</button>` : ''}
          </div>
          <details class="receipts" ${openReceipts.has(t.id) ? 'open' : ''}><summary>操作回执</summary><ol class="rc-list">${receiptList(t)}</ol></details>
        </li>`
      })
      .join('')
  }

  const banner = $('#agent-banner')
  const renderBanner = () => {
    const t = tasks.find((x) => x.status === 'running')
    if (!t) {
      banner.hidden = true
      lastTarget = null
      return
    }
    banner.hidden = false
    const p = t.progress ?? {}
    banner.innerHTML = `<span class="pulse"></span><span>agent 正在修改 · ${esc(t.title)} · ${p.applied ?? 0}/${p.total ?? '?'}</span>
      <button class="btn sm" id="follow" aria-pressed="${follow}">${follow ? '跟随中' : '跟随'}</button>
      <button class="btn sm" data-banner-stop="${esc(t.id)}">${icon('stop')}停止</button>`
    const target = p.current_block ?? null
    if (follow && target && target !== lastTarget) locate(target)
    lastTarget = target
  }
  banner.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    if (t.closest('#follow')) {
      follow = !follow
      lastTarget = null
      renderBanner()
    }
    const stop = t.closest<HTMLElement>('[data-banner-stop]')
    if (stop) {
      await api(`/v1/tasks/${encodeURIComponent(stop.dataset.bannerStop!)}/stop`, {}).catch((err) => toast(String(err.message ?? err), 'err'))
      tasksJson = ''
      pollTasks()
    }
  })

  const loadReceipts = async (taskId: string) => {
    const r = await api(`/v1/docs/${docId}/receipts?task=${encodeURIComponent(taskId)}`).catch(() => null)
    if (r) receiptCache.set(taskId, r.receipts)
  }
  const pollTasks = async () => {
    const r = await api(`/v1/docs/${docId}/tasks`).catch(() => null)
    if (!r) return
    for (const id of openReceipts) await loadReceipts(id)
    const json = JSON.stringify(r.tasks) + JSON.stringify([...openReceipts].map((id) => receiptCache.get(id)))
    if (json === tasksJson) return
    tasksJson = json
    tasks = r.tasks
    renderTasks()
    renderBanner()
  }
  every(1000, pollTasks)
  pollTasks()

  $('#tasks').addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    const li = t.closest<HTMLElement>('.task')
    if (!li) return
    const id = li.dataset.id!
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
        toast(`已撤回：移除 ${rr.removedChars ?? 0} 字，恢复 ${rr.restoredChars ?? 0} 字${rr.interleaved?.length ? `；${rr.interleaved.length} 段需要人工对照` : ''}`)
      }
      if (opBtn) {
        await api(`/v1/ops/${encodeURIComponent(opBtn.dataset.revertOp!)}/revert`, {})
        await loadReceipts(id)
        toast('已撤回这一项。')
      }
      tasksJson = ''
      await pollTasks()
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
      tasksJson = ''
      pollTasks()
    }
  })
  $('#tasks').addEventListener(
    'toggle',
    async (e) => {
      const d = e.target as HTMLDetailsElement
      if (!d.matches('details.receipts')) return
      const id = d.closest<HTMLElement>('.task')!.dataset.id!
      if (d.open) {
        openReceipts.add(id)
        await loadReceipts(id)
      } else openReceipts.delete(id)
      tasksJson = ''
      pollTasks()
    },
    true,
  )
  app.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((b) =>
    b.addEventListener('click', () => {
      const [f, r] = b.dataset.preset!.split('|')
      $<HTMLInputElement>('#find').value = f
      $<HTMLInputElement>('#replace').value = r
    }),
  )
  $('#task-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    try {
      await api(`/v1/docs/${docId}/tasks`, { kind: 'replace_term', find: $<HTMLInputElement>('#find').value, replace: $<HTMLInputElement>('#replace').value })
      tasksJson = ''
      await pollTasks()
      toast('任务已交给 agent。')
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
  })

  return () => {
    disposed = true
    timers.forEach(clearInterval)
    try {
      superdoc?.destroy()
    } catch {
      /* already gone */
    }
  }
}
