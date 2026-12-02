/**
 * Review mode: the agent's edits wait here as proposals, one per changed run
 * of words. Each can be accepted, rejected, or rejected with a comment (the
 * agent then proposes it again); a whole edit or task can be decided at once.
 * Positions come from Yjs relative positions, so they follow everyone's typing;
 * a proposal whose original text has changed is shown as stale.
 */
import * as Y from 'yjs'
import { fileById } from '@inktrace/document-core'
import { api, ApiError } from './api'
import type { ProposalMark } from './editor'
import { ago, confirmDialog, esc, toast } from './ui'
import { tr } from './i18n'

export interface ProposalView {
  id: string
  doc_id: string
  task_id: string
  group_id: string
  file_id: string
  path: string
  start_rel: string
  end_rel: string
  before: string
  after: string
  why: string | null
  status: 'pending' | 'accepted' | 'rejected' | 'superseded' | 'discarded'
  comment: string | null
  decided_by: string | null
  decided_by_name: string | null
  decided_at: string | null
  revises: string | null
  created_at: string
  /** the line it is on now (pending ones) */
  line?: number | null
}

export interface Placed {
  p: ProposalView
  start: number | null
  end: number | null
  stale: boolean
}

export interface ReviewDeps {
  root: HTMLElement
  ydoc: Y.Doc
  docId: string
  canEdit: boolean
  openAt(fileId: string, start: number, end: number): void
  task(taskId: string): { title: string; owner: string; model: string }
  refresh(): Promise<void>
  /** after a change of what is shown: redraw marks in the editor and on the PDF */
  changed(): void
  /** a proposal was chosen (in the panel, with J/K, in the editor): show it on the PDF too */
  reveal(id: string): void
  onCount(n: number): void
}

const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

export function createReview(d: ReviewDeps) {
  let list: ProposalView[] = []
  let focused: string | null = null
  let commenting: string | null = null
  const drafts = new Map<string, string>()
  let busy = false
  /** what the panel shows now; it is redrawn only when this would change */
  let shown = ''
  /** an input method is composing a word in a comment box: redrawing now would lose it */
  let composing = false
  let deferred = false
  let recentOpen = false

  /** where each pending proposal is now */
  function placeAll(): Placed[] {
    const texts = new Map<string, string>()
    const out: Placed[] = []
    for (const p of list) {
      if (p.status !== 'pending') continue
      const t = fileById(d.ydoc, p.file_id)?.text
      if (!t) {
        out.push({ p, start: null, end: null, stale: true })
        continue
      }
      const abs = (rel: string) => {
        try {
          const a = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(bytes(rel)), d.ydoc)
          return a && a.type === t ? a.index : null
        } catch {
          return null
        }
      }
      const start = abs(p.start_rel)
      const end = abs(p.end_rel)
      let s = texts.get(p.file_id)
      if (s === undefined) texts.set(p.file_id, (s = t.toString()))
      const ok = start !== null && end !== null && end >= start && s.slice(start, end) === p.before
      out.push({ p, start, end, stale: !ok })
    }
    return out
  }

  const pending = () => list.filter((p) => p.status === 'pending')

  /** display order: tasks, then edits, then pieces by position */
  function ordered(placed: Placed[]) {
    const byTask = new Map<string, Map<string, Placed[]>>()
    for (const x of placed) {
      let g = byTask.get(x.p.task_id)
      if (!g) byTask.set(x.p.task_id, (g = new Map()))
      const arr = g.get(x.p.group_id) ?? []
      arr.push(x)
      g.set(x.p.group_id, arr)
    }
    for (const g of byTask.values()) for (const arr of g.values()) arr.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
    return byTask
  }
  const flat = () => [...ordered(placeAll()).values()].flatMap((g) => [...g.values()].flat())

  const acts = (id: string, stale: boolean) =>
    d.canEdit
      ? `<span class="rv-acts">${stale ? '' : `<button type="button" data-rv="accept" data-pid="${esc(id)}" title="${tr('接受')} (A)">✓</button>`}<button type="button" data-rv="reject" data-pid="${esc(id)}" title="${tr('拒绝')} (R)">✕</button><button type="button" data-rv="comment" data-pid="${esc(id)}" title="${tr('拒绝并写意见')} (C)">✎</button></span>`
      : ''
  const piece = (x: Placed) =>
    `<span class="rv-h${x.p.id === focused ? ' focused' : ''}${x.stale ? ' stale' : ''}" data-pid="${esc(x.p.id)}">${x.p.before ? `<del>${esc(x.p.before)}</del>` : ''}${x.p.after ? `<ins>${esc(x.p.after)}</ins>` : ''}${acts(x.p.id, x.stale)}</span>`
  const show = (s: string) => esc(s).replace(/\n/g, '<span class="nl">↵</span>')

  function groupHtml(items: Placed[]) {
    const ok = items.filter((x) => !x.stale)
    const stale = items.filter((x) => x.stale)
    const first = items[0].p
    const text = fileById(d.ydoc, first.file_id)?.text?.toString() ?? ''
    let body = ''
    if (ok.length) {
      const a = ok[0].start!
      const b = Math.max(...ok.map((x) => x.end!))
      const ca = Math.max(0, a - 80)
      const cb = Math.min(text.length, b + 80)
      let at = a
      body = (ca > 0 ? '…' : '') + show(text.slice(ca, a))
      for (const x of ok) {
        if (x.start! < at) continue // overlaps an earlier piece of the same edit
        body += show(text.slice(at, x.start!)) + piece(x)
        at = x.end!
      }
      body += show(text.slice(at, cb)) + (cb < text.length ? '…' : '')
    }
    const line = ok.length ? text.slice(0, ok[0].start!).split('\n').length : null
    const ids = items.map((x) => x.p.id)
    const okIds = ok.map((x) => x.p.id)
    const comment = items.find((x) => x.p.id === commenting)
    return `<div class="rv-group" data-group="${esc(first.group_id)}">
      <div class="rv-where">
        <button type="button" class="link" data-rv="locate" data-pid="${esc((ok[0] ?? items[0]).p.id)}">${esc(first.path)}${line ? ':' + line : ''}</button>
        ${first.revises ? `<span class="chip sm">${tr('按意见重改')}</span>` : ''}
        ${first.why ? `<span class="rv-why">${esc(first.why)}</span>` : ''}
        <span class="grow"></span>
        ${d.canEdit && items.length > 1 ? `${okIds.length ? `<button type="button" class="btn rvb" data-rv="accept-many" data-ids="${esc(okIds.join(','))}">${tr('接受这 {0} 处', okIds.length)}</button>` : ''}<button type="button" class="btn rvb ghost" data-rv="reject-many" data-ids="${esc(ids.join(','))}">${tr('全部拒绝')}</button>` : ''}
      </div>
      ${ok.length ? `<div class="rv-text">${body}</div>` : ''}
      ${stale
        .map(
          (x) => `<div class="rv-stale">${tr('原文已经改了：')}${piece(x)}</div>`,
        )
        .join('')}
      ${comment
        ? `<div class="rv-comment">
            <textarea data-rv-draft="${esc(comment.p.id)}" rows="2" maxlength="20000" placeholder="${tr('写给 agent：哪里不对，希望怎么改（Shift + Enter 发送）')}"></textarea>
            <div class="rv-comment-acts"><button type="button" class="btn sm danger" data-rv="send-comment" data-pid="${esc(comment.p.id)}">${tr('拒绝并请 agent 重改')}</button><button type="button" class="btn sm ghost" data-rv="cancel-comment">${tr('取消')}</button></div>
          </div>`
        : ''}
    </div>`
  }

  /**
   * Draw the panel. It is called often (as people type, every few seconds while
   * it is open), so it touches the page only when what it shows has changed:
   * otherwise the comment box being typed in would be replaced each time.
   */
  function render() {
    // (the box lost focus mid-word without saying so: stop waiting for it)
    if (composing && !d.root.contains(document.activeElement)) composing = false
    if (composing) {
      deferred = true
      return
    }
    deferred = false
    const placed = placeAll()
    const byTask = ordered(placed)
    d.onCount(placed.length)
    const recent = list.filter((p) => p.status !== 'pending').reverse().slice(0, 40)
    const head = placed.length
      ? `<div class="rv-top"><strong>${tr('待审 {0} 处', placed.length)}</strong><span class="grow"></span><span class="muted small">${tr('J/K 上下 · A 接受 · R 拒绝 · C 写意见')}</span></div>`
      : `<p class="muted rv-empty">${tr('没有待审的修改。在“审阅”模式下让 agent 改稿，它的每处改动都会先出现在这里，等你接受、拒绝，或拒绝并写意见。')}</p>`
    const tasks = [...byTask.entries()]
      .map(([taskId, groups]) => {
        const t = d.task(taskId)
        const ids = [...groups.values()].flat()
        const okIds = ids.filter((x) => !x.stale).map((x) => x.p.id)
        // with a single edit, its own "accept these" and "reject all" say the same
        const acts = d.canEdit && groups.size > 1
        return `<section class="rv-task">
          <header class="rv-task-h">
            <div class="rv-task-t"><strong>${esc(t.title)}</strong><div class="muted small">${tr('责任人：{0}', esc(t.owner))}${t.model ? ` · ${esc(t.model)}` : ''}</div></div>
            ${acts ? `<span class="rv-task-acts">${okIds.length ? `<button type="button" class="btn rvb" data-rv="accept-many" data-ids="${esc(okIds.join(','))}" data-confirm="1">${tr('全部接受')}</button>` : ''}<button type="button" class="btn rvb ghost" data-rv="reject-many" data-ids="${esc(ids.map((x) => x.p.id).join(','))}" data-confirm="1">${tr('全部拒绝')}</button></span>` : ''}
          </header>
          ${[...groups.values()].map(groupHtml).join('')}
        </section>`
      })
      .join('')
    const mark = (p: ProposalView) =>
      p.status === 'accepted' ? ['ok', '✓', tr('{0} 接受', p.decided_by_name ?? '')] : p.status === 'rejected' ? ['bad', '✕', tr('{0} 拒绝', p.decided_by_name ?? '')] : p.status === 'superseded' ? ['', '↻', tr('已由新提议取代')] : ['', '–', tr('已作废')]
    const recentHtml = recent.length
      ? `<details class="rv-recent"${recentOpen ? ' open' : ''}><summary>${tr('最近处理 · {0}', recent.length)}</summary><ol>${recent
          .map((p) => {
            const [cls, sym, who] = mark(p)
            return `<li><span class="${cls}">${sym}</span><span class="rv-what">${p.before ? `<del>${esc(p.before)}</del>` : ''}${p.after ? `<ins>${esc(p.after)}</ins>` : ''}</span><span class="muted small">${esc(who)} · ${esc(ago(p.decided_at ?? p.created_at))}</span>${p.comment ? `<div class="rv-said">“${esc(p.comment)}”</div>` : ''}</li>`
          })
          .join('')}</ol></details>`
      : ''
    const html = head + tasks + recentHtml
    if (html === shown) return
    // keep a comment being typed: its text, caret and scroll
    const active = document.activeElement as HTMLTextAreaElement | null
    const typing = active?.dataset?.rvDraft && d.root.contains(active) ? { id: active.dataset.rvDraft, s: active.selectionStart, e: active.selectionEnd, top: active.scrollTop } : null
    if (typing) drafts.set(typing.id!, active!.value)
    d.root.innerHTML = html
    shown = html
    for (const ta of d.root.querySelectorAll<HTMLTextAreaElement>('textarea[data-rv-draft]')) ta.value = drafts.get(ta.dataset.rvDraft!) ?? ''
    if (typing) {
      const ta = d.root.querySelector<HTMLTextAreaElement>(`[data-rv-draft="${CSS.escape(typing.id!)}"]`)
      if (ta) {
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(typing.s, typing.e)
        ta.scrollTop = typing.top
      }
    }
  }

  async function run(fn: () => Promise<unknown>) {
    if (busy) return
    busy = true
    try {
      await fn()
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String((err as Error)?.message ?? err), 'err')
    } finally {
      busy = false
      await d.refresh()
    }
  }
  const next = (id: string) => {
    const order = flat().map((x) => x.p.id)
    const i = order.indexOf(id)
    return order[i + 1] ?? order[i - 1] ?? null
  }
  const accept = (id: string) =>
    run(async () => {
      const n = next(id)
      await api(`/v1/proposals/${encodeURIComponent(id)}/accept`, {})
      focused = n
    })
  const reject = (id: string, comment?: string) =>
    run(async () => {
      const n = next(id)
      await api(`/v1/proposals/${encodeURIComponent(id)}/reject`, comment ? { comment } : {})
      if (comment) toast(tr('已拒绝。agent 会按你的意见重新提议这一处。'))
      drafts.delete(id)
      // rejecting another piece leaves the comment being written open
      if (commenting === id) commenting = null
      focused = n
    })
  const many = (ids: string[], action: 'accept' | 'reject') =>
    run(async () => {
      const r = await api<{ done: number; failed: number; results: Array<{ ok: boolean; error?: string }> }>(`/v1/docs/${d.docId}/proposals/decide`, { ids, action })
      const done = action === 'accept' ? tr('已接受 {0} 处', r.done) : tr('已拒绝 {0} 处', r.done)
      if (r.failed) toast(`${done} · ${tr('{0} 处没有处理：{1}', r.failed, r.results.find((x) => !x.ok)?.error ?? '')}`, 'err')
      else toast(done)
    })
  const comment = (id: string) => {
    commenting = id
    focused = id
    render()
    d.root.querySelector<HTMLTextAreaElement>(`[data-rv-draft="${CSS.escape(id)}"]`)?.focus()
  }
  function focus(id: string, open = true) {
    focused = id
    render()
    const el = d.root.querySelector<HTMLElement>(`.rv-h[data-pid="${CSS.escape(id)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
    const x = placeAll().find((y) => y.p.id === id)
    if (open && x && x.start !== null) d.openAt(x.p.file_id, x.start, x.end ?? x.start)
    d.reveal(id)
    d.changed()
  }

  d.root.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const b = t.closest<HTMLElement>('[data-rv]')
    if (b) {
      const id = b.dataset.pid ?? ''
      const act = b.dataset.rv
      if (act === 'accept') accept(id)
      else if (act === 'reject') reject(id)
      else if (act === 'comment') comment(id)
      else if (act === 'cancel-comment') {
        commenting = null
        render()
      } else if (act === 'send-comment') {
        const text = d.root.querySelector<HTMLTextAreaElement>(`[data-rv-draft="${CSS.escape(id)}"]`)?.value.trim() ?? ''
        if (!text) return toast(tr('先写下意见'), 'err')
        reject(id, text)
      } else if (act === 'locate') focus(id)
      else if (act === 'accept-many' || act === 'reject-many') {
        const ids = (b.dataset.ids ?? '').split(',').filter(Boolean)
        const verb = act === 'accept-many' ? 'accept' : 'reject'
        if (!b.dataset.confirm || ids.length < 2) return void many(ids, verb)
        const accept = verb === 'accept'
        void confirmDialog(accept ? tr('接受这个任务的 {0} 处修改？', ids.length) : tr('拒绝这个任务的 {0} 处修改？', ids.length), accept ? tr('全部接受') : tr('全部拒绝'), accept ? 'primary' : 'danger').then((ok) => {
          if (ok) many(ids, verb)
        })
      }
      return
    }
    const h = t.closest<HTMLElement>('.rv-h')
    if (h?.dataset.pid) focus(h.dataset.pid)
  })
  d.root.addEventListener('compositionstart', () => (composing = true))
  // after the word is in (some browsers send its input event after compositionend)
  d.root.addEventListener('compositionend', () => {
    composing = false
    setTimeout(() => deferred && !composing && render(), 0)
  })
  // "recently decided" stays open or closed across redraws (toggle does not bubble)
  d.root.addEventListener(
    'toggle',
    (e) => {
      const t = e.target as HTMLDetailsElement
      if (t.classList?.contains('rv-recent')) recentOpen = t.open
    },
    true,
  )
  d.root.addEventListener('input', (e) => {
    const ta = e.target as HTMLTextAreaElement
    if (ta.dataset?.rvDraft) drafts.set(ta.dataset.rvDraft, ta.value)
  })
  d.root.addEventListener('keydown', (e) => {
    const ta = e.target as HTMLTextAreaElement
    if (!ta.dataset?.rvDraft) return
    if (e.key === 'Enter' && e.shiftKey && !e.isComposing) {
      e.preventDefault()
      const text = ta.value.trim()
      if (text) reject(ta.dataset.rvDraft, text)
    } else if (e.key === 'Escape') {
      commenting = null
      render()
    }
  })

  return {
    set(next: ProposalView[]) {
      list = next
      if (focused && !list.some((p) => p.id === focused && p.status === 'pending')) focused = null
      if (commenting && !list.some((p) => p.id === commenting && p.status === 'pending')) commenting = null
    },
    render,
    placed: placeAll,
    /** pending proposals in review order (task, edit, position in the text) */
    order: flat,
    /** accept, or reject (with a comment the agent proposes it again); done once the list is fresh */
    decide: (id: string, action: 'accept' | 'reject', comment?: string) => (action === 'accept' ? accept(id) : reject(id, comment)),
    decideMany: many,
    pendingCount: () => pending().length,
    /** marks for the editor, in one file */
    marksFor(fileId: string): ProposalMark[] {
      return placeAll()
        .filter((x) => x.p.file_id === fileId && x.start !== null && x.end !== null)
        .map((x) => {
          const t = d.task(x.p.task_id)
          return {
            id: x.p.id,
            from: x.start!,
            to: x.stale ? x.start! : x.end!,
            after: x.p.after,
            stale: x.stale,
            focused: x.p.id === focused,
            actions: d.canEdit ? { accept: tr('接受'), reject: tr('拒绝'), comment: tr('拒绝并写意见') } : null,
            title: `${tr('agent 提议 · {0}', t.title)}${x.p.why ? ' · ' + x.p.why : ''}${x.stale ? ' · ' + tr('原文已经改了') : ''}`,
          }
        })
    },
    focus,
    act(id: string, action: 'accept' | 'reject' | 'comment' | 'focus') {
      if (action === 'accept') accept(id)
      else if (action === 'reject') reject(id)
      else if (action === 'comment') comment(id)
      else focus(id, false)
    },
    /** J/K/A/R/C while the review panel is open; true when the key was used */
    onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return false
      const order = flat()
      if (!order.length) return false
      const i = focused ? order.findIndex((x) => x.p.id === focused) : -1
      const k = e.key.toLowerCase()
      if (k === 'j' || k === 'arrowdown') focus(order[Math.min(order.length - 1, i + 1)].p.id)
      else if (k === 'k' || k === 'arrowup') focus(order[Math.max(0, i - 1)].p.id)
      else if (!d.canEdit || i < 0) return false
      else if (k === 'a' && !order[i].stale) accept(order[i].p.id)
      else if (k === 'r') reject(order[i].p.id)
      else if (k === 'c') comment(order[i].p.id)
      else return false
      return true
    },
  }
}
