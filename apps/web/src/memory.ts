/**
 * What the agent keeps in mind for a person, in all their papers: preferences it learned from
 * what they said and from their notes on rejected proposals, and ones they added themselves.
 */
import { api, ApiError } from './api'
import { esc, icon, modal, toast } from './ui'
import { tr } from './i18n'

interface Memory {
  id: string
  text: string
  source: 'said' | 'learned'
  created_at: string
}

export function memoryDialog() {
  const { root, close } = modal(tr('agent 记住的'), `<div class="mem"><p class="muted">${tr('加载中…')}</p></div>`)
  const box = root.querySelector<HTMLElement>('.mem')!
  let list: Memory[] = []
  const paint = () => {
    box.innerHTML = `
      <p class="muted small">${tr('agent 改你的所有论文时都会照这些来。它从你说的话、拒绝提议时写的意见里学，你也可以自己加。')}</p>
      <ul class="mem-list">${
        list.map((m) => `<li><span class="mem-t">${esc(m.text)}</span>${m.source === 'learned' ? `<span class="chip sm">${tr('学到的')}</span>` : ''}<button type="button" class="btn sm ghost" data-del="${esc(m.id)}" title="${tr('删除')}">${icon('trash')}</button></li>`).join('') ||
        `<li class="muted small">${tr('还没有。')}</li>`
      }</ul>
      <form class="mem-add"><input class="field" name="text" maxlength="300" required placeholder="${tr('例如：不要用破折号；结论写得保守一些')}"><button class="btn sm primary" type="submit">${icon('plus')}${tr('添加')}</button></form>`
  }
  const run = async (p: Promise<{ memories: Memory[] }>) => {
    try {
      list = (await p).memories
      paint()
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
  }
  box.addEventListener('click', (e) => {
    const del = (e.target as HTMLElement).closest<HTMLElement>('[data-del]')
    if (del) run(api(`/v1/me/memory/${encodeURIComponent(del.dataset.del!)}/delete`, {}))
  })
  box.addEventListener('submit', (e) => {
    e.preventDefault()
    const input = box.querySelector<HTMLInputElement>('[name=text]')!
    const text = input.value.trim()
    if (text) run(api('/v1/me/memory', { text }))
  })
  run(api('/v1/me/memory'))
  return { close }
}
