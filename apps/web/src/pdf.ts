/**
 * PDF preview with pdf.js: pages are laid out at once and rendered when they
 * scroll into view, each with a text layer (selectable text, exact character
 * boxes) and a marks layer on top (who wrote what, where to sign).
 * A recompile renders the visible pages of the new PDF off-screen first and
 * then swaps, so the preview does not flash or jump.
 */
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { tr } from './i18n'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

type Zoom = 'fit' | number

export interface PdfMark {
  page: number
  item: number
  from: number
  to: number
  color: string
  cls: string
  title: string
  /** 'text' marks the characters; 'after' draws a box to the right of them (signature spots) */
  mode?: 'text' | 'after' | 'below'
  label?: string
  data?: unknown
}

interface PageSlot {
  el: HTMLDivElement
  n: number
  w: number
  h: number
  rendered: number
  task: { cancel(): void; promise: Promise<unknown> } | null
  textDivs: HTMLElement[] | null
}

export class PdfViewer {
  private doc: pdfjs.PDFDocumentProxy | null = null
  private pages: PageSlot[] = []
  private texts: Array<any> = []
  private wrap: HTMLDivElement | null = null
  private zoom: Zoom = 'fit'
  private scale = 1
  private io: IntersectionObserver
  private ro: ResizeObserver
  private seq = 0
  private marks: PdfMark[] = []
  private tip: HTMLDivElement
  /** text item strings per page (items that carry text, in order) */
  pageTexts: string[][] = []
  onZoom?: (label: string) => void
  onLoaded?: () => void
  onMarkClick?: (m: PdfMark) => void
  /** press and hold, double-click or ⌘/Ctrl-click on a page: `page` from 1, `x`/`y` in PDF points from the top left */
  onSourceRequest?: (page: number, x: number, y: number) => void

  constructor(private root: HTMLElement) {
    this.io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) this.render(this.pages[Number((e.target as HTMLElement).dataset.n) - 1])
    }, { root, rootMargin: '600px 0px' })
    let lastW = root.clientWidth
    this.ro = new ResizeObserver(() => {
      if (this.zoom === 'fit' && Math.abs(root.clientWidth - lastW) > 4) {
        lastW = root.clientWidth
        this.relayout()
      }
    })
    this.ro.observe(root)
    this.tip = document.createElement('div')
    this.tip.className = 'pdf-tip'
    this.tip.hidden = true
    document.body.appendChild(this.tip)
    root.addEventListener('mousemove', (e) => {
      const m = (e.target as HTMLElement).closest<HTMLElement>('.pdf-mark')
      if (!m) return void (this.tip.hidden = true)
      const mark = this.marks[Number(m.dataset.idx)]
      if (!mark) return
      this.tip.innerHTML = mark.title
      this.tip.style.setProperty('--c', mark.color)
      this.tip.hidden = false
      const x = Math.min(window.innerWidth - this.tip.offsetWidth - 8, e.clientX + 14)
      const y = e.clientY + 18 + this.tip.offsetHeight > window.innerHeight ? e.clientY - this.tip.offsetHeight - 10 : e.clientY + 18
      this.tip.style.left = x + 'px'
      this.tip.style.top = y + 'px'
    })
    root.addEventListener('mouseleave', () => (this.tip.hidden = true))
    // to the source: press and hold, double-click, or ⌘/Ctrl-click
    let hold = 0
    let held = false
    let start: { x: number; y: number } | null = null
    const cancel = () => {
      clearTimeout(hold)
      start = null
    }
    root.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.pageAt(e)) return
      held = false
      start = { x: e.clientX, y: e.clientY }
      clearTimeout(hold)
      hold = window.setTimeout(() => {
        if (!start) return
        held = true
        window.getSelection()?.removeAllRanges()
        this.toSource(e.clientX, e.clientY)
      }, 450)
    })
    root.addEventListener('pointermove', (e) => start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6 && cancel())
    root.addEventListener('pointerup', cancel)
    root.addEventListener('pointercancel', cancel)
    root.addEventListener('scroll', cancel, { passive: true })
    root.addEventListener('dblclick', (e) => {
      window.getSelection()?.removeAllRanges()
      this.toSource(e.clientX, e.clientY)
    })
    root.addEventListener('click', (e) => {
      if (held) {
        held = false
        return
      }
      if (e.metaKey || e.ctrlKey) return this.toSource(e.clientX, e.clientY)
      const m = (e.target as HTMLElement).closest<HTMLElement>('.pdf-mark')
      const mark = m && this.marks[Number(m.dataset.idx)]
      if (mark) this.onMarkClick?.(mark)
    })
  }

  private pageAt(e: { target: EventTarget | null }) {
    const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('.pdf-page')
    return el ? this.pages[Number(el.dataset.n) - 1] ?? null : null
  }

  private toSource(clientX: number, clientY: number) {
    const el = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('.pdf-page')
    const p = el ? this.pages[Number(el.dataset.n) - 1] : null
    if (!p || !this.onSourceRequest) return
    const r = p.el.getBoundingClientRect()
    const x = ((clientX - r.left) / r.width) * p.w
    const y = ((clientY - r.top) / r.height) * p.h
    const ping = document.createElement('span')
    ping.className = 'pdf-ping'
    ping.style.left = clientX - r.left + 'px'
    ping.style.top = clientY - r.top + 'px'
    p.el.appendChild(ping)
    setTimeout(() => ping.remove(), 700)
    this.onSourceRequest(p.n, x, y)
  }

  get pageCount() {
    return this.doc?.numPages ?? 0
  }

  async load(url: string): Promise<void> {
    const my = ++this.seq
    const task = pdfjs.getDocument({ url, cMapUrl: '/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/pdfjs/standard_fonts/', wasmUrl: '/pdfjs/wasm/', iccUrl: '/pdfjs/iccs/' } as any)
    const doc = await task.promise
    if (my !== this.seq) {
      doc.destroy()
      return
    }
    const ratio = this.root.scrollHeight > this.root.clientHeight ? this.root.scrollTop / Math.max(1, this.root.scrollHeight) : 0
    const sizes: Array<{ w: number; h: number }> = []
    const texts: any[] = []
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i)
      const vp = page.getViewport({ scale: 1 })
      sizes.push({ w: vp.width, h: vp.height })
      texts.push(await page.getTextContent())
    }
    if (my !== this.seq) {
      doc.destroy()
      return
    }
    const old = { doc: this.doc, wrap: this.wrap, pages: this.pages }
    this.doc = doc
    this.texts = texts
    this.pageTexts = texts.map((tc) => tc.items.filter((it: any) => typeof it.str === 'string').map((it: any) => it.str as string))
    this.marks = []
    this.scale = this.computeScale(sizes[0]?.w ?? 600)
    const wrap = document.createElement('div')
    wrap.className = 'pdf-pages'
    wrap.style.visibility = 'hidden'
    wrap.style.position = 'absolute'
    wrap.style.inset = '0 0 auto 0'
    this.root.appendChild(wrap)
    const pages: PageSlot[] = sizes.map((s, i) => {
      const el = document.createElement('div')
      el.className = 'pdf-page'
      el.dataset.n = String(i + 1)
      wrap.appendChild(el)
      return { el, n: i + 1, w: s.w, h: s.h, rendered: 0, task: null, textDivs: null }
    })
    this.pages = pages
    this.wrap = wrap
    this.layout()
    // render what will be visible at the restored position before swapping
    const target = ratio * wrap.scrollHeight
    const visible = pages.filter((p) => p.el.offsetTop + p.el.offsetHeight >= target - 200 && p.el.offsetTop <= target + this.root.clientHeight + 200)
    await Promise.all(visible.slice(0, 4).map((p) => this.render(p)))
    if (my !== this.seq) return
    old.pages.forEach((p) => {
      p.task?.cancel()
      this.io.unobserve(p.el)
    })
    old.wrap?.remove()
    old.doc?.destroy()
    this.root.querySelector('.pdf-empty')?.remove()
    wrap.style.visibility = ''
    wrap.style.position = ''
    wrap.style.inset = ''
    this.root.scrollTop = ratio * this.root.scrollHeight
    pages.forEach((p) => this.io.observe(p.el))
    this.onZoom?.(this.zoomLabel())
    this.onLoaded?.()
  }

  clear(message: string) {
    ++this.seq
    this.pages.forEach((p) => p.task?.cancel())
    this.pages = []
    this.pageTexts = []
    this.marks = []
    this.wrap?.remove()
    this.wrap = null
    this.doc?.destroy()
    this.doc = null
    this.root.innerHTML = `<div class="pdf-empty">${message}</div>`
  }

  setMarks(marks: PdfMark[]) {
    this.marks = marks
    for (const p of this.pages) this.drawMarks(p)
  }

  /** Scroll so the first mark matching `pick` is in view, and flash it. */
  reveal(pick: (m: PdfMark) => boolean) {
    const i = this.marks.findIndex(pick)
    if (i < 0) return false
    const p = this.pages[this.marks[i].page]
    if (!p) return false
    const el = p.el.querySelector<HTMLElement>(`.pdf-mark[data-idx="${i}"]`)
    const top = el ? p.el.offsetTop + el.offsetTop : p.el.offsetTop
    this.root.scrollTo({ top: Math.max(0, top - this.root.clientHeight / 3), behavior: 'smooth' })
    el?.classList.add('flash')
    setTimeout(() => el?.classList.remove('flash'), 1600)
    return true
  }

  setZoom(z: Zoom | 'in' | 'out') {
    if (z === 'in' || z === 'out') {
      const cur = this.scale
      const steps = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]
      const next = z === 'in' ? steps.find((s) => s > cur + 0.01) ?? 3 : [...steps].reverse().find((s) => s < cur - 0.01) ?? 0.5
      this.zoom = next
    } else this.zoom = z
    this.relayout()
  }

  zoomLabel() {
    return this.zoom === 'fit' ? tr('适应宽度') : Math.round(this.scale * 100) + '%'
  }

  private computeScale(pageW: number) {
    if (this.zoom !== 'fit') return this.zoom
    const avail = Math.max(200, this.root.clientWidth - 32)
    return Math.min(2.5, avail / pageW)
  }

  private layout() {
    for (const p of this.pages) {
      p.el.style.width = Math.floor(p.w * this.scale) + 'px'
      p.el.style.height = Math.floor(p.h * this.scale) + 'px'
    }
  }

  private relayout() {
    if (!this.pages.length) return
    const ratio = this.root.scrollTop / Math.max(1, this.root.scrollHeight)
    this.scale = this.computeScale(this.pages[0].w)
    this.layout()
    for (const p of this.pages) p.rendered = 0
    this.root.scrollTop = ratio * this.root.scrollHeight
    for (const p of this.pages) {
      const r = p.el.getBoundingClientRect()
      const box = this.root.getBoundingClientRect()
      if (r.bottom > box.top - 600 && r.top < box.bottom + 600) this.render(p)
    }
    this.onZoom?.(this.zoomLabel())
  }

  private async render(p: PageSlot | undefined) {
    if (!p || !this.doc || p.rendered === this.scale) return
    const doc = this.doc
    const scale = this.scale
    p.rendered = scale
    p.task?.cancel()
    const page = await doc.getPage(p.n)
    if (doc !== this.doc) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
    const vp = page.getViewport({ scale: scale * dpr })
    const canvas = document.createElement('canvas')
    canvas.width = Math.floor(vp.width)
    canvas.height = Math.floor(vp.height)
    const task = page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: vp } as any)
    p.task = task
    try {
      await task.promise
    } catch {
      return
    }
    if (p.task !== task) return
    p.task = null
    const tl = document.createElement('div')
    tl.className = 'textLayer'
    const marks = document.createElement('div')
    marks.className = 'pdf-marks'
    p.el.style.setProperty('--total-scale-factor', String(scale))
    p.el.style.setProperty('--scale-round-x', '1px')
    p.el.style.setProperty('--scale-round-y', '1px')
    p.el.replaceChildren(canvas, tl, marks)
    p.textDivs = null
    try {
      const layer = new pdfjs.TextLayer({ textContentSource: this.texts[p.n - 1], container: tl, viewport: page.getViewport({ scale }) })
      await layer.render()
      if (p.rendered !== scale) return
      p.textDivs = layer.textDivs as HTMLElement[]
    } catch {
      return
    }
    this.drawMarks(p)
  }

  private drawMarks(p: PageSlot) {
    const layer = p.el.querySelector<HTMLElement>('.pdf-marks')
    if (!layer || !p.textDivs) return
    layer.replaceChildren()
    const base = p.el.getBoundingClientRect()
    const range = document.createRange()
    this.marks.forEach((m, idx) => {
      if (m.page !== p.n - 1) return
      const node = p.textDivs![m.item]?.firstChild
      if (!node || node.nodeType !== 3) return
      const len = (node.textContent ?? '').length
      range.setStart(node, Math.min(m.from, len))
      range.setEnd(node, Math.min(m.to, len))
      const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5)
      if (!rects.length) return
      const add = (left: number, top: number, width: number, height: number, extra = '') => {
        const d = document.createElement('div')
        d.className = `pdf-mark ${m.cls}${extra}`
        d.dataset.idx = String(idx)
        d.style.cssText = `left:${left}px;top:${top}px;width:${width}px;height:${height}px;--c:${m.color}`
        if (m.label) d.dataset.label = m.label
        layer.appendChild(d)
      }
      if (m.mode === 'below') {
        const r0 = rects[0]
        const r = rects[rects.length - 1]
        const h = r.height * 2.1
        add(r0.left - base.left, r.bottom - base.top + r.height * 0.15, Math.max(140, Math.min(base.width * 0.42, base.right - r0.left - 24)), h, ' spot')
      } else if (m.mode === 'after') {
        const r = rects[rects.length - 1]
        const h = r.height * 2.1
        const left = r.right - base.left + 4
        const width = Math.max(90, Math.min(base.width * 0.27, base.right - r.right - 24))
        add(left, r.bottom - base.top - h + r.height * 0.35, width, h, ' spot')
      } else {
        for (const r of rects) add(r.left - base.left, r.top - base.top, r.width, r.height)
      }
    })
  }

  destroy() {
    ++this.seq
    this.io.disconnect()
    this.ro.disconnect()
    this.pages.forEach((p) => p.task?.cancel())
    this.doc?.destroy()
    this.tip.remove()
  }
}
