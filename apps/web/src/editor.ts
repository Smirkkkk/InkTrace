/**
 * LaTeX source editor: CodeMirror 6 bound to one Y.Text at a time
 * (y-codemirror.next for text, cursors and undo), with author marks and
 * compile diagnostics.
 */
import { Compartment, EditorSelection, EditorState, RangeSetBuilder, StateEffect, StateField, type Extension } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  type DecorationSet,
} from '@codemirror/view'
import { defaultKeymap, indentWithTab } from '@codemirror/commands'
import { HighlightStyle, StreamLanguage, bracketMatching, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type CompletionContext } from '@codemirror/autocomplete'
import { lintGutter, setDiagnostics, type Diagnostic } from '@codemirror/lint'
import { tags as t } from '@lezer/highlight'
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next'
import type * as Y from 'yjs'
import type { Awareness } from 'y-protocols/awareness'

export interface AuthorMark {
  from: number
  to: number
  cls: string
  color: string
  title: string
}

const setMarks = StateEffect.define<AuthorMark[]>()
const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes)
    for (const e of tr.effects) {
      if (!e.is(setMarks)) continue
      const b = new RangeSetBuilder<Decoration>()
      const len = tr.state.doc.length
      for (const m of [...e.value].sort((a, b) => a.from - b.from)) {
        const from = Math.max(0, Math.min(len, m.from))
        const to = Math.max(from, Math.min(len, m.to))
        if (to > from) b.add(from, to, Decoration.mark({ class: 'cm-auth ' + m.cls, attributes: { style: `--c:${m.color}`, title: m.title } }))
      }
      deco = b.finish()
    }
    return deco
  },
  provide: (f) => EditorView.decorations.from(f),
})

const flashEffect = StateEffect.define<{ from: number; to: number } | null>()
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes)
    for (const e of tr.effects) if (e.is(flashEffect)) deco = e.value && e.value.to > e.value.from ? Decoration.set([Decoration.mark({ class: 'cm-flash' }).range(e.value.from, e.value.to)]) : Decoration.none
    return deco
  },
  provide: (f) => EditorView.decorations.from(f),
})

// Miami night: commands in hot pink, arguments in violet, math in sunset orange between cyan $
const highlight = HighlightStyle.define([
  { tag: t.keyword, color: '#05d9e8', textShadow: '0 0 8px rgba(5,217,232,.45)' },
  { tag: [t.tagName, t.typeName], color: '#ff3cac', textShadow: '0 0 8px rgba(255,60,172,.45)' },
  { tag: t.atom, color: '#b967ff' },
  { tag: t.bracket, color: '#8c7fc0' },
  { tag: t.comment, color: '#6f62a3', fontStyle: 'italic' },
  { tag: t.string, color: '#3bffb0' },
  { tag: [t.number, t.variableName], color: '#ff9a3c' },
  { tag: t.meta, color: '#fee440' },
  { tag: t.special(t.string), color: '#ff9a3c' },
])

const theme = EditorView.theme(
  {
    '&': { height: '100%', fontSize: '14px', backgroundColor: '#0a0518', color: '#efe6ff' },
    '.cm-scroller': { fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Consolas, "PingFang SC", "Noto Sans SC", monospace', lineHeight: '1.7' },
    '.cm-content': { padding: '12px 0 40vh', caretColor: '#05d9e8' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#05d9e8', borderLeftWidth: '2px', boxShadow: '0 0 8px #05d9e8' },
    '.cm-gutters': { backgroundColor: '#0d0721', color: '#4f4384', borderRight: '1px solid #2c1d5a' },
    '.cm-activeLineGutter': { backgroundColor: '#1a0f3a', color: '#ff3cac' },
    '.cm-activeLine': { backgroundColor: 'rgba(157, 77, 255, .08)' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'rgba(5, 217, 232, .26) !important' },
    '.cm-selectionMatch': { backgroundColor: 'rgba(254, 228, 64, .14)' },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'rgba(5, 217, 232, .2)', color: '#fff', outline: '1px solid rgba(5,217,232,.6)' },
    '.cm-searchMatch': { backgroundColor: 'rgba(255, 154, 60, .3)', outline: '1px solid #ff9a3c' },
    '.cm-foldPlaceholder': { backgroundColor: '#1c1140', border: '1px solid #3d2a75', color: '#9a8cc4' },
    '.cm-tooltip': { backgroundColor: '#170d33', border: '1px solid #3d2a75', color: '#efe6ff' },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'rgba(255, 42, 109, .3)', color: '#fff' },
    '.cm-ySelectionInfo': { fontFamily: 'var(--sans)', fontSize: '11px', padding: '1px 5px', borderRadius: '4px', opacity: '1', top: '-1.35em', color: '#0a0518', fontWeight: '700' },
    '.cm-panels': { fontFamily: 'var(--sans)', backgroundColor: '#130a2c', color: '#efe6ff' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid #2c1d5a' },
    '.cm-textfield': { backgroundColor: '#0a0518', border: '1px solid #3d2a75', color: '#efe6ff', borderRadius: '4px' },
    '.cm-button': { backgroundImage: 'none', backgroundColor: '#201447', border: '1px solid #3d2a75', color: '#efe6ff', borderRadius: '4px' },
    '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy #ff2a6d' },
    '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: 'underline wavy #ff9a3c' },
  },
  { dark: true },
)

const ENVS = ['equation', 'equation*', 'align', 'align*', 'figure', 'table', 'tabular', 'itemize', 'enumerate', 'description', 'abstract', 'center', 'quote', 'proof', 'theorem', 'lemma', 'verbatim']
const CMDS = [
  'section{}', 'subsection{}', 'subsubsection{}', 'paragraph{}', 'textbf{}', 'emph{}', 'textit{}', 'texttt{}', 'cite{}', 'ref{}', 'eqref{}', 'label{}',
  'includegraphics[width=\\linewidth]{}', 'caption{}', 'footnote{}', 'url{}', 'href{}{}', 'input{}', 'item', 'begin{}', 'end{}', 'frac{}{}', 'sqrt{}', 'mathbf{}', 'mathrm{}',
]

function latexCompletions(ctx: CompletionContext) {
  const env = ctx.matchBefore(/\\begin\{[\w*]*/)
  if (env) {
    const from = env.from + '\\begin{'.length
    return {
      from,
      options: ENVS.map((e) => ({ label: e, type: 'type', apply: (view: EditorView, _c: unknown, a: number, b: number) => {
        const insert = `${e}}\n  \n\\end{${e}}`
        view.dispatch({ changes: { from: a, to: b + (view.state.sliceDoc(b, b + 1) === '}' ? 1 : 0), insert }, selection: { anchor: a + e.length + 4 } })
      } })),
    }
  }
  const word = ctx.matchBefore(/\\[a-zA-Z]*/)
  if (!word || (word.from === word.to && !ctx.explicit)) return null
  return { from: word.from + 1, options: CMDS.map((c) => ({ label: c.replace(/[{[].*$/, ''), detail: c.replace(/^[a-zA-Z]+/, ''), type: 'keyword', apply: c.replace(/\{\}.*$/, '{}').replace(/\[.*\]\{\}$/, '{}') })) }
}

export interface EditorHandle {
  view: EditorView
  open(text: Y.Text, undo: Y.UndoManager, opts?: { readOnly?: boolean; scrollTop?: number; anchor?: number }): void
  close(): void
  reveal(from: number, to?: number): void
  setDiagnostics(d: Array<{ line: number; severity: 'error' | 'warning' | 'info'; message: string }>): void
  setAuthorMarks(m: AuthorMark[]): void
  state(): { scrollTop: number; anchor: number }
}

export function createEditor(parent: HTMLElement, opts: { awareness: Awareness; onCompile: () => void; onCursor?: (line: number, col: number) => void }): EditorHandle {
  const ro = new Compartment()
  const collab = new Compartment()
  const base = (): Extension[] => [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(highlight),
    bracketMatching(),
    closeBrackets(),
    autocompletion({ override: [latexCompletions], icons: false }),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    lintGutter(),
    EditorView.lineWrapping,
    StreamLanguage.define(stex),
    marksField,
    flashField,
    theme,
    keymap.of([
      { key: 'Mod-s', preventDefault: true, run: () => (opts.onCompile(), true) },
      { key: 'Mod-Enter', preventDefault: true, run: () => (opts.onCompile(), true) },
      ...yUndoManagerKeymap,
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...foldKeymap,
      ...completionKeymap,
      indentWithTab,
    ]),
    EditorView.updateListener.of((u) => {
      if (u.selectionSet || u.docChanged) {
        const head = u.state.selection.main.head
        const line = u.state.doc.lineAt(head)
        opts.onCursor?.(line.number, head - line.from + 1)
      }
    }),
  ]
  const view = new EditorView({ parent, state: EditorState.create({ doc: '', extensions: [...base(), ro.of(EditorState.readOnly.of(true)), collab.of([])] }) })

  return {
    view,
    open(text, undo, o = {}) {
      const doc = text.toString()
      const anchor = Math.min(o.anchor ?? 0, doc.length)
      view.setState(
        EditorState.create({
          doc,
          selection: EditorSelection.cursor(anchor),
          extensions: [...base(), ro.of([EditorState.readOnly.of(!!o.readOnly), EditorView.editable.of(!o.readOnly)]), collab.of(yCollab(text, opts.awareness, { undoManager: undo }))],
        }),
      )
      requestAnimationFrame(() => {
        if (o.scrollTop !== undefined) view.scrollDOM.scrollTop = o.scrollTop
      })
    },
    close() {
      view.setState(EditorState.create({ doc: '', extensions: [...base(), ro.of(EditorState.readOnly.of(true)), collab.of([])] }))
    },
    reveal(from, to = from) {
      const len = view.state.doc.length
      const a = Math.max(0, Math.min(len, from))
      const b = Math.max(a, Math.min(len, to))
      const line = view.state.doc.lineAt(a)
      view.dispatch({
        selection: EditorSelection.cursor(a),
        effects: [EditorView.scrollIntoView(a, { y: 'center' }), flashEffect.of({ from: b > a ? a : line.from, to: b > a ? b : line.to })],
      })
      view.focus()
      setTimeout(() => view.dispatch({ effects: flashEffect.of(null) }), 1600)
    },
    setDiagnostics(list) {
      const d: Diagnostic[] = []
      for (const x of list) {
        if (x.line < 1 || x.line > view.state.doc.lines) continue
        const line = view.state.doc.line(x.line)
        d.push({ from: line.from, to: line.to, severity: x.severity, message: x.message })
      }
      view.dispatch(setDiagnostics(view.state, d))
    },
    setAuthorMarks(m) {
      view.dispatch({ effects: setMarks.of(m) })
    },
    state() {
      return { scrollTop: view.scrollDOM.scrollTop, anchor: view.state.selection.main.head }
    },
  }
}
