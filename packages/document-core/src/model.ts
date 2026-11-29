/**
 * Read-only view of a SuperDoc v2 room (the "typed" content model).
 *
 * Layout verified against superdoc 2.36 / @superdoc/sdk 2.33 (see docs/notes/superdoc-room.md):
 *
 *   content: Y.Map
 *     "<docId>::story::main:word_document.xml": Y.Map
 *        blocks: Y.Array<Y.Map>       one map per paragraph (table-cell paragraphs included)
 *          blockId: "00000003"         stable node id (also the Document API nodeId)
 *          blockKind: "paragraph"
 *          styleRef: "Heading1"
 *          text: Y.Text                visible text; run formatting as format attributes
 *        order: Y.Map<blockId, index>
 *     "<docId>::styles::word_styles.xml": Y.Map  records.styles.<styleId>.name
 *
 * All writes go through the SuperDoc runtime (browser editor or SDK) so its
 * own invariants stay intact; InkTrace only reads this structure.
 */
import * as Y from 'yjs'

export const OBJECT_CHAR = '￼'

export interface BlockInfo {
  id: string
  kind: string
  style: string | null
  index: number
  text: string
  hash: string
}

export interface OutlineItem {
  id: string
  level: number
  text: string
}

function contentMap(doc: Y.Doc): Y.Map<any> {
  return doc.getMap('content')
}

export function mainStory(doc: Y.Doc): Y.Map<any> | null {
  for (const [key, value] of contentMap(doc)) {
    if (key.includes('::story::main:') && value instanceof Y.Map) return value
  }
  return null
}

export function storyBlocks(doc: Y.Doc): Y.Map<any>[] {
  const story = mainStory(doc)
  const blocks = story?.get('blocks')
  if (!(blocks instanceof Y.Array)) return []
  return blocks.toArray().filter((b): b is Y.Map<any> => b instanceof Y.Map)
}

export function blockTextType(block: Y.Map<any>): Y.Text | null {
  const t = block.get('text')
  return t instanceof Y.Text ? t : null
}

export function blockIdOf(block: Y.Map<any>): string {
  return String(block.get('blockId') ?? '')
}

/** 53-bit string hash (cyrb53) plus length; a content precondition and change detector. */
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

export function textOf(t: Y.Text | null): string {
  if (!t) return ''
  let s = ''
  for (const d of t.toDelta() as Array<{ insert: unknown }>) s += typeof d.insert === 'string' ? d.insert : OBJECT_CHAR
  return s
}

export function listBlocks(doc: Y.Doc): BlockInfo[] {
  return storyBlocks(doc).map((b, index) => {
    const text = textOf(blockTextType(b))
    const style = b.get('styleRef')
    return {
      id: blockIdOf(b),
      kind: String(b.get('blockKind') ?? 'paragraph'),
      style: typeof style === 'string' ? style : null,
      index,
      text,
      hash: textHash(text),
    }
  })
}

export function findBlock(doc: Y.Doc, id: string): { block: Y.Map<any>; index: number } | null {
  const all = storyBlocks(doc)
  for (let i = 0; i < all.length; i++) if (blockIdOf(all[i]) === id) return { block: all[i], index: i }
  return null
}

/** styleId -> display name, from the styles shard ("heading 1", "Title", ...). */
export function styleNames(doc: Y.Doc): Map<string, string> {
  const out = new Map<string, string>()
  for (const [key, value] of contentMap(doc)) {
    if (!key.includes('::styles::') || !(value instanceof Y.Map)) continue
    const styles = value.get('records')?.get?.('styles')
    if (!(styles instanceof Y.Map)) continue
    for (const [id, rec] of styles) {
      const name = rec instanceof Y.Map ? rec.get('name') : null
      if (typeof name === 'string') out.set(id, name)
    }
  }
  return out
}

/** Heading level from a style: Title -> 0, "heading N" -> N; null for body text. */
export function headingLevel(styleId: string | null, names: Map<string, string>): number | null {
  if (!styleId) return null
  const name = (names.get(styleId) ?? styleId).toLowerCase().replace(/\s+/g, ' ')
  if (name === 'title' || name === '标题') return 0
  const m = /^(?:heading|标题) ?(\d)$/.exec(name)
  return m ? Number(m[1]) : null
}

export function outline(doc: Y.Doc): OutlineItem[] {
  const names = styleNames(doc)
  const out: OutlineItem[] = []
  for (const b of listBlocks(doc)) {
    const level = headingLevel(b.style, names)
    if (level !== null && b.text.trim()) out.push({ id: b.id, level, text: b.text.trim() })
  }
  return out
}

/** The block (paragraph map) that contains a Yjs type, if any. */
export function enclosingBlock(type: unknown): Y.Map<any> | null {
  let cur: any = type
  for (let guard = 0; cur && guard < 64; guard++) {
    if (cur instanceof Y.Map && cur.get('blockId') !== undefined && cur.get('blockKind') !== undefined) return cur
    cur = cur._item ? cur._item.parent : null
  }
  return null
}
