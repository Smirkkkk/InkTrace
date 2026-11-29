/**
 * ProseMirror bound to the shared Y.Doc (y-prosemirror), plus two InkTrace
 * plugins: stable block ids, and source decorations derived from Yjs item ids.
 */
import * as Y from 'yjs'
import { Schema, type Node as PMNode } from 'prosemirror-model'
import { EditorState, Plugin, PluginKey, type Transaction } from 'prosemirror-state'
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view'
import { keymap } from 'prosemirror-keymap'
import { baseKeymap, setBlockType, toggleMark } from 'prosemirror-commands'
import { redo, undo, yCursorPlugin, ySyncPlugin, ySyncPluginKey, yUndoPlugin } from 'y-prosemirror'
import type { Awareness } from 'y-protocols/awareness'
import { blockRuns, getFragment, newBlockId } from '@inktrace/document-core'

export const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      group: 'block',
      content: 'text*',
      marks: '_',
      attrs: { id: { default: null } },
      parseDOM: [{ tag: 'p' }],
      toDOM: (n: PMNode) => ['p', { 'data-block': n.attrs.id }, 0],
    },
    heading: {
      group: 'block',
      content: 'text*',
      marks: '_',
      defining: true,
      attrs: { id: { default: null }, level: { default: 2 } },
      parseDOM: [1, 2, 3].map((level) => ({ tag: 'h' + level, attrs: { level } })),
      toDOM: (n: PMNode) => ['h' + n.attrs.level, { 'data-block': n.attrs.id }, 0],
    },
    text: {},
  },
  marks: {
    strong: { parseDOM: [{ tag: 'strong' }, { tag: 'b' }], toDOM: () => ['strong', 0] },
    em: { parseDOM: [{ tag: 'em' }, { tag: 'i' }], toDOM: () => ['em', 0] },
  },
})

export interface SourceStyle {
  cls: string
  color: string
}

export interface EditorHooks {
  ydoc: Y.Doc
  awareness: Awareness
  styleFor(client: number): SourceStyle | null
  showSources(): boolean
  agentTarget(): { blockId: string; label: string } | null
  onSelection(view: EditorView): void
}

/** Give every block a unique id; new blocks (Enter, paste) get a fresh one. */
const blockIds = new Plugin({
  appendTransaction(trs: readonly Transaction[], _old: EditorState, state: EditorState) {
    if (!trs.some((t) => t.docChanged)) return null
    if (trs.some((t) => t.getMeta(ySyncPluginKey)?.isChangeOrigin)) return null
    const seen = new Set<string>()
    let tr: Transaction | null = null
    state.doc.forEach((node, offset) => {
      const id = node.attrs.id as string | null
      if (!id || seen.has(id)) {
        const nid = newBlockId()
        tr = (tr ?? state.tr).setNodeMarkup(offset, undefined, { ...node.attrs, id: nid })
        seen.add(nid)
      } else seen.add(id)
    })
    return tr
  },
})

export const sourceKey = new PluginKey<DecorationSet>('inktrace-sources')

function computeDecorations(doc: PMNode, hooks: EditorHooks): DecorationSet {
  const decos: Decoration[] = []
  const blocks = getFragment(hooks.ydoc).toArray()
  const target = hooks.agentTarget()
  const show = hooks.showSources()
  doc.forEach((node, offset, i) => {
    if (target && node.attrs.id === target.blockId) {
      decos.push(Decoration.node(offset, offset + node.nodeSize, { class: 'agent-target', 'data-agent': target.label }))
    }
    if (!show) return
    const el = blocks[i]
    if (!(el instanceof Y.XmlElement)) return
    const size = node.content.size
    for (const r of blockRuns(el)) {
      const st = hooks.styleFor(r.client)
      if (!st) continue
      const from = offset + 1 + Math.min(r.start, size)
      const to = offset + 1 + Math.min(r.end, size)
      if (to > from) decos.push(Decoration.inline(from, to, { class: 'src ' + st.cls, style: `--src:${st.color}` }))
    }
  })
  return DecorationSet.create(doc, decos)
}

function sourcesPlugin(hooks: EditorHooks) {
  return new Plugin<DecorationSet>({
    key: sourceKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, set) {
        const next = tr.getMeta(sourceKey) as DecorationSet | undefined
        return next ?? set.map(tr.mapping, tr.doc)
      },
    },
    props: {
      decorations: (s) => sourceKey.getState(s),
    },
    view(view) {
      let timer = 0
      let dead = false
      const run = () => {
        timer = 0
        if (dead) return
        view.dispatch(view.state.tr.setMeta(sourceKey, computeDecorations(view.state.doc, hooks)).setMeta('addToHistory', false))
      }
      const schedule = () => {
        if (!timer) timer = window.setTimeout(run, 90)
      }
      hooks.ydoc.on('afterTransaction', schedule)
      schedule()
      ;(view as any).__refreshSources = schedule
      let lastSel = view.state.selection
      return {
        update(v) {
          if (!v.state.selection.eq(lastSel) || v.state.doc !== lastSel.$from.doc) {
            lastSel = v.state.selection
            hooks.onSelection(v)
          }
        },
        destroy() {
          dead = true
          hooks.ydoc.off('afterTransaction', schedule)
          clearTimeout(timer)
        },
      }
    },
  })
}

export function refreshSources(view: EditorView) {
  ;(view as any).__refreshSources?.()
}

export function createEditor(mount: HTMLElement, hooks: EditorHooks): EditorView {
  const fragment = getFragment(hooks.ydoc)
  const state = EditorState.create({
    schema,
    plugins: [
      ySyncPlugin(fragment),
      yCursorPlugin(hooks.awareness),
      yUndoPlugin(),
      keymap({
        'Mod-z': undo,
        'Mod-y': redo,
        'Mod-Shift-z': redo,
        'Mod-b': toggleMark(schema.marks.strong),
        'Mod-i': toggleMark(schema.marks.em),
        'Mod-Alt-0': setBlockType(schema.nodes.paragraph),
        'Mod-Alt-2': setBlockType(schema.nodes.heading, { level: 2 }),
      }),
      keymap(baseKeymap),
      blockIds,
      sourcesPlugin(hooks),
    ],
  })
  return new EditorView(mount, { state })
}

export const commands = {
  bold: toggleMark(schema.marks.strong),
  italic: toggleMark(schema.marks.em),
  paragraph: setBlockType(schema.nodes.paragraph),
  heading: setBlockType(schema.nodes.heading, { level: 2 }),
  undo,
  redo,
}
