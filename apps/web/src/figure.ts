/**
 * The figure editor. A figure is figures/<name>/data.json (data and look) and
 * plot.py (the code that draws it). Everything here edits data.json, in the
 * shared document, so others see each change and history records who made it:
 *   - on the picture: double-click a title or label to retype it, drag the
 *     legend, drag a data point to change its value;
 *   - a table like a spreadsheet (paste from Excel, add rows and columns);
 *   - the look and each series in plain controls.
 * The preview is plot.py's own output, built on the server from what is here
 * now (so it is exactly what the paper gets), a moment after each change.
 */
import * as Y from 'yjs'
import {
  FIGURE_KINDS,
  LEGEND_PLACES,
  MARKERS,
  PALETTES,
  applyEditsToYText,
  cellNumber,
  createTextFile,
  figureNameOk,
  figurePaths,
  fileByPath,
  formatFigure,
  lineEdits,
  parseFigure,
  parseTable,
  PLOT_PY,
  sampleFigure,
  type Cell,
  type FigureKind,
  type FigureSpec,
  type Palette,
} from '@inktrace/document-core'
import { api, ApiError } from './api'
import { esc, icon, modal, toast } from './ui'
import { tr } from './i18n'

type Box = [number, number, number, number] | null
interface Layout {
  kind: FigureKind
  axes: { box: [number, number, number, number]; xlim: [number, number]; ylim: [number, number]; xscale: string; yscale: string; categorical: boolean }
  title: Box
  xlabel: Box
  ylabel: Box
  legend: Box
  legend_items: Array<{ series: number; box: Box }>
  series: Array<{ series: number; points: Array<[number, number, number]> }>
}
interface Build {
  ok: boolean
  log: string
  line: number | null
  png: string | null
  layout: Layout | null
  ms: number
  ready: boolean
}
export interface FigureEditorOptions {
  host: HTMLElement
  ydoc: Y.Doc
  docId: string
  name: string
  canEdit: boolean
  /** open one of the figure's files as code */
  onCode: (path: string, line?: number) => void
  /** put the figure in the text */
  onInsert: (name: string) => void
  /** hand a failure to the agent */
  onAgent: (issue: { level: 'error'; message: string; file: string; line: number | null }) => void
}

const KIND_ICON: Record<FigureKind, string> = { line: 'chartLine', scatter: 'chartScatter', bar: 'chartBar', stacked: 'chartStack', area: 'chartArea' }
export const kindLabel = (k: FigureKind) => ({ line: tr('折线'), scatter: tr('散点'), bar: tr('柱状'), stacked: tr('堆叠'), area: tr('面积') })[k]
const SIZES: Array<{ label: () => string; size: [number, number] }> = [
  { label: () => tr('单栏'), size: [3.4, 2.3] },
  { label: () => tr('双栏'), size: [7, 2.6] },
  { label: () => tr('方形'), size: [3.4, 3.4] },
]
const PALETTE_LABEL: Record<Palette, () => string> = { 'okabe-ito': () => tr('色盲友好'), tab10: () => 'Tableau', gray: () => tr('灰度') }
const PLACE_LABEL = (p: string) => ({ best: tr('自动'), above: tr('图上方'), 'upper left': tr('左上'), 'upper right': tr('右上'), 'lower left': tr('左下'), 'lower right': tr('右下'), 'center right': tr('右侧居中') })[p] ?? p
const MARKER_LABEL = (m: string) => ({ '': tr('无'), o: '●', s: '■', '^': '▲', v: '▼', D: '◆', x: '✕', '+': '+', '*': '✱' })[m] ?? m
const LINE_LABEL = { solid: () => tr('实线'), dashed: () => tr('虚线'), dotted: () => tr('点线'), dashdot: () => tr('点划线'), none: () => tr('无线') }
const FIG = Symbol('figure-editor')

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))
const cellText = (v: Cell) => (v === null || v === undefined ? '' : String(v))
const readCell = (s: string): Cell => {
  const t = s.trim()
  if (!t) return null
  const n = Number(t.replace(/,/g, ''))
  return !isNaN(n) && /^[-+]?[\d.,]+(e[-+]?\d+)?%?$/i.test(t.replace(/%$/, '')) ? n : t
}
const decimalsOf = (vals: Cell[]) => Math.max(0, ...vals.map((v) => (typeof v === 'number' && isFinite(v) ? (String(v).split('.')[1] ?? '').length : 0)))

export function figureEditor(o: FigureEditorOptions) {
  const paths = figurePaths(o.name)
  const yfile = () => fileByPath(o.ydoc, paths.data)?.text ?? null
  let text = yfile()
  const um = text ? new Y.UndoManager(text, { trackedOrigins: new Set([FIG]) }) : null
  let spec: FigureSpec | null = null
  let parseError: string | null = null
  let tab: 'data' | 'look' | 'series' = (localStorage.getItem('inktrace.figtab') as any) || 'data'
  let sel: { series: number | null; row: number | null } = { series: null, row: null }
  let last: Build | null = null
  let good: Build | null = null
  let building = false
  let seq = 0
  let buildTimer = 0
  let destroyed = false

  o.host.innerHTML = `
    <div class="fig">
      <div class="fig-bar">
        <span class="fig-name">${icon('chart')}<b>${esc(o.name)}</b></span>
        ${o.canEdit ? `<button class="btn ghost xs" data-act="undo" title="${tr('撤销（⌘/Ctrl + Z）')}">${icon('undo')}</button><button class="btn ghost xs" data-act="redo" title="${tr('重做（⌘/Ctrl + Shift + Z）')}">${icon('redo')}</button>` : ''}
        <span class="chip sm fig-state" id="fig-state"></span>
        <span class="grow"></span>
        <button class="btn ghost sm" data-act="code" title="${tr('打开 plot.py：画这张图的代码')}">${icon('code')}<span>plot.py</span></button>
        <button class="btn ghost sm" data-act="json" title="${tr('以文本打开 data.json')}">data.json</button>
        ${o.canEdit ? `<button class="btn sm primary" data-act="insert" title="${tr('在正文里插入这张图（figure 环境）')}">${icon('plus')}<span>${tr('插入正文')}</span></button>` : ''}
      </div>
      <div class="fig-body">
        <div class="fig-main">
          <div class="fig-stage" id="fig-stage">
            <div class="fig-canvas" id="fig-canvas"><img id="fig-img" alt="" draggable="false"><div class="fig-ov" id="fig-ov"></div><div class="fig-tip" id="fig-tip" hidden></div></div>
            <div class="fig-msg" id="fig-msg" hidden></div>
          </div>
          <p class="fig-hint muted small">${o.canEdit ? tr('双击文字直接改 · 拖动图例换位置 · 拖动数据点改数值 · 表格可以直接粘贴 Excel') : tr('你只能查看这张图')}</p>
        </div>
        <div class="fig-side">
          <div class="fig-tabs" role="tablist">
            <button data-tab="data" role="tab">${tr('数据')}</button>
            <button data-tab="look" role="tab">${tr('样式')}</button>
            <button data-tab="series" role="tab">${tr('系列')}</button>
          </div>
          <div class="fig-panel" id="fig-panel"></div>
        </div>
      </div>
    </div>`
  const $ = <T extends HTMLElement = HTMLElement>(sel: string) => o.host.querySelector<T>(sel)!
  const stage = $('#fig-stage')
  const canvas = $('#fig-canvas')
  const img = $<HTMLImageElement>('#fig-img')
  const ov = $('#fig-ov')
  const tip = $('#fig-tip')
  const panel = $('#fig-panel')

  // ------------------------------------------------------------ the file
  const read = () => {
    text = yfile()
    if (!text) {
      spec = null
      parseError = tr('{0} 不见了', paths.data)
      return
    }
    const r = parseFigure(text.toString())
    if ('error' in r) {
      parseError = r.error
      spec = null
    } else {
      parseError = null
      spec = r.spec
    }
  }
  /** Change data.json: the smallest edit, as one step to undo. */
  const commit = (mut: (s: FigureSpec) => void) => {
    if (!o.canEdit || !spec || !text) return
    const next = clone(spec)
    mut(next)
    const t = text
    const edits = lineEdits(t.toString(), formatFigure(next))
    if (!edits.length) return
    o.ydoc.transact(() => applyEditsToYText(t, edits), FIG)
  }
  const onChange = () => {
    read()
    paint()
    scheduleBuild()
  }
  text?.observe(onChange)

  // ------------------------------------------------------------ building
  const scheduleBuild = (ms = 280) => {
    clearTimeout(buildTimer)
    buildTimer = window.setTimeout(build, ms)
  }
  const build = async () => {
    if (destroyed || !text) return
    const mine = ++seq
    building = true
    paintState()
    try {
      const r = await api<Build>(`/v1/docs/${o.docId}/figures/${encodeURIComponent(o.name)}/build`, o.canEdit ? { texts: { 'data.json': text.toString() } } : {})
      if (mine !== seq || destroyed) return
      last = r
      if (r.ok && r.png) {
        good = r
        img.src = 'data:image/png;base64,' + r.png
        img.onload = () => paintOverlay()
      }
    } catch (err) {
      if (mine !== seq || destroyed) return
      last = { ok: false, log: err instanceof ApiError ? err.message : String(err), line: null, png: null, layout: null, ms: 0, ready: true }
    } finally {
      if (mine === seq) building = false
      if (!destroyed) {
        paintState()
        paintOverlay()
      }
    }
  }
  const paintState = () => {
    const st = $('#fig-state')
    const failed = last && !last.ok
    st.className = 'chip sm fig-state' + (building ? '' : failed ? ' bad' : last ? ' ok' : '')
    st.innerHTML = building ? `<span class="spin"></span>${tr('生成中…')}` : failed ? `${icon('alert')}${tr('没有生成')}` : last ? `${icon('check')}${tr('已生成 · {0} 秒', (last.ms / 1000).toFixed(1))}` : ''
    const msg = $('#fig-msg')
    stage.classList.toggle('stale', !!failed)
    if (parseError) {
      msg.hidden = false
      msg.innerHTML = `<b>${tr('data.json 读不了：')}</b>${esc(parseError)}<div class="fig-msg-acts"><button class="link" data-act="json">${tr('打开 data.json')}</button></div>`
    } else if (failed) {
      const lines = last!.log.trim().split('\n')
      msg.hidden = false
      msg.innerHTML = `<b>${last!.ready === false ? tr('图表工具没有装') : tr('plot.py 出错了')}</b><pre>${esc(lines.slice(-6).join('\n'))}</pre>
        <div class="fig-msg-acts">${last!.line ? `<button class="link" data-act="code-line">${tr('看 plot.py 第 {0} 行', last!.line)}</button>` : ''}${o.canEdit ? `<button class="link" data-act="agent">${icon('spark')}${tr('交给 agent')}</button>` : ''}</div>`
    } else msg.hidden = true
  }

  // ------------------------------------------------------------ the picture
  const pos = (b: [number, number, number, number]) => `left:${b[0] * 100}%;bottom:${b[1] * 100}%;width:${(b[2] - b[0]) * 100}%;height:${(b[3] - b[1]) * 100}%`
  const colorOf = (i: number) => spec?.series[i]?.color || PALETTES[spec?.palette ?? 'okabe-ito'][spec ? spec.series.slice(0, i).filter((s) => s.show !== false).length % PALETTES[spec.palette ?? 'okabe-ito'].length : 0]
  const paintOverlay = () => {
    const L = good?.layout
    if (!spec || !L || !good) {
      ov.innerHTML = ''
      return
    }
    canvas.style.aspectRatio = `${(spec.size ?? [3.4, 2.3])[0]} / ${(spec.size ?? [3.4, 2.3])[1]}`
    const parts: string[] = []
    const text = (part: string, b: Box, label: string) => (b ? `<div class="ov-box ov-text" data-part="${part}" style="${pos(b)}" title="${esc(label)}"></div>` : '')
    if (o.canEdit) {
      parts.push(text('title', L.title, tr('双击修改标题')), text('xlabel', L.xlabel, tr('双击修改横轴名称')), text('ylabel', L.ylabel, tr('双击修改纵轴名称')))
      const a = L.axes.box
      if (!L.title) parts.push(`<button class="ov-add" data-add="title" style="left:${((a[0] + a[2]) / 2) * 100}%;top:2%">+ ${tr('标题')}</button>`)
      if (!L.xlabel) parts.push(`<button class="ov-add" data-add="xlabel" style="left:${((a[0] + a[2]) / 2) * 100}%;bottom:1%">+ ${tr('横轴名称')}</button>`)
      if (!L.ylabel) parts.push(`<button class="ov-add vert" data-add="ylabel" style="left:1%;bottom:${((a[1] + a[3]) / 2) * 100}%">+ ${tr('纵轴名称')}</button>`)
      if (L.legend) parts.push(`<div class="ov-box ov-legend" data-part="legend" style="${pos(L.legend)}" title="${tr('拖动换位置')}"></div>`)
      for (const it of L.legend_items) if (it.box) parts.push(`<div class="ov-box ov-text ov-li" data-part="legend-item" data-s="${it.series}" style="${pos(it.box)}" title="${tr('双击修改这条的名字')}"></div>`)
    }
    const drag = L.kind === 'scatter' ? 'xy' : 'y'
    for (const s of L.series) {
      const c = colorOf(s.series)
      for (const [fx, fy, row] of s.points) {
        const on = sel.series === s.series && sel.row === row
        parts.push(`<span class="ov-pt${on ? ' on' : ''}${o.canEdit ? ' ' + drag : ''}" data-s="${s.series}" data-r="${row}" style="left:${fx * 100}%;bottom:${fy * 100}%;--c:${esc(c)}"></span>`)
      }
    }
    ov.innerHTML = parts.join('')
  }
  /** the value at a height (or width) of the picture, by the axes' scale */
  const valueAt = (frac: number, axis: 'x' | 'y') => {
    const A = good!.layout!.axes
    const [b0, b1] = axis === 'y' ? [A.box[1], A.box[3]] : [A.box[0], A.box[2]]
    const [l0, l1] = axis === 'y' ? A.ylim : A.xlim
    const t = (frac - b0) / (b1 - b0)
    return (axis === 'y' ? A.yscale : A.xscale) === 'log' ? 10 ** (Math.log10(l0) + t * (Math.log10(l1) - Math.log10(l0))) : l0 + t * (l1 - l0)
  }
  const round = (v: number, column: string, axis: 'x' | 'y') => {
    const ci = spec!.columns.indexOf(column)
    const have = decimalsOf(spec!.rows.map((r) => r[ci]))
    const [l0, l1] = axis === 'y' ? good!.layout!.axes.ylim : good!.layout!.axes.xlim
    const fromRange = Math.max(0, Math.ceil(-Math.log10(Math.abs(l1 - l0) / 200)))
    const d = Math.min(6, Math.max(have, Math.min(fromRange, have + 1)))
    return Number(v.toFixed(d))
  }
  const fracOf = (e: PointerEvent, r = canvas.getBoundingClientRect()) => ({ fx: (e.clientX - r.left) / r.width, fy: 1 - (e.clientY - r.top) / r.height })
  const showTip = (fx: number, fy: number, html: string) => {
    tip.hidden = false
    tip.innerHTML = html
    tip.style.left = fx * 100 + '%'
    tip.style.bottom = fy * 100 + '%'
  }

  ov.addEventListener('pointerdown', (e) => {
    const t = e.target as HTMLElement
    const pt = t.closest<HTMLElement>('.ov-pt')
    if (pt) {
      const s = Number(pt.dataset.s)
      const r = Number(pt.dataset.r)
      sel = { series: s, row: r }
      paintSelection()
      if (!o.canEdit || !spec) return
      e.preventDefault()
      pt.setPointerCapture(e.pointerId)
      const ser = spec.series[s]
      const xcol = spec.x.column ?? null
      const both = good?.layout?.kind === 'scatter' && !!xcol && cellNumber(spec.rows[r]?.[spec.columns.indexOf(xcol)]) !== null
      const rect = canvas.getBoundingClientRect()
      const start = fracOf(e, rect)
      // a stack's top is this value plus the ones under it
      const ci = spec.columns.indexOf(ser.column)
      const base = spec.kind === 'stacked' ? valueAt(Number(pt.style.bottom.replace('%', '')) / 100, 'y') - (cellNumber(spec.rows[r][ci]) ?? 0) : 0
      let vy = cellNumber(spec.rows[r][ci]) ?? 0
      let vx: number | null = null
      const label = ser.label || ser.column
      const move = (ev: PointerEvent) => {
        const f = fracOf(ev, rect)
        const fy = Math.min(1, Math.max(0, f.fy))
        vy = round(valueAt(fy, 'y') - base, ser.column, 'y')
        pt.style.bottom = fy * 100 + '%'
        if (both) {
          const fx = Math.min(1, Math.max(0, f.fx))
          vx = round(valueAt(fx, 'x'), xcol!, 'x')
          pt.style.left = fx * 100 + '%'
        }
        pt.classList.add('dragging')
        showTip(Number(pt.style.left.replace('%', '')) / 100, fy, `${esc(label)} · ${vx !== null ? esc(vx) + ', ' : ''}<b>${esc(vy)}</b>`)
      }
      const up = (ev: PointerEvent) => {
        pt.removeEventListener('pointermove', move)
        pt.removeEventListener('pointerup', up)
        tip.hidden = true
        const f = fracOf(ev, rect)
        if (Math.abs(f.fy - start.fy) < 0.004 && Math.abs(f.fx - start.fx) < 0.004) return
        commit((sp) => {
          sp.rows[r][ci] = vy
          if (vx !== null) sp.rows[r][sp.columns.indexOf(xcol!)] = vx
        })
      }
      pt.addEventListener('pointermove', move)
      pt.addEventListener('pointerup', up)
      return
    }
    const lg = t.closest<HTMLElement>('.ov-legend')
    if (lg && o.canEdit && spec && good?.layout) {
      e.preventDefault()
      lg.setPointerCapture(e.pointerId)
      const L = good.layout
      const b = L.legend!
      const rect = canvas.getBoundingClientRect()
      const start = fracOf(e, rect)
      let nx = b[0]
      let ny = b[3]
      const move = (ev: PointerEvent) => {
        const f = fracOf(ev, rect)
        nx = Math.min(1 - (b[2] - b[0]), Math.max(0, b[0] + f.fx - start.fx))
        ny = Math.min(1, Math.max(b[3] - b[1], b[3] + f.fy - start.fy))
        lg.style.left = nx * 100 + '%'
        lg.style.bottom = (ny - (b[3] - b[1])) * 100 + '%'
        lg.classList.add('dragging')
      }
      const up = () => {
        lg.removeEventListener('pointermove', move)
        lg.removeEventListener('pointerup', up)
        if (Math.abs(nx - b[0]) < 0.003 && Math.abs(ny - b[3]) < 0.003) return
        // matplotlib keeps half a font size between the anchor and the legend's box
        const [w, h] = spec!.size ?? [3.4, 2.3]
        const pad = (0.5 * (spec!.font?.size ?? 8)) / 72
        const A = L.axes.box
        const ax = (nx - pad / w - A[0]) / (A[2] - A[0])
        const ay = (ny + pad / h - A[1]) / (A[3] - A[1])
        commit((sp) => (sp.legend = { ...(sp.legend ?? {}), show: true, where: [Number(ax.toFixed(3)), Number(ay.toFixed(3))] }))
      }
      lg.addEventListener('pointermove', move)
      lg.addEventListener('pointerup', up)
    }
  })
  ov.addEventListener('pointerover', (e) => {
    const pt = (e.target as HTMLElement).closest<HTMLElement>('.ov-pt')
    if (!pt || !spec || pt.classList.contains('dragging')) return
    const s = spec.series[Number(pt.dataset.s)]
    const r = Number(pt.dataset.r)
    if (!s || !spec.rows[r]) return
    const xv = spec.x.column ? cellText(spec.rows[r][spec.columns.indexOf(spec.x.column)]) : String(r + 1)
    showTip(Number(pt.style.left.replace('%', '')) / 100, Number(pt.style.bottom.replace('%', '')) / 100, `${esc(s.label || s.column)} · ${esc(xv)}: <b>${esc(cellText(spec.rows[r][spec.columns.indexOf(s.column)]))}</b>`)
  })
  ov.addEventListener('pointerout', (e) => {
    if ((e.target as HTMLElement).closest('.ov-pt') && !(e.target as HTMLElement).classList.contains('dragging')) tip.hidden = true
  })
  const editInPlace = (part: string, b: Box, value: string, done: (v: string) => void) => {
    const box = b ?? [0.3, 0.9, 0.7, 0.98]
    const inp = document.createElement('input')
    inp.className = 'ov-input' + (part === 'ylabel' ? ' vert' : '')
    inp.value = value
    Object.assign(inp.style, { left: Math.max(0, Math.min(box[0], 0.7)) * 100 + '%', bottom: (part === 'ylabel' ? 0.45 : box[1]) * 100 + '%', minWidth: Math.max(30, (box[2] - box[0]) * 100) + '%' })
    canvas.appendChild(inp)
    inp.focus()
    inp.select()
    let gone = false
    const finish = (save: boolean) => {
      if (gone) return
      gone = true
      inp.remove()
      if (save && inp.value !== value) done(inp.value)
    }
    inp.onkeydown = (ev) => {
      if (ev.key === 'Enter') finish(true)
      else if (ev.key === 'Escape') finish(false)
    }
    inp.onblur = () => finish(true)
  }
  ov.addEventListener('dblclick', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('.ov-text')
    if (!t || !spec || !o.canEdit) return
    const L = good!.layout!
    const part = t.dataset.part!
    if (part === 'title') editInPlace(part, L.title, spec.title ?? '', (v) => commit((s) => (s.title = v)))
    else if (part === 'xlabel') editInPlace(part, L.xlabel, spec.x.label ?? '', (v) => commit((s) => (s.x.label = v)))
    else if (part === 'ylabel') editInPlace(part, L.ylabel, spec.y.label ?? '', (v) => commit((s) => (s.y.label = v)))
    else if (part === 'legend-item') {
      const i = Number(t.dataset.s)
      const it = L.legend_items.find((x) => x.series === i)
      editInPlace(part, it?.box ?? null, spec.series[i]?.label ?? '', (v) => commit((s) => (s.series[i].label = v)))
    }
  })
  ov.addEventListener('click', (e) => {
    const add = (e.target as HTMLElement).closest<HTMLElement>('[data-add]')
    if (!add || !spec) return
    const part = add.dataset.add!
    const L = good!.layout!
    const a = L.axes.box
    const where: Box = part === 'title' ? [a[0] + (a[2] - a[0]) * 0.3, 0.9, a[0] + (a[2] - a[0]) * 0.7, 0.97] : part === 'xlabel' ? [a[0] + (a[2] - a[0]) * 0.3, 0.01, a[0] + (a[2] - a[0]) * 0.7, 0.08] : [0.01, 0.4, 0.3, 0.5]
    editInPlace(part, where, '', (v) => commit((s) => (part === 'title' ? (s.title = v) : part === 'xlabel' ? (s.x.label = v) : (s.y.label = v))))
  })
  stage.addEventListener('pointerdown', (e) => {
    if (e.target === stage || e.target === img) {
      sel = { series: null, row: null }
      paintSelection()
    }
  })

  // ------------------------------------------------------------ panels
  /** the field being typed in, kept across a repaint: caret and what isn't saved yet */
  const keep = () => {
    const a = document.activeElement as HTMLInputElement | null
    const k = a && o.host.contains(a) ? a.dataset.k : undefined
    return { k, s: a?.selectionStart ?? null, e: a?.selectionEnd ?? null, v: a?.value, was: a?.defaultValue }
  }
  const restore = (f: { k?: string; s: number | null; e: number | null; v?: string; was?: string }) => {
    if (!f.k) return
    const el = panel.querySelector<HTMLInputElement>(`[data-k="${CSS.escape(f.k)}"]`)
    if (!el) return
    if (f.v !== undefined && f.v !== f.was && el.type !== 'checkbox') el.value = f.v
    el.focus()
    try {
      if (f.s !== null) el.setSelectionRange(f.s, f.e)
    } catch {
      /* not a text field */
    }
  }
  const paintSelection = () => {
    panel.querySelectorAll('tr.sel, .fig-series.sel').forEach((x) => x.classList.remove('sel'))
    if (sel.row !== null) panel.querySelector(`tr[data-row="${sel.row}"]`)?.classList.add('sel')
    if (sel.series !== null) panel.querySelector(`.fig-series[data-s="${sel.series}"]`)?.classList.add('sel')
    // only the table scrolls to the row: the picture must stay where it is (a point may be being dragged)
    const tr_ = sel.row !== null && tab === 'data' ? panel.querySelector<HTMLElement>(`tr[data-row="${sel.row}"]`) : null
    const wrap = tr_?.closest<HTMLElement>('.fig-grid-wrap')
    if (tr_ && wrap) {
      const head = wrap.querySelector('thead')?.getBoundingClientRect().height ?? 0
      if (tr_.offsetTop - head < wrap.scrollTop) wrap.scrollTop = tr_.offsetTop - head
      else if (tr_.offsetTop + tr_.offsetHeight > wrap.scrollTop + wrap.clientHeight) wrap.scrollTop = tr_.offsetTop + tr_.offsetHeight - wrap.clientHeight
    }
    ov.querySelectorAll('.ov-pt.on').forEach((x) => x.classList.remove('on'))
    if (sel.series !== null && sel.row !== null) ov.querySelector(`.ov-pt[data-s="${sel.series}"][data-r="${sel.row}"]`)?.classList.add('on')
  }
  const dis = o.canEdit ? '' : ' disabled'
  const opt = (v: string, label: string, cur: unknown) => `<option value="${esc(v)}"${String(cur ?? '') === v ? ' selected' : ''}>${esc(label)}</option>`
  const num = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v))

  const dataPanel = (s: FigureSpec) => {
    const role = new Map<string, string>()
    if (s.x.column) role.set(s.x.column, `<span class="col-role x">${tr('横轴')}</span>`)
    s.series.forEach((x, i) => role.set(x.column, (role.get(x.column) ?? '') + `<span class="col-role" style="--c:${esc(colorOf(i))}" title="${esc(x.label || x.column)}"></span>`))
    s.series.forEach((x) => x.error && role.set(x.error, (role.get(x.error) ?? '') + `<span class="col-role e">±</span>`))
    return `
      ${o.canEdit ? `<div class="fig-tools"><button class="btn sm" data-act="add-row">${icon('plus')}${tr('行')}</button><button class="btn sm" data-act="add-col">${icon('plus')}${tr('列')}</button><button class="btn sm ghost" data-act="paste">${tr('粘贴表格…')}</button><label class="btn sm ghost">${tr('导入 CSV…')}<input type="file" accept=".csv,.tsv,.txt" data-act="csv" hidden></label></div>` : ''}
      <div class="fig-grid-wrap"><table class="fig-grid">
        <thead><tr><th class="rn"></th>${s.columns.map((c, ci) => `<th><div class="th-in"><input data-k="h${ci}" data-col="${ci}" value="${esc(c)}" spellcheck="false"${dis}>${role.get(c) ?? ''}${o.canEdit ? `<button class="x" data-act="del-col" data-col="${ci}" title="${tr('删除这一列')}">${icon('x')}</button>` : ''}</div></th>`).join('')}</tr></thead>
        <tbody>${s.rows.map((r, ri) => `<tr data-row="${ri}"><td class="rn">${ri + 1}${o.canEdit ? `<button class="x" data-act="del-row" data-row="${ri}" title="${tr('删除这一行')}">${icon('x')}</button>` : ''}</td>${s.columns.map((_, ci) => `<td><input data-k="c${ri}.${ci}" data-r="${ri}" data-c="${ci}" value="${esc(cellText(r[ci]))}" spellcheck="false"${typeof r[ci] === 'number' ? ' class="n"' : ''}${dis}></td>`).join('')}</tr>`).join('')}</tbody>
      </table></div>`
  }
  const axisRow = (s: FigureSpec, a: 'x' | 'y') => {
    const ax = s[a]
    return `<fieldset class="fig-fs"><legend>${a === 'x' ? tr('横轴') : tr('纵轴')}</legend>
      ${a === 'x' ? `<label>${tr('数据列')}<select data-k="x.column" data-f="x.column"${dis}>${opt('', tr('行号'), ax.column)}${s.columns.map((c) => opt(c, c, ax.column)).join('')}</select></label>` : ''}
      <label class="wide">${tr('名称')}<input data-k="${a}.label" data-f="${a}.label" value="${esc(ax.label ?? '')}" placeholder="${tr('可以写 LaTeX 数学，例如 $\\alpha$')}"${dis}></label>
      <label>${tr('刻度')}<select data-k="${a}.scale" data-f="${a}.scale"${dis}>${opt('linear', tr('线性'), ax.scale ?? 'linear')}${opt('log', tr('对数'), ax.scale)}</select></label>
      <label>${tr('从')}<input data-k="${a}.min" data-f="${a}.min" type="number" step="any" value="${num(ax.min)}" placeholder="${tr('自动')}"${dis}></label>
      <label>${tr('到')}<input data-k="${a}.max" data-f="${a}.max" type="number" step="any" value="${num(ax.max)}" placeholder="${tr('自动')}"${dis}></label>
    </fieldset>`
  }
  const lookPanel = (s: FigureSpec) => {
    const size = s.size ?? [3.4, 2.3]
    const where = s.legend?.where ?? 'best'
    return `
      <div class="fig-kinds" role="group">${FIGURE_KINDS.map((k) => `<button data-kind="${k}" aria-pressed="${s.kind === k}"${dis}>${icon(KIND_ICON[k])}<span>${kindLabel(k)}</span></button>`).join('')}</div>
      <label class="fig-row wide">${tr('标题')}<input data-k="title" data-f="title" value="${esc(s.title ?? '')}" placeholder="${tr('论文里通常不写，用 \\caption')}"${dis}></label>
      ${axisRow(s, 'x')}${axisRow(s, 'y')}
      <fieldset class="fig-fs"><legend>${tr('尺寸')}</legend>
        <div class="seg sm">${SIZES.map((p) => `<button data-size="${p.size.join(',')}" aria-pressed="${size[0] === p.size[0] && size[1] === p.size[1]}"${dis}>${p.label()} <span class="muted">${p.size[0]}×${p.size[1]}</span></button>`).join('')}</div>
        <label>${tr('宽')}<input data-k="size.0" data-f="size.0" type="number" step="0.1" min="1" max="12" value="${size[0]}"${dis}></label>
        <label>${tr('高')}<input data-k="size.1" data-f="size.1" type="number" step="0.1" min="1" max="12" value="${size[1]}"${dis}></label>
        <span class="muted small">${tr('英寸（双栏论文的一栏约 3.3）')}</span>
      </fieldset>
      <fieldset class="fig-fs"><legend>${tr('文字')}</legend>
        <div class="seg sm"><button data-font="serif" aria-pressed="${(s.font?.family ?? 'sans') === 'serif'}"${dis}>${tr('衬线（像正文）')}</button><button data-font="sans" aria-pressed="${(s.font?.family ?? 'sans') === 'sans'}"${dis}>${tr('无衬线')}</button></div>
        <label>${tr('字号')}<input data-k="font.size" data-f="font.size" type="number" min="5" max="20" step="0.5" value="${s.font?.size ?? 8}"${dis}></label>
      </fieldset>
      <fieldset class="fig-fs"><legend>${tr('配色')}</legend>
        <div class="fig-pals">${(Object.keys(PALETTES) as Palette[]).map((p) => `<button data-pal="${p}" aria-pressed="${(s.palette ?? 'okabe-ito') === p}"${dis}><span class="sw">${PALETTES[p].slice(0, 6).map((c) => `<i style="background:${c}"></i>`).join('')}</span>${PALETTE_LABEL[p]()}</button>`).join('')}</div>
      </fieldset>
      <fieldset class="fig-fs"><legend>${tr('图例与网格')}</legend>
        <label class="chk"><input type="checkbox" data-f="legend.show"${s.legend?.show ?? s.series.length > 1 ? ' checked' : ''}${dis}>${tr('图例')}</label>
        <label>${tr('位置')}<select data-f="legend.where"${dis}>${Array.isArray(where) ? `<option selected>${tr('拖动的位置')}</option>` : ''}${LEGEND_PLACES.map((p) => opt(p, PLACE_LABEL(p), Array.isArray(where) ? '' : where)).join('')}</select></label>
        <label class="chk"><input type="checkbox" data-f="grid"${s.grid ?? true ? ' checked' : ''}${dis}>${tr('网格线')}</label>
      </fieldset>`
  }
  const seriesPanel = (s: FigureSpec) => {
    const bars = s.kind === 'bar' || s.kind === 'stacked'
    return `<div class="fig-series-list">${s.series
      .map((x, i) => `<div class="fig-series${x.show === false ? ' off' : ''}" data-s="${i}">
        <div class="fs-top">
          <label class="sw-pick" style="--c:${esc(colorOf(i))}" title="${tr('颜色')}"><input type="color" data-f="series.${i}.color" value="${esc(colorOf(i))}"${dis}></label>
          <input class="fs-name" data-k="s${i}.label" data-f="series.${i}.label" value="${esc(x.label ?? '')}" placeholder="${esc(x.column)}"${dis}>
          ${o.canEdit ? `<button class="btn ghost xs" data-act="toggle-series" data-s="${i}" title="${x.show === false ? tr('显示') : tr('隐藏')}">${icon(x.show === false ? 'eyeOff' : 'eye')}</button>
          <button class="btn ghost xs" data-act="up-series" data-s="${i}" title="${tr('上移')}"${i === 0 ? ' disabled' : ''}>${icon('up')}</button>
          <button class="btn ghost xs" data-act="del-series" data-s="${i}" title="${tr('删除这个系列')}">${icon('trash')}</button>` : ''}
        </div>
        <div class="fs-grid">
          <label>${tr('数据列')}<select data-f="series.${i}.column"${dis}>${s.columns.map((c) => opt(c, c, x.column)).join('')}</select></label>
          ${bars ? '' : `<label>${tr('标记')}<select data-f="series.${i}.marker"${dis}>${MARKERS.map((m) => opt(m, MARKER_LABEL(m), x.marker ?? (s.kind === 'scatter' ? 'o' : ''))).join('')}</select></label>`}
          ${bars || s.kind === 'scatter' ? '' : `<label>${tr('线型')}<select data-f="series.${i}.line"${dis}>${(Object.keys(LINE_LABEL) as Array<keyof typeof LINE_LABEL>).map((l) => opt(l, LINE_LABEL[l](), x.line ?? 'solid')).join('')}</select></label>`}
          <label>${tr('误差线')}<select data-f="series.${i}.error"${dis}>${opt('', tr('无'), x.error ?? '')}${s.columns.map((c) => opt(c, c, x.error ?? '')).join('')}</select></label>
          ${x.color ? `<button class="link small" data-act="auto-color" data-s="${i}">${tr('用配色里的颜色')}</button>` : ''}
        </div>
      </div>`)
      .join('')}</div>
      ${o.canEdit ? `<button class="btn sm" data-act="add-series">${icon('plus')}${tr('添加系列')}</button>` : ''}`
  }
  const paint = () => {
    o.host.querySelectorAll<HTMLElement>('.fig-tabs [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)))
    const f = keep()
    const scroll = panel.querySelector('.fig-grid-wrap')?.scrollTop ?? 0
    if (!spec) {
      panel.innerHTML = `<p class="muted">${esc(parseError ?? '')}</p>`
      paintState()
      return
    }
    panel.innerHTML = tab === 'data' ? dataPanel(spec) : tab === 'look' ? lookPanel(spec) : seriesPanel(spec)
    const wrap = panel.querySelector('.fig-grid-wrap')
    if (wrap) wrap.scrollTop = scroll
    restore(f)
    paintSelection()
    paintOverlay()
    paintState()
  }

  // ------------------------------------------------------------ panel input
  /** set a field by its path, like "x.label" or "series.1.color" */
  const setField = (s: FigureSpec, f: string, raw: string | boolean) => {
    const keys = f.split('.')
    let at: any = s
    for (let i = 0; i < keys.length - 1; i++) {
      const k = keys[i]
      if (at[k] === undefined || at[k] === null) at[k] = /^\d+$/.test(keys[i + 1]) ? [] : {}
      at = at[k]
    }
    const k = keys[keys.length - 1]
    let v: unknown = raw
    if (typeof raw === 'string') {
      if (/(\.min|\.max|^size\.\d|font\.size|\.width|\.size)$/.test(f)) v = raw.trim() === '' ? null : Number(raw)
      else if ((f === 'x.column' || f.endsWith('.error')) && raw === '') v = null
    }
    if (f === 'legend.where' && typeof raw === 'string' && !LEGEND_PLACES.includes(raw)) return
    if (v === null && /\.(min|max|error)$/.test(f)) delete at[k]
    else at[k] = v
  }
  let typing = 0
  panel.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement
    if (!t.dataset.f || t.type === 'checkbox' || t.tagName === 'SELECT') return
    // text and numbers: a moment after typing stops
    clearTimeout(typing)
    typing = window.setTimeout(() => commit((s) => setField(s, t.dataset.f!, t.value)), t.type === 'color' ? 120 : 450)
  })
  panel.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement
    if (t.dataset.act === 'csv') return void importCsv(t)
    if (t.dataset.f) {
      clearTimeout(typing)
      return commit((s) => setField(s, t.dataset.f!, t.type === 'checkbox' ? t.checked : t.value))
    }
    if (t.dataset.col !== undefined && t.closest('th')) return renameColumn(Number(t.dataset.col), t.value)
    if (t.dataset.r !== undefined) return setCell(Number(t.dataset.r), Number(t.dataset.c), t.value)
  })
  const setCell = (r: number, c: number, v: string) => commit((s) => {
    while (s.rows.length <= r) s.rows.push(s.columns.map(() => null))
    while (s.rows[r].length < s.columns.length) s.rows[r].push(null)
    s.rows[r][c] = readCell(v)
  })
  const renameColumn = (ci: number, name: string) => {
    const n = name.trim()
    if (!spec || !n || spec.columns.includes(n)) return paint()
    const old = spec.columns[ci]
    commit((s) => {
      s.columns[ci] = n
      if (s.x.column === old) s.x.column = n
      for (const x of s.series) {
        if (x.column === old) x.column = n
        if (x.error === old) x.error = n
      }
    })
  }
  panel.addEventListener('keydown', (e) => {
    const t = e.target as HTMLInputElement
    if (t.dataset.r === undefined || e.key !== 'Enter') return
    e.preventDefault()
    const r = Number(t.dataset.r) + (e.shiftKey ? -1 : 1)
    const c = t.dataset.c
    setCell(Number(t.dataset.r), Number(c), t.value)
    if (r >= (spec?.rows.length ?? 0)) commit((s) => s.rows.push(s.columns.map(() => null)))
    requestAnimationFrame(() => panel.querySelector<HTMLInputElement>(`[data-r="${Math.max(0, r)}"][data-c="${c}"]`)?.focus())
  })
  panel.addEventListener('focusin', (e) => {
    const t = e.target as HTMLInputElement
    if (t.dataset.r !== undefined) {
      sel = { ...sel, row: Number(t.dataset.r) }
      paintSelection()
    }
  })
  // a block pasted from a spreadsheet fills the cells from here
  panel.addEventListener('paste', (e) => {
    const t = e.target as HTMLInputElement
    const raw = e.clipboardData?.getData('text/plain') ?? ''
    if (t.dataset.r === undefined || !/[\t\n]/.test(raw.trim())) return
    e.preventDefault()
    const block = parseTable(raw)
    const r0 = Number(t.dataset.r)
    const c0 = Number(t.dataset.c)
    commit((s) => {
      const need = c0 + Math.max(...block.map((b) => b.length))
      while (s.columns.length < need) s.columns.push(newColumnName(s))
      for (const row of s.rows) while (row.length < s.columns.length) row.push(null)
      block.forEach((b, i) => {
        while (s.rows.length <= r0 + i) s.rows.push(s.columns.map(() => null))
        b.forEach((v, j) => (s.rows[r0 + i][c0 + j] = v))
      })
    })
    toast(tr('粘贴了 {0} 行', block.length))
  })
  const newColumnName = (s: FigureSpec) => {
    let i = s.columns.length + 1
    while (s.columns.includes('col' + i)) i++
    return 'col' + i
  }
  /** a whole table: the first line is the names when it isn't all numbers */
  const replaceTable = (raw: string) => {
    const t = parseTable(raw)
    if (!t.length) return
    const head = t[0].every((v) => typeof v === 'string' || v === null) ? t.shift()!.map((v, i) => String(v ?? 'col' + (i + 1))) : t[0].map((_, i) => 'col' + (i + 1))
    commit((s) => {
      s.columns = head
      s.rows = t.map((r) => head.map((_, i) => r[i] ?? null))
      const numeric = head.filter((_, i) => s.rows.some((r) => typeof r[i] === 'number'))
      s.x = { ...s.x, column: head[0] }
      const keepS = s.series.filter((x) => head.includes(x.column) && x.column !== head[0])
      s.series = keepS.length ? keepS : numeric.filter((c) => c !== head[0]).slice(0, 8).map((c) => ({ column: c, label: c }))
      for (const x of s.series) if (x.error && !head.includes(x.error)) delete x.error
    })
  }
  const importCsv = async (input: HTMLInputElement) => {
    const f = input.files?.[0]
    input.value = ''
    if (!f) return
    if (f.size > 5 * 1024 * 1024) return toast(tr('文件太大（最多 5 MB）'), 'err')
    replaceTable(await f.text())
  }

  o.host.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const tabBtn = t.closest<HTMLElement>('.fig-tabs [data-tab]')
    if (tabBtn) {
      tab = tabBtn.dataset.tab as typeof tab
      localStorage.setItem('inktrace.figtab', tab)
      return paint()
    }
    const b = t.closest<HTMLElement>('[data-act],[data-kind],[data-size],[data-font],[data-pal]')
    if (!b || (b as HTMLButtonElement).disabled) return
    if (b.dataset.kind) return commit((s) => (s.kind = b.dataset.kind as FigureKind))
    if (b.dataset.size) return commit((s) => (s.size = b.dataset.size!.split(',').map(Number) as [number, number]))
    if (b.dataset.font) return commit((s) => (s.font = { ...(s.font ?? {}), family: b.dataset.font as 'serif' | 'sans' }))
    if (b.dataset.pal) return commit((s) => (s.palette = b.dataset.pal as Palette))
    const i = Number(b.dataset.s)
    switch (b.dataset.act) {
      case 'undo':
        return void um?.undo()
      case 'redo':
        return void um?.redo()
      case 'code':
        return o.onCode(paths.plot)
      case 'code-line':
        return o.onCode(paths.plot, last?.line ?? undefined)
      case 'json':
        return o.onCode(paths.data)
      case 'insert':
        api(`/v1/docs/${o.docId}/figures/${encodeURIComponent(o.name)}/build`, { save: true, preview: false }).catch(() => {})
        return o.onInsert(o.name)
      case 'agent': {
        const lines = (last?.log ?? '').trim().split('\n')
        return o.onAgent({ level: 'error', message: tr('图 {0} 没有生成：{1}', o.name, lines[lines.length - 1] ?? ''), file: paths.plot, line: last?.line ?? null })
      }
      case 'add-row':
        commit((s) => s.rows.push(s.columns.map(() => null)))
        return requestAnimationFrame(() => panel.querySelector<HTMLInputElement>(`[data-r="${(spec?.rows.length ?? 1) - 1}"][data-c="0"]`)?.focus())
      case 'add-col':
        return commit((s) => {
          s.columns.push(newColumnName(s))
          for (const r of s.rows) r.push(null)
        })
      case 'del-row':
        return commit((s) => s.rows.splice(Number(b.dataset.row), 1))
      case 'del-col': {
        const ci = Number(b.dataset.col)
        const c = spec?.columns[ci]
        if (!spec || !c) return
        if (spec.x.column === c || spec.series.some((x) => x.column === c)) return toast(tr('这一列正在画图：先在“系列”或“样式”里换掉它'), 'err')
        return commit((s) => {
          s.columns.splice(ci, 1)
          for (const r of s.rows) r.splice(ci, 1)
          for (const x of s.series) if (x.error === c) delete x.error
        })
      }
      case 'paste': {
        const m = modal(tr('粘贴表格'), `<p class="muted small">${tr('从 Excel、Numbers、Google 表格复制，或粘贴 CSV。第一行是列名。会替换现在的数据。')}</p><textarea class="field mono" id="tbl" rows="10" spellcheck="false"></textarea>`, `<button class="btn" data-close>${tr('取消')}</button><button class="btn primary" id="tbl-ok">${tr('替换数据')}</button>`)
        const ta = m.root.querySelector<HTMLTextAreaElement>('#tbl')!
        ta.focus()
        m.root.querySelector<HTMLButtonElement>('#tbl-ok')!.onclick = () => {
          replaceTable(ta.value)
          m.close()
        }
        return
      }
      case 'add-series':
        return commit((s) => {
          const used = new Set(s.series.map((x) => x.column).concat(s.x.column ? [s.x.column] : []))
          const c = s.columns.find((c, ci) => !used.has(c) && s.rows.some((r) => typeof r[ci] === 'number')) ?? s.columns.find((c) => !used.has(c)) ?? s.columns[s.columns.length - 1]
          s.series.push({ column: c, label: c })
        })
      case 'del-series':
        return commit((s) => s.series.splice(i, 1))
      case 'toggle-series':
        return commit((s) => (s.series[i].show = s.series[i].show === false ? true : false))
      case 'up-series':
        return commit((s) => s.series.splice(i - 1, 0, ...s.series.splice(i, 1)))
      case 'auto-color':
        return commit((s) => delete s.series[i].color)
    }
  })
  const onKey = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z' || !o.host.contains(document.activeElement ?? null)) return
    const a = document.activeElement as HTMLElement
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && (a as HTMLInputElement).type !== 'checkbox') return
    e.preventDefault()
    if (e.shiftKey) um?.redo()
    else um?.undo()
  }
  o.host.addEventListener('keydown', onKey)
  o.host.tabIndex = -1

  read()
  paint()
  build()

  return {
    destroy() {
      destroyed = true
      clearTimeout(buildTimer)
      clearTimeout(typing)
      text?.unobserve(onChange)
      um?.destroy()
      o.host.removeEventListener('keydown', onKey)
      o.host.innerHTML = ''
      // the PDF in the project follows what was made here
      if (o.canEdit && last?.ok) api(`/v1/docs/${o.docId}/figures/${encodeURIComponent(o.name)}/build`, { save: true, preview: false }).catch(() => {})
    },
  }
}

/** Make a new figure: a name, a kind, and maybe data pasted from a spreadsheet. */
export function newFigureDialog(ydoc: Y.Doc, onMade: (name: string) => void) {
  let n = 1
  while (fileByPath(ydoc, figurePaths('fig' + n).plot)) n++
  let kind: FigureKind = 'line'
  const m = modal(
    tr('新建图表'),
    `<div class="fig-new">
      <label class="lbl">${tr('名字（文件夹名：字母、数字、- 和 _）')}<input class="field" id="fn-name" value="fig${n}" spellcheck="false"></label>
      <div class="fig-kinds big" role="group">${FIGURE_KINDS.map((k) => `<button type="button" data-kind="${k}" aria-pressed="${k === kind}">${icon(KIND_ICON[k])}<span>${kindLabel(k)}</span></button>`).join('')}</div>
      <label class="lbl">${tr('数据（可选）：从 Excel 复制过来，或粘贴 CSV，第一行是列名；不填就先放示例数据')}<textarea class="field mono" id="fn-data" rows="6" spellcheck="false" placeholder="epoch\tours\tbaseline&#10;1\t62.1\t58.4&#10;2\t70.3\t64.0"></textarea></label>
      <p class="muted small">${tr('会建两个文件：figures/[名字]/data.json（数据和样式）和 plot.py（画图的代码）。编译时自动生成 PDF。')}</p>
      <p class="warn small" id="fn-err" hidden></p>
    </div>`,
    `<button class="btn" data-close>${tr('取消')}</button><button class="btn primary" id="fn-ok">${icon('chart')}${tr('创建')}</button>`,
  )
  const kinds = m.root.querySelector<HTMLElement>('.fig-kinds')!
  kinds.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-kind]')
    if (!b) return
    kind = b.dataset.kind as FigureKind
    kinds.querySelectorAll('[data-kind]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
  })
  const nameIn = m.root.querySelector<HTMLInputElement>('#fn-name')!
  nameIn.focus()
  nameIn.select()
  m.root.querySelector<HTMLButtonElement>('#fn-ok')!.onclick = () => {
    const err = m.root.querySelector<HTMLElement>('#fn-err')!
    const name = nameIn.value.trim()
    if (!figureNameOk(name)) return void ((err.hidden = false), (err.textContent = tr('名字只能用字母、数字、- 和 _，以字母或数字开头')))
    const p = figurePaths(name)
    if (fileByPath(ydoc, p.data) || fileByPath(ydoc, p.plot)) return void ((err.hidden = false), (err.textContent = tr('已经有叫这个名字的图')))
    const spec = sampleFigure(kind)
    const raw = m.root.querySelector<HTMLTextAreaElement>('#fn-data')!.value
    if (raw.trim()) {
      const t = parseTable(raw)
      const head = t[0].every((v) => typeof v === 'string' || v === null) ? t.shift()!.map((v, i) => String(v ?? 'col' + (i + 1))) : t[0].map((_, i) => 'col' + (i + 1))
      spec.columns = head
      spec.rows = t.map((r) => head.map((_, i) => r[i] ?? null))
      spec.x = { column: head[0], label: head[0] }
      spec.series = head.slice(1).filter((_, i) => spec.rows.some((r) => typeof r[i + 1] === 'number')).slice(0, 8).map((c) => ({ column: c, label: c }))
      if (!spec.series.length) return void ((err.hidden = false), (err.textContent = tr('没有找到数字列')))
      spec.y = { label: '' }
    }
    ydoc.transact(() => {
      createTextFile(ydoc, p.data, formatFigure(spec))
      createTextFile(ydoc, p.plot, PLOT_PY)
    })
    m.close()
    onMade(name)
  }
}
