/**
 * Review on the PDF. A click on a proposal's mark opens a card under it: the change in plain
 * words (old text struck out, new text after it) and the same choices as the review panel:
 * accept, reject, or reject with a note so the agent proposes it again. Then the card moves
 * on to the next proposal on the PDF, so a paper can be reviewed by reading it.
 */
import { esc, toast } from './ui'
import { tr } from './i18n'
import type { PdfMark, PdfViewer } from './pdf'
import type { Placed } from './review'

export interface PdfReviewDeps {
  pdf: PdfViewer
  canEdit: boolean
  /** pending proposals in review order */
  order(): Placed[]
  /** the proposals that have a mark on the PDF now */
  marked(): Set<string>
  /** the source text just before and after a proposal */
  around(x: Placed): { before: string; after: string }
  task(taskId: string): { title: string; owner: string; model: string }
  decide(id: string, action: 'accept' | 'reject', comment?: string): Promise<unknown>
  decideMany(ids: string[], action: 'accept'): Promise<unknown>
  /** show it in the review panel instead */
  inPanel(id: string): void
  /** the proposal shown changed: redraw the marks (the current one is drawn stronger) */
  changed(): void
}

const isProp = (m: PdfMark, id: string | null) => (m.data as { kind?: string; id?: string } | undefined)?.kind === 'proposal' && (m.data as { id: string }).id === id
const plain = (s: string) => s.replace(/\s*\n\s*/g, ' ')

export function createPdfReview(d: PdfReviewDeps) {
  const el = document.createElement('div')
  el.className = 'pdf-card'
  el.hidden = true
  el.setAttribute('role', 'dialog')
  let current: string | null = null
  let commenting = false
  let draft = ''
  let busy = false
  let shown = ''

  /** the proposals the card steps through: pending, in review order, marked on the PDF */
  const items = () => {
    const marked = d.marked()
    return d.order().filter((x) => marked.has(x.p.id))
  }

  function render() {
    const list = items()
    const i = list.findIndex((x) => x.p.id === current)
    if (i < 0) return close()
    const x = list[i]
    const t = d.task(x.p.task_id)
    const ctx = d.around(x)
    const group = list.filter((y) => y.p.group_id === x.p.group_id)
    const acts = !d.canEdit
      ? ''
      : commenting
        ? `<textarea class="field" data-pc-draft rows="3" maxlength="20000" placeholder="${tr('写给 agent：哪里不对，希望怎么改（Shift + Enter 发送）')}"></textarea>
           <div class="pc-acts"><button type="button" class="btn sm danger" data-pc="send">${tr('拒绝并请 agent 重改')}</button><button type="button" class="btn sm ghost" data-pc="cancel">${tr('取消')}</button></div>`
        : `<div class="pc-acts">
             <button type="button" class="btn sm primary" data-pc="accept" title="${tr('接受')} (A)">✓ ${tr('接受')}</button>
             <button type="button" class="btn sm" data-pc="reject" title="${tr('拒绝')} (R)">✕ ${tr('拒绝')}</button>
             <button type="button" class="btn sm ghost" data-pc="comment" title="${tr('拒绝并写意见')} (C)">✎ ${tr('拒绝并写意见')}</button>
             ${group.length > 1 ? `<button type="button" class="btn sm ghost" data-pc="accept-group">${tr('接受这 {0} 处', group.length)}</button>` : ''}
           </div>`
    const html = `
      <div class="pc-head">
        <b>${tr('agent 提议 · 待审')}</b>${x.p.revises ? `<span class="chip sm">${tr('按意见重改')}</span>` : ''}
        <span class="grow"></span>
        <button type="button" data-pc="prev" title="${tr('上一处')} (K)"${i === 0 ? ' disabled' : ''}>‹</button>
        <span class="pc-n">${i + 1} / ${list.length}</span>
        <button type="button" data-pc="next" title="${tr('下一处')} (J)"${i === list.length - 1 ? ' disabled' : ''}>›</button>
        <button type="button" data-pc="close" title="${tr('关闭')} (Esc)">✕</button>
      </div>
      <div class="pc-task">${esc(t.title)} · ${tr('责任人：{0}', esc(t.owner))}${t.model ? ` · ${esc(t.model)}` : ''}</div>
      ${x.p.why ? `<div class="pc-why">${esc(x.p.why)}</div>` : ''}
      <div class="pc-diff">${ctx.before ? `<span class="pc-ctx">…${esc(plain(ctx.before))}</span>` : ''}${x.p.before.trim() ? `<del>${esc(plain(x.p.before))}</del>` : ''}${x.p.after ? `<ins>${esc(plain(x.p.after))}</ins>` : x.p.before.trim() ? '' : `<span class="pc-ctx"> ${tr('（删除）')} </span>`}${ctx.after ? `<span class="pc-ctx">${esc(plain(ctx.after))}…</span>` : ''}</div>
      ${acts}
      <div class="pc-foot">${d.canEdit ? `<span>${tr('J/K 上下 · A 接受 · R 拒绝 · C 写意见')}</span>` : ''}<span class="grow"></span><button type="button" class="link" data-pc="panel">${tr('在审阅栏里看')}</button></div>`
    el.setAttribute('aria-label', tr('agent 提议 · 待审'))
    el.classList.toggle('busy', busy)
    if (html !== shown) {
      el.innerHTML = html
      shown = html
      const ta = el.querySelector<HTMLTextAreaElement>('[data-pc-draft]')
      if (ta) ta.value = draft
    }
    place()
  }

  /** under its mark; hidden while that page is not drawn (it is when it comes near the view) */
  function place() {
    if (!current) return
    const box = d.pdf.markBox((m) => isProp(m, current))
    if (!box) {
      el.hidden = true
      return
    }
    d.pdf.overlay(el)
    el.hidden = false
    const area = d.pdf.areaWidth
    const w = Math.min(380, area - 16)
    el.style.width = w + 'px'
    el.style.left = Math.max(8, Math.min(box.left - 12, area - w - 8)) + 'px'
    el.style.top = box.bottom + 8 + 'px'
  }

  function go(id: string, scroll = true) {
    current = id
    commenting = false
    draft = ''
    render()
    d.changed()
    if (scroll && !d.pdf.markBox((m) => isProp(m, id))) d.pdf.reveal((m) => isProp(m, id))
    else if (scroll) requestAnimationFrame(() => !el.hidden && el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))
  }

  function close() {
    if (!current) return
    current = null
    commenting = false
    draft = ''
    shown = ''
    el.hidden = true
    d.changed()
  }

  const step = (by: 1 | -1) => {
    const list = items()
    const i = list.findIndex((x) => x.p.id === current)
    const next = list[i + by]
    if (next) {
      go(next.p.id, false)
      d.pdf.reveal((m) => isProp(m, next.p.id))
    }
  }

  /** decide, then on to the next one (or the one before, at the end) */
  async function decide(how: 'accept' | 'reject' | 'group', comment?: string) {
    if (!current || busy || !d.canEdit) return
    const id = current
    const list = items()
    const i = list.findIndex((x) => x.p.id === id)
    const done = how === 'group' ? list.filter((x) => x.p.group_id === list[i].p.group_id).map((x) => x.p.id) : [id]
    const rest = list.filter((x) => !done.includes(x.p.id))
    const next = rest.find((x) => list.indexOf(x) > i) ?? [...rest].reverse().find((x) => list.indexOf(x) < i) ?? null
    busy = true
    render()
    try {
      if (how === 'group') await d.decideMany(done, 'accept')
      else await d.decide(id, how, comment)
    } finally {
      busy = false
    }
    if (current !== id) return // closed or moved on meanwhile
    if (items().some((x) => x.p.id === id)) return render() // it did not go through (the reason was shown)
    if (next && items().some((x) => x.p.id === next.p.id)) {
      go(next.p.id, false)
      d.pdf.reveal((m) => isProp(m, next.p.id))
    } else {
      close()
      toast(tr('这里的提议都处理完了'))
    }
  }

  const comment = () => {
    commenting = true
    render()
    el.querySelector<HTMLTextAreaElement>('[data-pc-draft]')?.focus()
  }
  const send = () => {
    const text = draft.trim()
    if (!text) return toast(tr('先写下意见'), 'err')
    void decide('reject', text)
  }

  el.addEventListener('click', (e) => {
    e.stopPropagation() // not a click on the PDF
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-pc]')
    if (!b || b.disabled) return
    const a = b.dataset.pc
    if (a === 'accept') void decide('accept')
    else if (a === 'reject') void decide('reject')
    else if (a === 'accept-group') void decide('group')
    else if (a === 'comment') comment()
    else if (a === 'send') send()
    else if (a === 'cancel') {
      commenting = false
      render()
    } else if (a === 'prev') step(-1)
    else if (a === 'next') step(1)
    else if (a === 'close') close()
    else if (a === 'panel' && current) {
      const id = current
      close()
      d.inPanel(id)
    }
  })
  // pressing or double-clicking in the card is not a jump to the source
  for (const ev of ['pointerdown', 'dblclick'] as const) el.addEventListener(ev, (e) => e.stopPropagation())
  el.addEventListener('input', (e) => {
    const ta = e.target as HTMLTextAreaElement
    if (ta.dataset.pcDraft !== undefined) draft = ta.value
  })
  // before the review panel's keys (same letters), and only while the card is open
  window.addEventListener(
    'keydown',
    (e) => {
      if (!current || el.hidden || e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target as HTMLElement
      if (t.closest?.('[data-pc-draft]')) {
        if (e.key === 'Enter' && e.shiftKey && !e.isComposing) {
          e.preventDefault()
          send()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          commenting = false
          render()
        }
        return
      }
      if (t.closest?.('input, textarea, select, [contenteditable], .cm-editor, .modal')) return
      const k = e.key.toLowerCase()
      if (k === 'escape') close()
      else if (k === 'j') step(1)
      else if (k === 'k') step(-1)
      else if (d.canEdit && k === 'a') void decide('accept')
      else if (d.canEdit && k === 'r') void decide('reject')
      else if (d.canEdit && k === 'c') comment()
      else return
      e.preventDefault()
      e.stopImmediatePropagation()
    },
    true,
  )

  return {
    /** the proposal the card shows, if it is open */
    get current() {
      return current
    },
    open: (id: string) => go(id),
    close,
    /** the proposals or the marks changed: show what is still to review, where it is now */
    update() {
      if (current) render()
    },
  }
}
