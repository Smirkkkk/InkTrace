/**
 * Figures made from data and code. Each figure is a folder of the project:
 *
 *   figures/<name>/data.json   the data (columns and rows) and the look
 *   figures/<name>/plot.py     Python (matplotlib) that reads data.json and
 *                              writes figures/<name>/<name>.pdf
 *
 * Both are ordinary text files, so people edit them together, the agent
 * proposes changes to them, and history, review and GitHub work as for any
 * file. The figure editor changes data.json; plot.py is the code, which anyone
 * can change for what the editor doesn't offer. data.json is written one row
 * and one series per line, so changes merge and review line by line.
 */

export type FigureKind = 'line' | 'scatter' | 'bar' | 'stacked' | 'area'
export const FIGURE_KINDS: FigureKind[] = ['line', 'scatter', 'bar', 'stacked', 'area']
export type LineStyle = 'solid' | 'dashed' | 'dotted' | 'dashdot' | 'none'
export type Palette = 'okabe-ito' | 'tab10' | 'gray'
export type Cell = number | string | null

export interface FigureSeries {
  /** the column of `rows` it draws */
  column: string
  label?: string
  /** a color like "#0072b2"; empty for the palette's next one */
  color?: string | null
  marker?: string | null
  line?: LineStyle
  width?: number
  size?: number
  /** a column of error bar sizes */
  error?: string | null
  show?: boolean
}
export interface FigureAxis {
  /** for x: the column of x values (numbers, or names for categories) */
  column?: string | null
  label?: string
  scale?: 'linear' | 'log'
  min?: number | null
  max?: number | null
}
export interface FigureSpec {
  kind: FigureKind
  title?: string
  /** width and height in inches (a column of a two-column paper is about 3.3) */
  size?: [number, number]
  font?: { family?: 'sans' | 'serif'; size?: number }
  palette?: Palette
  x: FigureAxis
  y: FigureAxis
  /** where: "above" the plot, a matplotlib place ("best", "upper left", …), or the legend's top left corner in axes fractions */
  legend?: { show?: boolean; where?: string | [number, number] }
  grid?: boolean
  series: FigureSeries[]
  columns: string[]
  rows: Cell[][]
}

export const PALETTES: Record<Palette, string[]> = {
  'okabe-ito': ['#0072B2', '#D55E00', '#009E73', '#CC79A7', '#E69F00', '#56B4E9', '#F0E442', '#000000'],
  tab10: ['#1f77b4', '#ff7f0e', '#2ca02c', '#d62728', '#9467bd', '#8c564b', '#e377c2', '#7f7f7f', '#bcbd22', '#17becf'],
  gray: ['#000000', '#555555', '#888888', '#bbbbbb'],
}
export const MARKERS = ['', 'o', 's', '^', 'v', 'D', 'x', '+', '*']

export const FIGURE_DIR = 'figures'
const FIGURE_RE = /^figures\/([^/]+)\/(data\.json|plot\.py)$/
/** The figure a path belongs to (its data.json or plot.py), if any. */
export function figureOf(path: string): { name: string; file: 'data.json' | 'plot.py' } | null {
  const m = FIGURE_RE.exec(path)
  return m ? { name: m[1], file: m[2] as 'data.json' | 'plot.py' } : null
}
/** Names of the figures in a list of paths: folders with a plot.py. */
export function figureNames(paths: string[]): string[] {
  return [...new Set(paths.map(figureOf).filter((f) => f?.file === 'plot.py').map((f) => f!.name))].sort()
}
export const figurePaths = (name: string) => ({ data: `${FIGURE_DIR}/${name}/data.json`, plot: `${FIGURE_DIR}/${name}/plot.py`, pdf: `${FIGURE_DIR}/${name}/${name}.pdf` })
/** A folder name for a figure: letters, digits, - and _. */
export const figureNameOk = (name: string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/.test(name)

// ------------------------------------------------------------------ format
const ORDER = ['kind', 'title', 'size', 'font', 'palette', 'x', 'y', 'legend', 'grid', 'series', 'columns', 'rows']
const compact = (v: unknown): string => {
  if (Array.isArray(v)) return '[' + v.map(compact).join(', ') + ']'
  if (v && typeof v === 'object') return '{' + Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => JSON.stringify(k) + ': ' + compact(x)).join(', ') + '}'
  return JSON.stringify(v === undefined ? null : v)
}
/** data.json as text: the top level one key per line, and rows and series one per line. */
export function formatFigure(spec: FigureSpec | Record<string, unknown>): string {
  const s = spec as Record<string, unknown>
  const keys = [...ORDER.filter((k) => k in s), ...Object.keys(s).filter((k) => !ORDER.includes(k))].filter((k) => s[k] !== undefined)
  const lines = keys.map((k) => {
    const v = s[k]
    if (Array.isArray(v) && v.length && v.every((x) => x && typeof x === 'object')) return `  ${JSON.stringify(k)}: [\n${v.map((x) => '    ' + compact(x)).join(',\n')}\n  ]`
    return `  ${JSON.stringify(k)}: ${compact(v)}`
  })
  return `{\n${lines.join(',\n')}\n}\n`
}

/** Read data.json; an error says what is wrong, for the editor and for the agent. */
export function parseFigure(text: string): { spec: FigureSpec } | { error: string } {
  let j: any
  try {
    j = JSON.parse(text)
  } catch (err) {
    return { error: 'data.json is not valid JSON: ' + String((err as Error).message) }
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { error: 'data.json must be an object' }
  if (!FIGURE_KINDS.includes(j.kind)) return { error: `"kind" must be one of ${FIGURE_KINDS.join(', ')}` }
  if (!Array.isArray(j.columns) || !j.columns.every((c: unknown) => typeof c === 'string')) return { error: '"columns" must be a list of names' }
  if (!Array.isArray(j.rows) || !j.rows.every((r: unknown) => Array.isArray(r))) return { error: '"rows" must be a list of lists' }
  if (!Array.isArray(j.series)) return { error: '"series" must be a list' }
  for (const s of j.series) if (!s || typeof s.column !== 'string' || !j.columns.includes(s.column)) return { error: `a series draws column "${s?.column}", which is not in "columns"` }
  j.x = j.x && typeof j.x === 'object' ? j.x : {}
  j.y = j.y && typeof j.y === 'object' ? j.y : {}
  if (j.x.column && !j.columns.includes(j.x.column)) return { error: `x.column "${j.x.column}" is not in "columns"` }
  return { spec: j as FigureSpec }
}

/** A number if the cell reads as one. */
export const cellNumber = (v: Cell): number | null => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v)) ? Number(v) : null)

/** Paste from a spreadsheet: tab- or comma-separated lines into cells (numbers stay numbers). */
export function parseTable(text: string): Cell[][] {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
  const sep = lines.some((l) => l.includes('\t')) ? '\t' : lines.some((l) => l.includes(',')) ? ',' : /\s{2,}|\s/.test(lines[0] ?? '') ? /\s+/ : '\t'
  return lines.map((l) =>
    l
      .split(sep as string)
      .map((c) => c.trim().replace(/^"(.*)"$/, '$1'))
      .map((c) => (c === '' ? null : !isNaN(Number(c)) ? Number(c) : c)),
  )
}

// ------------------------------------------------------------------ new figures
const SAMPLE: Record<FigureKind, () => FigureSpec> = {
  line: () => ({
    kind: 'line', title: '', size: [3.4, 2.3], font: { family: 'serif', size: 8 }, palette: 'okabe-ito',
    x: { column: 'epoch', label: 'Epoch' }, y: { label: 'Accuracy (%)' }, legend: { show: true, where: 'lower right' }, grid: true,
    series: [{ column: 'ours', label: 'Ours', marker: 'o' }, { column: 'baseline', label: 'Baseline', marker: 's', line: 'dashed' }],
    columns: ['epoch', 'ours', 'baseline'],
    rows: [[1, 62.1, 58.4], [2, 70.3, 64.0], [3, 75.8, 67.9], [4, 79.2, 70.1], [5, 81.0, 71.5]],
  }),
  scatter: () => ({
    kind: 'scatter', title: '', size: [3.4, 2.4], font: { family: 'serif', size: 8 }, palette: 'okabe-ito',
    x: { column: 'params', label: 'Parameters (M)', scale: 'log' }, y: { label: 'Score' }, legend: { show: true, where: 'best' }, grid: true,
    series: [{ column: 'score', label: 'Models', marker: 'o', size: 18 }],
    columns: ['params', 'score'],
    rows: [[10, 41.2], [30, 48.9], [100, 55.3], [300, 60.1], [1000, 63.7]],
  }),
  bar: () => ({
    kind: 'bar', title: '', size: [3.4, 2.3], font: { family: 'serif', size: 8 }, palette: 'okabe-ito',
    x: { column: 'dataset', label: '' }, y: { label: 'Accuracy (%)' }, legend: { show: true, where: 'above' }, grid: true,
    series: [{ column: 'ours', label: 'Ours', error: 'ours_std' }, { column: 'baseline', label: 'Baseline', error: 'baseline_std' }],
    columns: ['dataset', 'ours', 'ours_std', 'baseline', 'baseline_std'],
    rows: [['A', 81.2, 1.1, 76.5, 1.4], ['B', 74.8, 0.9, 70.2, 1.2], ['C', 68.3, 1.5, 61.9, 1.8]],
  }),
  stacked: () => ({
    kind: 'stacked', title: '', size: [3.4, 2.3], font: { family: 'serif', size: 8 }, palette: 'okabe-ito',
    x: { column: 'stage', label: '' }, y: { label: 'Time (ms)' }, legend: { show: true, where: 'above' }, grid: true,
    series: [{ column: 'encode', label: 'Encode' }, { column: 'decode', label: 'Decode' }, { column: 'other', label: 'Other' }],
    columns: ['stage', 'encode', 'decode', 'other'],
    rows: [['Small', 12, 8, 3], ['Base', 21, 14, 4], ['Large', 38, 25, 6]],
  }),
  area: () => ({
    kind: 'area', title: '', size: [3.4, 2.3], font: { family: 'serif', size: 8 }, palette: 'okabe-ito',
    x: { column: 'step', label: 'Step' }, y: { label: 'Loss' }, legend: { show: true, where: 'upper right' }, grid: true,
    series: [{ column: 'train', label: 'Train' }, { column: 'val', label: 'Validation', line: 'dashed' }],
    columns: ['step', 'train', 'val'],
    rows: [[0, 2.3, 2.4], [1000, 1.4, 1.6], [2000, 1.0, 1.25], [3000, 0.82, 1.1], [4000, 0.71, 1.05]],
  }),
}
export const sampleFigure = (kind: FigureKind): FigureSpec => SAMPLE[kind]()

/** The LaTeX that puts a figure in the text. */
export const figureSnippet = (name: string, caption = '') =>
  `\\begin{figure}[t]\n  \\centering\n  \\includegraphics[width=\\linewidth]{${figurePaths(name).pdf}}\n  \\caption{${caption}}\n  \\label{fig:${name}}\n\\end{figure}\n`

/**
 * The standard plot.py. It draws what data.json describes; for anything else,
 * change it (or write your own): InkTrace runs it as it is. With
 * INKTRACE_PREVIEW set it also writes a PNG preview and, next to it, where
 * each part landed (.json), which the editor uses for clicking and dragging.
 */
export const PLOT_PY = String.raw`"""
This figure's code. InkTrace runs it to turn data.json into <folder>.pdf.

data.json holds the data (columns and rows) and the look (kind, labels, axes,
colors); the figure editor changes data.json, and so can you. Change this file
for anything the editor doesn't offer: InkTrace runs it as it is.
To run it yourself:  python plot.py   (needs matplotlib)
"""
import json
import os
from pathlib import Path

import matplotlib

matplotlib.use("agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

HERE = Path(__file__).resolve().parent
NAME = HERE.name
spec = json.loads((HERE / "data.json").read_text(encoding="utf-8"))
columns = spec.get("columns", [])
rows = [r for r in spec.get("rows", []) if any(v not in (None, "") for v in r)]  # blank rows are skipped


def column(name):
    """One column of the table; empty cells are None."""
    if name not in columns:
        raise SystemExit(f"data.json: no column named {name!r} (the columns are: {', '.join(map(str, columns))})")
    i = columns.index(name)
    return [r[i] if i < len(r) and r[i] != "" else None for r in rows]


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return np.nan


PALETTES = {
    "okabe-ito": ["#0072B2", "#D55E00", "#009E73", "#CC79A7", "#E69F00", "#56B4E9", "#F0E442", "#000000"],
    "tab10": ["#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd", "#8c564b", "#e377c2", "#7f7f7f", "#bcbd22", "#17becf"],
    "gray": ["#000000", "#555555", "#888888", "#bbbbbb"],
}
LINES = {"solid": "-", "dashed": "--", "dotted": ":", "dashdot": "-.", "none": "none"}
font = spec.get("font", {})
serif = font.get("family", "sans") == "serif"
plt.rcParams.update({
    "font.family": "serif" if serif else "sans-serif",
    "font.serif": ["STIXGeneral", "DejaVu Serif", "Noto Serif CJK SC", "Noto Serif CJK JP"],
    "font.sans-serif": ["DejaVu Sans", "Noto Sans CJK SC", "Noto Sans CJK JP"],
    "mathtext.fontset": "stix" if serif else "dejavusans",
    "font.size": font.get("size", 8),
    "axes.titlesize": "medium",
    "axes.labelsize": "medium",
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.unicode_minus": False,
    "axes.prop_cycle": matplotlib.cycler(color=PALETTES.get(spec.get("palette", "okabe-ito"), PALETTES["okabe-ito"])),
    "legend.frameon": False,
    "pdf.fonttype": 42,
})

kind = spec.get("kind", "line")
palette = PALETTES.get(spec.get("palette", "okabe-ito"), PALETTES["okabe-ito"])
x = spec.get("x", {})
y = spec.get("y", {})
series = [(i, s) for i, s in enumerate(spec.get("series", [])) if s.get("show", True)]
w, h = spec.get("size", [3.4, 2.3])
fig, ax = plt.subplots(figsize=(w, h), layout="constrained")
xs = column(x["column"]) if x.get("column") else list(range(1, len(rows) + 1))
categorical = kind in ("bar", "stacked") or any(v is not None and np.isnan(num(v)) for v in xs)
at = np.arange(len(xs), dtype=float) if categorical else np.array([num(v) for v in xs])
drawn = []  # (index in spec["series"], [(x, y, row), ...])

if kind in ("bar", "stacked"):
    n = max(len(series), 1)
    width = 0.8 if kind == "stacked" else 0.8 / n
    bottom = np.zeros(len(xs))
    for k, (i, s) in enumerate(series):
        ys = np.array([num(v) for v in column(s["column"])])
        err = [num(v) for v in column(s["error"])] if s.get("error") else None
        left = at if kind == "stacked" else at - 0.4 + width * (k + 0.5)
        ax.bar(left, np.nan_to_num(ys), width, bottom=bottom if kind == "stacked" else None, yerr=err,
               capsize=2 if err else 0, label=s.get("label") or s["column"], color=s.get("color") or palette[k % len(palette)],
               edgecolor="white" if kind == "stacked" else "none", linewidth=0.5, error_kw={"linewidth": 0.8}, zorder=2)
        tops = bottom + np.nan_to_num(ys) if kind == "stacked" else np.nan_to_num(ys)
        drawn.append((i, [(left[r], tops[r], r) for r in range(len(xs)) if not np.isnan(ys[r])]))
        if kind == "stacked":
            bottom = bottom + np.nan_to_num(ys)
else:
    for k, (i, s) in enumerate(series):
        ys = [num(v) for v in column(s["column"])]
        color = s.get("color") or palette[k % len(palette)]
        pts = [(at[r], ys[r], r) for r in range(len(xs)) if not np.isnan(at[r]) and not np.isnan(ys[r])]
        px, py = [p[0] for p in pts], [p[1] for p in pts]
        label = s.get("label") or s["column"]
        if kind == "scatter":
            ax.scatter(px, py, s=s.get("size", 16), marker=s.get("marker") or "o", color=color, label=label, zorder=3)
        else:
            ax.plot(px, py, color=color, label=label, marker=s.get("marker") or None,
                    markersize=s.get("size", 3.5), linestyle=LINES.get(s.get("line", "solid"), "-"), linewidth=s.get("width", 1.4), zorder=3)
            if kind == "area":
                ax.fill_between(px, py, alpha=0.22, color=color, linewidth=0, zorder=2)
        if s.get("error"):
            e = [num(column(s["error"])[p[2]]) for p in pts]
            ax.errorbar(px, py, yerr=e, fmt="none", ecolor=color, capsize=2, linewidth=0.8, zorder=3)
        drawn.append((i, pts))

if categorical:
    ax.set_xticks(at, ["" if v is None else str(v) for v in xs])
ax.set_title(spec.get("title") or "")
ax.set_xlabel(x.get("label") or "")
ax.set_ylabel(y.get("label") or "")
for a, set_scale, set_lim in ((x, ax.set_xscale, ax.set_xlim), (y, ax.set_yscale, ax.set_ylim)):
    if a.get("scale") == "log" and not (a is x and categorical):
        set_scale("log")
    if a.get("min") is not None or a.get("max") is not None:
        set_lim(a.get("min"), a.get("max"))
if spec.get("grid", True):
    ax.grid(True, axis="y" if categorical else "both", linewidth=0.4, alpha=0.45)
    ax.set_axisbelow(True)
lg = spec.get("legend", {})
legend = None
if lg.get("show", len(series) > 1) and series:
    where = lg.get("where", "best")
    if isinstance(where, list):
        legend = ax.legend(loc="upper left", bbox_to_anchor=tuple(where))
    elif where == "above":
        legend = ax.legend(loc="lower center", bbox_to_anchor=(0.5, 1.0), ncols=min(len(series), 4), borderaxespad=0.2)
    else:
        legend = ax.legend(loc=where)

fig.savefig(HERE / f"{NAME}.pdf", metadata={"Creator": None, "Producer": None, "CreationDate": None})

preview = os.environ.get("INKTRACE_PREVIEW")
if preview:
    fig.savefig(preview, dpi=int(os.environ.get("INKTRACE_PREVIEW_DPI", "200")))
    fig.canvas.draw()
    r = fig.canvas.get_renderer()
    W, H = fig.bbox.width, fig.bbox.height

    def box(t):
        if t is None or not t.get_visible() or (hasattr(t, "get_text") and not t.get_text()):
            return None
        b = t.get_window_extent(r)
        return [b.x0 / W, b.y0 / H, b.x1 / W, b.y1 / H]

    def frac(px, py):
        X, Y = ax.transData.transform((px, py))
        return [float(X / W), float(Y / H)]

    shown = [i for i, _ in series]
    layout = {
        "kind": kind,
        "axes": {"box": [ax.bbox.x0 / W, ax.bbox.y0 / H, ax.bbox.x1 / W, ax.bbox.y1 / H],
                 "xlim": [float(v) for v in ax.get_xlim()], "ylim": [float(v) for v in ax.get_ylim()],
                 "xscale": ax.get_xscale(), "yscale": ax.get_yscale(), "categorical": bool(categorical)},
        "title": box(ax.title), "xlabel": box(ax.xaxis.label), "ylabel": box(ax.yaxis.label),
        "legend": box(legend),
        "legend_items": [{"series": shown[k], "box": box(t)} for k, t in enumerate(legend.get_texts())] if legend else [],
        "series": [{"series": i, "points": [frac(px, py) + [int(row)] for px, py, row in pts]} for i, pts in drawn],
    }
    Path(preview).with_suffix(".json").write_text(json.dumps(layout))
`

/** Places for the legend, as the editor offers them. */
export const LEGEND_PLACES = ['best', 'above', 'upper left', 'upper right', 'lower left', 'lower right', 'center right']
