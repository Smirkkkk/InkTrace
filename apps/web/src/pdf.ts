/**
 * PDF preview with pdf.js: pages are laid out at once and rendered when they
 * scroll into view, each with a text layer (selectable text, exact character
 * boxes) and a marks layer on top (who wrote what, where to sign).
 * A recompile renders the visible pages of the new PDF off-screen first and
 * then swaps, so the preview does not flash or jump.
 */
// pdf.js's legacy build, plus stream iteration: the modern build needs features WebKit before 26 lacks
// (the desktop app's window and Safari on macOS 15), and fails there with "undefined is not a function"
import './stream-iter'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
// pdf.js starts its own worker for each document, from pdf-worker.ts (which adds the same fill-in first)
import workerUrl from './pdf-worker.ts?worker&url'
import { tr } from './i18n'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

type Zoom = 'fit' | number
const MIN_ZOOM = 0.25
const MAX_ZOOM = 4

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

type PageSource = { doc: pdfjs.PDFDocumentProxy; n: number; w: number; h: number; text: any }

interface PageSlot {
  el: HTMLDivElement
  n: number
  w: number
  h: number
  rendered: number
  task: { cancel(): void; promise: Promise<unknown> } | null
  textDivs: HTMLElement[] | null
  /** fast preview: this page comes from another PDF (null: the loaded document's page n) */
  src: PageSource | null
  /** what the page goes back to when a later preview no longer changes it */
  home: PageSource | null
  ver: number
}

const OPEN = { cMapUrl: '/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/pdfjs/standard_fonts/', wasmUrl: '/pdfjs/wasm/', iccUrl: '/pdfjs/iccs/' }
const strings = (tc: any) => tc.items.filter((it: any) => typeof it.str === 'string').map((it: any) => it.str as string)

export class PdfViewer {
  private doc: pdfjs.PDFDocumentProxy | null = null
  private pages: PageSlot[] = []
  private texts: Array<any> = []
  private baseTexts: Array<any> = []
  private baseSizes: Array<{ w: number; h: number }> = []
  private wrap: HTMLDivElement | null = null
  private zoom: Zoom = 'fit'
  private scale = 1
  private io: IntersectionObserver
  private ro: ResizeObserver
  private seq = 0
  private renderTimer = 0
  private marks: PdfMark[] = []
  private tip: HTMLDivElement
  /** text item strings per page (items that carry text, in order) */
  pageTexts: string[][] = []
  onZoom?: (label: string) => void
  onLoaded?: () => void
  onMarkClick?: (m: PdfMark) => void
  /** after a page's marks are drawn (pages are drawn as they come near the view, and again on zoom) */
  onMarksDrawn?: () => void
  /** press and hold, double-click or ⌘/Ctrl-click on a page: `page` from 1, `x`/`y` in PDF points from the top left */
  onSourceRequest?: (page: number, x: number, y: number) => void

  /**
   * `controls` holds the zoom buttons (`data-zoom="in" | "out" | "fit"`; the "fit" one also shows the
   * current zoom). The viewer wires them itself, so every way to zoom goes through one place.
   */
  constructor(private root: HTMLElement, controls?: HTMLElement) {
    const label = controls?.querySelector<HTMLElement>('[data-zoom="fit"]')
    if (label) this.onZoom = (text) => (label.textContent = text)
    controls?.addEventListener('click', (e) => {
      const z = (e.target as HTMLElement).closest<HTMLElement>('[data-zoom]')?.dataset.zoom
      if (z === 'in' || z === 'out' || z === 'fit') this.setZoom(z)
    })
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
    // pinch on a trackpad (the browser reports it as a wheel with ctrlKey) or ⌘/Ctrl + wheel: zoom the PDF
    // around the pointer, not the whole app
    const clampZoom = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z))
    let pinchFrom = 0
    root.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey && !e.metaKey) return
        e.preventDefault()
        if (!this.pages.length || pinchFrom) return
        const d = Math.max(-25, Math.min(25, e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY))
        this.zoom = clampZoom(this.scale * Math.exp(-d * 0.01))
        this.relayout({ x: e.clientX, y: e.clientY }, true)
      },
      { passive: false },
    )
    // Safari and the desktop app (WebKit) report a pinch as gesture events instead, with `scale` relative
    // to where the pinch began. It zooms around the pinch, or else the pointer, or else the middle.
    let pointer: { x: number; y: number } | undefined
    root.addEventListener('pointermove', (e) => (pointer = { x: e.clientX, y: e.clientY }), { passive: true })
    type Gesture = Event & { scale?: number; clientX?: number; clientY?: number }
    const pinchAt = (g: Gesture) => {
      const box = root.getBoundingClientRect()
      const { clientX: x, clientY: y } = g
      const inside = Number.isFinite(x) && Number.isFinite(y) && x! >= box.left && x! <= box.right && y! >= box.top && y! <= box.bottom
      return inside ? { x: x!, y: y! } : pointer
    }
    root.addEventListener('gesturestart', (e) => {
      e.preventDefault()
      pinchFrom = this.pages.length ? this.scale : 0
    })
    root.addEventListener('gesturechange', (e) => {
      e.preventDefault()
      const g = e as Gesture
      if (!pinchFrom || !g.scale || !Number.isFinite(g.scale)) return
      this.zoom = clampZoom(pinchFrom * g.scale)
      this.relayout(pinchAt(g), true)
    })
    root.addEventListener('gestureend', (e) => {
      e.preventDefault()
      pinchFrom = 0
    })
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
    return this.pages.length
  }

  async load(url: string): Promise<void> {
    const my = ++this.seq
    const task = pdfjs.getDocument({ url, ...OPEN } as any)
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
    this.baseTexts = texts.slice()
    this.baseSizes = sizes
    this.pageTexts = texts.map(strings)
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
      return { el, n: i + 1, w: s.w, h: s.h, rendered: 0, task: null, textDivs: null, src: null, home: null, ver: 0 }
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
    this.saved = null
    this.dropExtras()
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
    this.dropExtras()
    this.root.innerHTML = `<div class="pdf-empty">${message}</div>`
  }

  // ------------------------------------------------------------------ fast preview
  /** PDFs that some pages come from, besides the loaded document */
  private extras = new Set<pdfjs.PDFDocumentProxy>()
  private saved: { srcs: Array<PageSource | null>; total: number } | null = null
  private dropExtras() {
    for (const d of this.extras) d.destroy()
    this.extras.clear()
  }
  private sweepExtras() {
    const used = new Set<pdfjs.PDFDocumentProxy>()
    for (const p of this.pages) for (const x of [p.src, p.home]) if (x) used.add(x.doc)
    for (const x of this.saved?.srcs ?? []) if (x) used.add(x.doc)
    for (const d of this.extras) if (!used.has(d)) (d.destroy(), this.extras.delete(d))
  }

  /**
   * Show pages typeset from a change (fast preview): `changes` say which page of the document
   * comes from which page of the PDF at `url`; every other page shows what it showed before the
   * changes started (its home), and the document now has `total` pages.
   */
  async patch(url: string | null, changes: Array<{ page: number; from: number }>, total: number): Promise<boolean> {
    if (!this.doc || !this.wrap) return false
    const my = this.seq
    let doc: pdfjs.PDFDocumentProxy | null = null
    const got: Array<{ page: number; src: PageSource }> = []
    if (url && changes.length) {
      doc = await pdfjs.getDocument({ url, ...OPEN } as any).promise
      for (const c of changes) {
        const page = await doc.getPage(c.from)
        const vp = page.getViewport({ scale: 1 })
        got.push({ page: c.page, src: { doc, n: c.from, w: vp.width, h: vp.height, text: await page.getTextContent() } })
      }
    }
    if (my !== this.seq || !this.wrap) {
      doc?.destroy()
      return false
    }
    if (doc) this.extras.add(doc)
    const changed = new Map(got.map((g) => [g.page, g.src]))
    this.place(total, (p) => changed.get(p.n) ?? p.home)
    return true
  }

  /** Remember what the pages show now; restore() brings it back after other patches. */
  save() {
    this.saved = { srcs: this.pages.map((p) => p.src), total: this.pages.length }
  }

  /** What save() remembered (or, without it, what the pages go back to). */
  restore() {
    const s = this.saved
    this.saved = null
    if (!s || !this.wrap) return void this.reset()
    this.place(s.total, (p) => s.srcs[p.n - 1] ?? null)
  }

  /** Set the page count and where each page comes from, and show it. */
  private place(total: number, want: (p: PageSlot) => PageSource | null) {
    if (!this.wrap) return
    // fewer pages now
    while (this.pages.length > total) {
      const p = this.pages.pop()!
      p.task?.cancel()
      this.io.unobserve(p.el)
      p.el.remove()
    }
    // more pages now
    for (let n = this.pages.length + 1; n <= total; n++) {
      const el = document.createElement('div')
      el.className = 'pdf-page'
      el.dataset.n = String(n)
      this.wrap.appendChild(el)
      this.pages.push({ el, n, w: 0, h: 0, rendered: 0, task: null, textDivs: null, src: null, home: null, ver: 0 })
      this.io.observe(el)
    }
    for (const p of this.pages) {
      const next = want(p)
      if (next === p.src) continue
      p.task?.cancel()
      p.src = next
      p.ver++
      p.rendered = 0
    }
    for (const p of this.pages) {
      const src = p.src
      if (src) {
        p.w = src.w
        p.h = src.h
      } else {
        p.w = this.baseSizes[p.n - 1]?.w ?? p.w
        p.h = this.baseSizes[p.n - 1]?.h ?? p.h
      }
      this.texts[p.n - 1] = src ? src.text : this.baseTexts[p.n - 1]
    }
    this.texts.length = this.pages.length
    this.pageTexts = this.texts.map(strings)
    this.sweepExtras()
    this.layout()
    this.renderVisible()
    this.onLoaded?.()
  }

  /** Every page back to what it went back to before the last patches (pages they added go). */
  reset() {
    let total = this.baseSizes.length
    for (const p of this.pages) if (p.home && p.n > total) total = p.n
    return this.patch(null, [], total)
  }

  /** What the pages show now becomes what they go back to (the full compile turned out the same). */
  rebase() {
    for (const p of this.pages) p.home = p.src
    this.sweepExtras()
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
      const next = z === 'in' ? steps.find((s) => s > cur + 0.01) ?? Math.max(cur, 3) : [...steps].reverse().find((s) => s < cur - 0.01) ?? Math.min(cur, 0.5)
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

  /**
   * Apply the zoom. The point `at` (in window coordinates; the middle of the view when not given)
   * stays where it is on screen. `soon` puts off the redraw while a pinch is still going: until
   * then the pages are the old drawing, stretched.
   */
  private relayout(at?: { x: number; y: number }, soon = false) {
    if (!this.pages.length) return
    const root = this.root
    const box = root.getBoundingClientRect()
    const ax = at?.x ?? box.left + root.clientWidth / 2
    const ay = at?.y ?? box.top + root.clientHeight / 2
    // the page under the point (or the nearest one), and where on it the point is
    let anchor = this.pages[0]
    let before = anchor.el.getBoundingClientRect()
    for (const p of this.pages) {
      const r = p.el.getBoundingClientRect()
      anchor = p
      before = r
      if (r.bottom >= ay) break
    }
    const fx = (ax - before.left) / Math.max(1, before.width)
    const fy = Math.max(0, Math.min(1, (ay - before.top) / Math.max(1, before.height)))
    const offY = ay - (before.top + fy * before.height) // the point sits in a gap between pages
    this.scale = this.computeScale(this.pages[0].w)
    this.layout()
    for (const p of this.pages) p.rendered = 0
    const after = anchor.el.getBoundingClientRect()
    root.scrollTop += after.top + fy * after.height + offY - ay
    root.scrollLeft += after.left + fx * after.width - ax
    clearTimeout(this.renderTimer)
    if (soon) this.renderTimer = window.setTimeout(() => this.renderVisible(), 140)
    else this.renderVisible()
    this.onZoom?.(this.zoomLabel())
  }

  private renderVisible() {
    const box = this.root.getBoundingClientRect()
    for (const p of this.pages) {
      const r = p.el.getBoundingClientRect()
      if (r.bottom > box.top - 600 && r.top < box.bottom + 600) this.render(p)
    }
  }

  private async render(p: PageSlot | undefined) {
    if (!p || !this.doc || p.rendered === this.scale) return
    const doc = p.src?.doc ?? this.doc
    const base = this.doc
    const ver = p.ver
    const scale = this.scale
    p.rendered = scale
    p.task?.cancel()
    const page = await doc.getPage(p.src?.n ?? p.n)
    if (base !== this.doc || ver !== p.ver) return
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
        const text = node.textContent ?? ''
        const from = Math.min(m.from, len)
        const to = Math.min(m.to, len)
        // a range that starts or ends between words: put that edge in the real gap between them
        const wordStart = from === 0 || /\s/.test(text[from - 1])
        const wordEnd = to === len || /\s/.test(text[to])
        rects.forEach((r, i) => {
          let left = r.left
          let right = r.right
          const em = r.height
          if (i === 0 && wordStart && from > 0) left = this.snapToGap(p, r, left, 'start', em) ?? left
          if (i === rects.length - 1 && wordEnd && to < len) right = this.snapToGap(p, r, right, 'end', em) ?? right
          // no box past the last letter (a line's trailing space) or over a space alone
          const ink = this.inkBetween(p, r, left, right)
          if (ink === null) return
          if (ink) [left, right] = [Math.max(left, ink[0] - 1), Math.min(right, ink[1] + 1)]
          if (right - left > 0.5) add(left - base.left, r.top - base.top, right - left, r.height)
        })
      }
    })
    this.onMarksDrawn?.()
  }

  /**
   * Where the marks matching `pick` are drawn, in the scrolling area's own coordinates (what
   * `overlay` puts there scrolls with the pages); null while none is drawn (a page is drawn
   * when it comes near the view).
   */
  markBox(pick: (m: PdfMark) => boolean): { left: number; top: number; right: number; bottom: number } | null {
    const want = new Set<number>()
    this.marks.forEach((m, i) => pick(m) && want.add(i))
    if (!want.size) return null
    const root = this.root.getBoundingClientRect()
    const dx = this.root.scrollLeft - root.left
    const dy = this.root.scrollTop - root.top
    let box: { left: number; top: number; right: number; bottom: number } | null = null
    for (const el of this.root.querySelectorAll<HTMLElement>('.pdf-mark')) {
      if (!want.has(Number(el.dataset.idx))) continue
      const r = el.getBoundingClientRect()
      box = box
        ? { left: Math.min(box.left, r.left + dx), top: Math.min(box.top, r.top + dy), right: Math.max(box.right, r.right + dx), bottom: Math.max(box.bottom, r.bottom + dy) }
        : { left: r.left + dx, top: r.top + dy, right: r.right + dx, bottom: r.bottom + dy }
    }
    return box
  }

  /** Put `el` in the scrolling area, over the pages (it is positioned by its owner). */
  overlay(el: HTMLElement) {
    if (el.parentElement !== this.root) this.root.appendChild(el)
  }

  /** the scrolling area's width (wider than the view when zoomed in), for keeping an overlay inside it */
  get areaWidth() {
    return Math.max(this.root.clientWidth, this.root.scrollWidth)
  }

  /**
   * Where the letters are between `left` and `right` on this line of the
   * rendered page: [first, last] column with ink, null when there is none
   * (only spaces), undefined when the page cannot be read (the box stays).
   */
  private inkBetween(p: PageSlot, line: DOMRect, left: number, right: number): [number, number] | null | undefined {
    const canvas = p.el.querySelector('canvas')
    const ctx = canvas?.getContext('2d', { willReadFrequently: true })
    if (!canvas || !ctx) return undefined
    const box = canvas.getBoundingClientRect()
    const k = canvas.width / box.width
    const x0 = Math.max(0, Math.floor((left - box.left) * k))
    const x1 = Math.min(canvas.width, Math.ceil((right - box.left) * k))
    const y0 = Math.max(0, Math.floor((line.top + line.height * 0.15 - box.top) * k))
    const y1 = Math.min(canvas.height, Math.ceil((line.bottom - line.height * 0.1 - box.top) * k))
    if (x1 - x0 < 1 || y1 - y0 < 1) return undefined
    let data: Uint8ClampedArray
    try {
      data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data
    } catch {
      return undefined
    }
    const w = x1 - x0
    const h = y1 - y0
    let first = -1
    let last = -1
    for (let c = 0; c < w; c++)
      for (let r = 0; r < h; r++) {
        const o = (r * w + c) * 4
        // light grey counts too: only white is no ink
        if (data[o + 3] > 40 && 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2] < 215) {
          if (first < 0) first = c
          last = c
          break
        }
      }
    if (first < 0) return null
    return [box.left + (x0 + first) / k, box.left + (x0 + last + 1) / k]
  }

  /**
   * The text layer only approximates where letters are inside a long line: its
   * spans use a stand-in font, stretched to the line's width, so a word can be a
   * few letters off. Find the real gap between words near `x` in the rendered
   * page (columns with no ink across the line) and return its edge: for a start,
   * where the next word begins; for an end, where the word before it ends.
   * Null when there is no clear gap close by (no spaces, struck-through or
   * highlighted text): the approximate edge stays.
   */
  private snapToGap(p: PageSlot, line: DOMRect, x: number, edge: 'start' | 'end', em: number): number | null {
    const canvas = p.el.querySelector('canvas')
    const ctx = canvas?.getContext('2d', { willReadFrequently: true })
    if (!canvas || !ctx) return null
    const box = canvas.getBoundingClientRect()
    const k = canvas.width / box.width
    const reach = em * 1.6 // about four letters either way
    const x0 = Math.max(0, Math.floor((x - reach - box.left) * k))
    const x1 = Math.min(canvas.width, Math.ceil((x + reach - box.left) * k))
    // the middle of the line: skips the lines above and below, keeps every letter
    const y0 = Math.max(0, Math.floor((line.top + line.height * 0.2 - box.top) * k))
    const y1 = Math.min(canvas.height, Math.ceil((line.bottom - line.height * 0.15 - box.top) * k))
    if (x1 - x0 < 3 || y1 - y0 < 2) return null
    let data: Uint8ClampedArray
    try {
      data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data
    } catch {
      return null
    }
    const w = x1 - x0
    const h = y1 - y0
    const ink = new Uint8Array(w)
    for (let c = 0; c < w; c++)
      for (let r = 0; r < h; r++) {
        const o = (r * w + c) * 4
        // dark on light: text in any color, not a pale highlight behind it
        if (data[o + 3] > 40 && 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2] < 170) {
          ink[c] = 1
          break
        }
      }
    // gaps: runs of empty columns at least an eighth of the font size wide
    const minGap = Math.max(1, Math.round(em * k * 0.12))
    const target = (x - box.left) * k - x0
    let best: number | null = null
    for (let c = 0; c < w; ) {
      if (ink[c]) {
        c++
        continue
      }
      let e = c
      while (e < w && !ink[e]) e++
      if (e - c >= minGap && c > 0 && e < w) {
        const at = edge === 'start' ? e : c
        if (best === null || Math.abs(at - target) < Math.abs(best - target)) best = at
      }
      c = e
    }
    return best === null ? null : box.left + (x0 + best) / k
  }

  destroy() {
    ++this.seq
    clearTimeout(this.renderTimer)
    this.io.disconnect()
    this.ro.disconnect()
    this.pages.forEach((p) => p.task?.cancel())
    this.doc?.destroy()
    this.dropExtras()
    this.tip.remove()
  }
}
