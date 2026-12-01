/**
 * A person's own agent, beside their projects: one conversation for all their papers. It shows
 * what happened since they were last here, and each request it handed to a paper with how it
 * went there; they review the changes in that paper.
 */
import { api, ApiError } from './api'
import { ago, esc, icon, toast } from './ui'
import { tr } from './i18n'
import { dictate, voiceStopTitle, voiceSupported, voiceTitle, type Dictation } from './voice'

interface HomeMsg {
  id: string
  role: 'user' | 'agent'
  text: string
  i18n?: { key: string; params: unknown[] } | null
  task_id: string | null
  data?: { sent?: Array<{ doc_id: string; task_id: string | null; error: string | null }> } | null
  created_at: string
}
interface HomeTask {
  id: string
  kind: string
  status: string
  title: string
  doc_id: string | null
  params: Record<string, any>
  progress: Record<string, any>
  report: Record<string, any> | null
  paper: { title: string; project_id: string } | null
  review: { pending: number; accepted: number; rejected: number } | null
}
interface Briefing {
  since: string
  papers: Array<{ doc_id: string; project_id: string; title: string; waiting: number; finished: number; failed: number; others: Array<{ name: string; edits: number; asked: number }>; decided_by_others: number }>
  learned: string[]
  home: number
}
type Step = { tool: string; paper?: string; path?: string; text?: string; from?: number; to?: number }

/** when this browser last showed the briefing */
const SEEN = 'inktrace.homeSeen'
/** the model picked in a project: the same one here, if it is still there (the server falls back otherwise) */
const pick = () => {
  const model = localStorage.getItem('inktrace.agentModel')
  const effort = localStorage.getItem('inktrace.agentEffort')
  return model ? { model, ...(effort ? { effort } : {}) } : {}
}

const STATUS: Record<string, [string, string]> = {
  queued: [tr('排队中'), ''],
  running: [tr('运行中'), 'red'],
  completed: [tr('已完成'), 'ok'],
  partial: [tr('部分完成'), 'warn'],
  failed: [tr('失败'), 'warn'],
  cancelled: [tr('已停止'), ''],
}

export function mountHome(box: HTMLElement, go: (path: string) => void, left: AbortSignal) {
  box.innerHTML = `
    <header class="chat-head home-head">
      <span class="chat-title">${icon('spark')}${tr('我的 agent')}</span>
      <span class="chip red" id="home-running" hidden><span class="dot"></span>${tr('运行中')}</span>
      <span class="muted small chat-sub">${tr('你所有的论文，一段对话')}</span>
      <span class="grow"></span>
      <button class="btn ghost sm" id="home-close" title="${tr('收起')}" aria-label="${tr('收起')}">${icon('x')}</button>
    </header>
    <div class="home-brief" id="home-brief" hidden></div>
    <ol class="chat-log home-log" id="home-log"></ol>
    <form class="chat-input" id="home-form">
      <div class="home-now" id="home-now" hidden></div>
      <div class="chat-box">
        <textarea id="home-text" rows="1" maxlength="20000"></textarea>
        ${voiceSupported ? `<button class="btn ghost" type="button" id="home-mic" aria-pressed="false" title="${voiceTitle()}">${icon('mic')}</button>` : ''}
        <button class="btn primary" type="submit" title="${tr('发送')}">${icon('send')}</button>
      </div>
    </form>`
  const $ = <T extends HTMLElement>(s: string) => box.querySelector<T>(s)!
  const log = $('#home-log')
  const ta = $<HTMLTextAreaElement>('#home-text')
  let messages: HomeMsg[] = []
  let tasks = new Map<string, HomeTask>()
  let json = ''
  let disposed = false
  left.addEventListener('abort', () => {
    disposed = true
    voice?.abort()
  })

  // ---- what happened since they were last here: counted by the server, no model
  const brief = async () => {
    const since = localStorage.getItem(SEEN)
    const b = await api<Briefing>(`/v1/me/briefing${since ? `?since=${encodeURIComponent(since)}` : ''}`).catch(() => null)
    localStorage.setItem(SEEN, new Date().toISOString())
    const el = $('#home-brief')
    if (!b || (!b.papers.length && !b.learned.length && !b.home)) return void (el.hidden = true)
    const line = (p: Briefing['papers'][number]) => {
      const bits = [
        p.waiting ? `<b>${tr('{0} 处提议等你审阅', p.waiting)}</b>` : '',
        p.finished ? tr('agent 做完 {0} 个任务', p.finished) : '',
        p.failed ? `<span class="warn">${tr('{0} 个任务失败', p.failed)}</span>` : '',
        p.decided_by_others ? tr('合作者处理了你的 {0} 处提议', p.decided_by_others) : '',
        ...p.others.map((o) => [o.edits ? tr('{0} 改了 {1} 次', esc(o.name), o.edits) : '', o.asked ? tr('{0} 向 agent 提了 {1} 个请求', esc(o.name), o.asked) : ''].filter(Boolean).join('，')),
      ].filter(Boolean)
      return `<li><a href="/project/${esc(p.project_id)}" data-go="/project/${esc(p.project_id)}">${esc(p.title)}</a><span class="small">${bits.join(' · ')}</span></li>`
    }
    el.hidden = false
    el.innerHTML = `<details open><summary>${tr('你上次来之后（{0}）', esc(ago(b.since)))}</summary>
      <ul>${b.papers.map(line).join('')}${b.home ? `<li><span class="small">${tr('我的 agent 做完 {0} 个请求', b.home)}</span></li>` : ''}${b.learned.map((x) => `<li><span class="small">${tr('学到了：{0}', esc(x))}</span></li>`).join('')}</ul></details>`
  }

  // ---- the conversation
  const fmt = (s: string) => esc(s).replace(/\n/g, '<br>')
  const step = (a: Step) => {
    const where = a.paper ? `《${esc(a.paper)}》` : ''
    if (a.tool === 'search') return `${tr('搜索“{0}”', esc(a.text ?? ''))} · ${where || tr('所有论文')}`
    if (a.tool === 'read') return `${where}${tr('读 {0} 第 {1}–{2} 行', esc(a.path ?? ''), a.from ?? 1, a.to ?? a.from ?? 1)}`
    if (a.tool === 'outline') return `${where}${tr('看大纲')}`
    if (a.tool === 'history') return `${where}${tr('看对话记录')}`
    return esc(a.tool)
  }
  const sentList = (m: HomeMsg) => {
    const sent = m.data?.sent ?? []
    if (!sent.length) return ''
    return `<ul class="home-sent">${sent
      .map((x) => {
        const t = x.task_id ? tasks.get(x.task_id) : undefined
        if (!t) return `<li><span class="warn small">${esc(x.error ?? tr('没有交出去'))}</span></li>`
        const [label, cls] = STATUS[t.status] ?? [t.status, '']
        const rv = t.review
        const counts = rv ? tr('待审 {0}，已接受 {1}，已拒绝 {2}', rv.pending, rv.accepted, rv.rejected) : t.status === 'completed' ? tr('没有提出修改。') : ''
        const doing = t.status === 'running' && t.progress?.step ? tr('第 {0} 步：{1}', t.progress.step, esc(String(t.progress.note ?? ''))) : ''
        const link = t.paper ? `<a href="/project/${esc(t.paper.project_id)}" data-go="/project/${esc(t.paper.project_id)}">${esc(t.paper.title)}</a>` : esc(t.title)
        return `<li>${link}<span class="chip sm ${cls}">${label}</span><span class="muted small">${doing || counts}</span>${rv?.pending && t.paper ? `<button type="button" class="btn sm" data-go="/project/${esc(t.paper.project_id)}">${tr('去审阅（{0}）', rv.pending)}</button>` : ''}</li>`
      })
      .join('')}</ul>`
  }
  const stepsOf = (m: HomeMsg) => {
    const t = m.task_id ? tasks.get(m.task_id) : undefined
    const steps = (Array.isArray(t?.report?.steps) ? t!.report!.steps : []) as Array<{ note: string; did: Step[] }>
    if (!steps.length) return ''
    return `<details class="t-steps"><summary>${tr('做了 {0} 步', steps.length)}</summary><ol>${steps.map((s) => `<li>${esc(s.note)} <span class="muted small">${(s.did ?? []).map(step).join(' · ')}</span></li>`).join('')}</ol></details>`
  }
  const render = () => {
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 90
    const last = new Map<string, number>()
    messages.forEach((m, i) => m.role === 'agent' && m.task_id && last.set(m.task_id, i))
    const hello = `<li class="msg agent"><span class="avatar ai">${icon('spark')}</span><div class="bubble"><div class="who">${tr('我的 agent')}</div>${tr('我能看你所有的论文，也记得你在每篇里说过什么。你可以问「哪几篇还有提议没审？」，也可以让我改好几篇，比如「所有论文的致谢加上新基金号」：我把要改的交给各篇论文，改动都作为提议，等你在那篇论文里审阅。')}</div></li>`
    log.innerHTML =
      hello +
      messages
        .map((m, i) => {
          if (m.role === 'user') {
            // said while it worked: it went to that task
            const tag = m.task_id ? `<span class="chip sm">${tr('给正在做的任务')}</span>` : ''
            return `<li class="msg user me"><div class="bubble"><div class="who">${tr('你')} · ${esc(ago(m.created_at))} ${tag}</div>${fmt(m.text)}</div></li>`
          }
          const text = m.i18n ? tr(m.i18n.key, ...m.i18n.params) : m.text
          const isLast = m.task_id ? last.get(m.task_id) === i : true
          return `<li class="msg agent"><span class="avatar ai">${icon('spark')}</span><div class="bubble"><div class="who">${tr('我的 agent')} · ${esc(ago(m.created_at))}</div>${text === '✓' ? '' : fmt(text)}${sentList(m)}${isLast ? stepsOf(m) : ''}</div></li>`
        })
        .join('')
    if (stick) log.scrollTop = log.scrollHeight
    // where it is now
    const live = [...tasks.values()].find((t) => t.kind === 'home' && (t.status === 'running' || t.status === 'queued'))
    $('#home-running').hidden = !live
    const now = $('#home-now')
    now.hidden = !live
    if (live) {
      const p = live.progress ?? {}
      const what = live.status === 'queued' ? tr('等待开始…') : p.step ? `${tr('第 {0} 步：{1}', p.step, esc(String(p.note ?? '')))} <span class="muted small">${(Array.isArray(p.doing) ? p.doing : []).map(step).join(' · ')}</span>` : tr('正在看你的论文…')
      now.innerHTML = `<span class="pulse"></span><span class="small">${what}</span><button type="button" class="btn sm" data-stop="${esc(live.id)}">${icon('stop')}${tr('停止')}</button>`
    }
    ta.placeholder = live?.status === 'running' ? tr('它正在做：现在说的话，它下一步就会看到（Shift + Enter 发送）') : tr('例如：所有论文的致谢加上基金号 XXX；哪几篇还有提议没审？（Shift + Enter 发送，Enter 换行）')
  }
  const poll = async () => {
    if (disposed) return
    const r = await api<{ messages: HomeMsg[]; tasks: HomeTask[] }>('/v1/home').catch(() => null)
    if (!r) return
    const next = JSON.stringify(r)
    if (next === json) return
    json = next
    messages = r.messages
    tasks = new Map(r.tasks.map((t) => [t.id, t]))
    render()
  }
  const timer = window.setInterval(() => !document.hidden && poll(), 1500)
  left.addEventListener('abort', () => clearInterval(timer))

  // ---- saying something
  let voice: Dictation | null = null
  const size = () => {
    ta.style.height = 'auto'
    ta.style.height = Math.min(240, ta.scrollHeight) + 'px'
  }
  const send = async () => {
    const text = ta.value.trim()
    if (!text) return
    voice?.abort()
    ta.value = ''
    size()
    try {
      await api('/v1/home/chat', { text, ...pick() })
      json = ''
      await poll()
      log.scrollTop = log.scrollHeight
    } catch (err) {
      ta.value = text
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
  }
  $('#home-form').addEventListener('submit', (e) => {
    e.preventDefault()
    send()
  })
  ta.addEventListener('input', size)
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.shiftKey && !e.isComposing) {
      e.preventDefault()
      send()
    } else if (e.key === 'Escape' && voice) {
      e.preventDefault()
      voice.stop()
    }
  })
  const mic = box.querySelector<HTMLButtonElement>('#home-mic')
  const paintMic = () => {
    if (!mic) return
    mic.setAttribute('aria-pressed', String(!!voice))
    mic.classList.toggle('listening', !!voice)
    mic.title = voice ? voiceStopTitle() : voiceTitle()
  }
  if (mic)
    mic.onclick = () => {
      if (voice) return voice.stop()
      ta.focus()
      try {
        voice = dictate(ta, {
          change: size,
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
  box.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    const nav = t.closest<HTMLElement>('[data-go]')
    if (nav) {
      e.preventDefault()
      return go(nav.dataset.go!)
    }
    const stop = t.closest<HTMLElement>('[data-stop]')
    if (stop) {
      await api(`/v1/tasks/${encodeURIComponent(stop.dataset.stop!)}/stop`, {}).catch((err) => toast(err instanceof ApiError ? err.message : String(err), 'err'))
      json = ''
      poll()
    }
  })
  render()
  brief()
  poll().then(() => (log.scrollTop = log.scrollHeight))
}
