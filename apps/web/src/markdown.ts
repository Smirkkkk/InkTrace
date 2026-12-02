/**
 * The agent's replies in the chat: the part of Markdown that models write in a
 * short note. Everything is escaped first, so nothing in a reply becomes HTML
 * of its own; then paragraphs, lists, fenced code, `code`, **bold** and *italic*
 * are marked up. Links, images, tables and HTML stay as text. `_` is left alone:
 * replies quote LaTeX and file names, where it is not emphasis.
 */
import { esc } from './ui'

/** One line of text: `code` first (its content is never emphasis), then **bold** and *italic*. */
function inline(text: string): string {
  const codes: string[] = []
  let s = text.replace(/\u0000/g, '').replace(/`([^`\n]+)`/g, (_, c: string) => `\u0000${codes.push(`<code>${esc(c)}</code>`) - 1}\u0000`)
  s = esc(s)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, '$1<em>$2</em>')
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codes[Number(i)] ?? '')
}

const BULLET = /^\s*[-*+•–]\s+(.*)$/
const NUMBER = /^\s*(\d{1,3})[.)]\s+(.*)$/
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/
const FENCE = /^\s*(```|~~~)/

export function renderMarkdown(src: string): string {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let para: string[] = []
  let list: { tag: 'ul' | 'ol'; start: number; items: string[] } | null = null
  const endPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`)
    para = []
  }
  const endList = () => {
    if (list) out.push(`<${list.tag}${list.tag === 'ol' && list.start !== 1 ? ` start="${list.start}"` : ''}>${list.items.map((x) => `<li>${x}</li>`).join('')}</${list.tag}>`)
    list = null
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = FENCE.exec(line)
    if (fence) {
      endPara()
      endList()
      const body: string[] = []
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) body.push(lines[i])
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`)
      continue
    }
    if (!line.trim()) {
      endPara()
      endList()
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      endPara()
      endList()
      out.push(`<p><strong>${inline(heading[1])}</strong></p>`)
      continue
    }
    const bullet = BULLET.exec(line)
    const number = bullet ? null : NUMBER.exec(line)
    if (bullet || number) {
      endPara()
      const tag = bullet ? 'ul' : 'ol'
      if (!list || list.tag !== tag) {
        endList()
        list = { tag, start: number ? Number(number[1]) : 1, items: [] }
      }
      list.items.push(inline(bullet ? bullet[1] : number![2]))
      continue
    }
    // an indented line goes on with the item above it
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += `<br>${inline(line.trim())}`
      continue
    }
    endList()
    para.push(line)
  }
  endPara()
  endList()
  return out.join('')
}
