/**
 * The shared document model for M0: a ProseMirror-compatible Y.XmlFragment
 * (the layout y-prosemirror uses) whose top-level children are blocks
 * (`paragraph`, `heading`) carrying a stable `id` attribute and one Y.XmlText.
 *
 * SuperDoc also binds ProseMirror to Yjs, so the same block/text walk applies
 * once its schema mapping is verified (see docs/spec v0.4, M0).
 */
import * as Y from 'yjs'

export const FRAGMENT = 'prosemirror'
export const OBJECT_CHAR = '￼'

export interface BlockInfo {
  id: string
  type: string
  index: number
  text: string
  hash: string
  level?: number
}

export interface SeedBlock {
  id: string
  type?: 'paragraph' | 'heading'
  level?: number
  text: string
}

export function getFragment(doc: Y.Doc): Y.XmlFragment {
  return doc.getXmlFragment(FRAGMENT)
}

/** Plain text of a Y.XmlText; embeds count as one object character. */
export function textOf(xt: Y.XmlText): string {
  let s = ''
  for (const d of xt.toDelta() as Array<{ insert: unknown }>) {
    s += typeof d.insert === 'string' ? d.insert : OBJECT_CHAR
  }
  return s
}

export function blockText(el: Y.XmlElement): string {
  let s = ''
  for (const child of el.toArray()) {
    if (child instanceof Y.XmlText) s += textOf(child)
    else s += OBJECT_CHAR
  }
  return s
}

/** 53-bit string hash (cyrb53) plus length; used as a content precondition. */
export function textHash(str: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507)
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507)
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0)
  return n.toString(16).padStart(14, '0') + ':' + str.length
}

export function blockId(el: Y.XmlElement): string | null {
  const id = el.getAttribute('id')
  return typeof id === 'string' && id ? id : null
}

export function listBlocks(doc: Y.Doc): BlockInfo[] {
  const out: BlockInfo[] = []
  getFragment(doc)
    .toArray()
    .forEach((el, index) => {
      if (!(el instanceof Y.XmlElement)) return
      const id = blockId(el)
      if (!id) return
      const text = blockText(el)
      const level = el.getAttribute('level') as unknown
      out.push({
        id,
        type: el.nodeName,
        index,
        text,
        hash: textHash(text),
        ...(typeof level === 'number' ? { level } : {}),
      })
    })
  return out
}

export function findBlock(doc: Y.Doc, id: string): { el: Y.XmlElement; index: number } | null {
  const arr = getFragment(doc).toArray()
  for (let i = 0; i < arr.length; i++) {
    const el = arr[i]
    if (el instanceof Y.XmlElement && blockId(el) === id) return { el, index: i }
  }
  return null
}

/** The block's text node, created on demand (must run inside a transaction to create). */
export function blockTextNode(el: Y.XmlElement, create = false): Y.XmlText | null {
  for (const child of el.toArray()) if (child instanceof Y.XmlText) return child
  if (!create) return null
  const xt = new Y.XmlText()
  el.insert(0, [xt])
  return xt
}

export function makeBlock(b: SeedBlock): Y.XmlElement {
  const el = new Y.XmlElement(b.type ?? 'paragraph')
  el.setAttribute('id', b.id)
  if (b.type === 'heading') el.setAttribute('level', (b.level ?? 2) as unknown as string)
  const xt = new Y.XmlText()
  if (b.text) xt.insert(0, b.text)
  el.insert(0, [xt])
  return el
}

export function seedBlocks(doc: Y.Doc, blocks: SeedBlock[]): void {
  const frag = getFragment(doc)
  doc.transact(() => {
    frag.insert(frag.length, blocks.map(makeBlock))
  })
}

let idCounter = 0
/** Short random block id (not security relevant). */
export function newBlockId(): string {
  idCounter = (idCounter + 1) % 1296
  const rnd = Math.floor(Math.random() * 2 ** 40).toString(36)
  return 'b' + rnd + idCounter.toString(36)
}
