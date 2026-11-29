import { describe, expect, it } from 'vitest'
import { parseIntent } from '../src/intent'

describe('chat intents', () => {
  it.each([
    ['把“方法”替换为“分析框架”', '方法', '分析框架'],
    ['请把方法都改成分析框架。', '方法', '分析框架'],
    ['将 agent 换成 智能体', 'agent', '智能体'],
    ['帮我把「我们」全部替换成「本文」！', '我们', '本文'],
    ['替换 方法 为 框架', '方法', '框架'],
    ['用 框架 替换 方法', '方法', '框架'],
    ['agent → 智能体', 'agent', '智能体'],
    ['method -> framework', 'method', 'framework'],
    ['replace "method" with "framework".', 'method', 'framework'],
  ])('reads a replacement: %s', (text, find, replace) => {
    expect(parseIntent(text)).toEqual({ kind: 'replace_term', find, replace })
  })

  it('reads stop and revert', () => {
    for (const t of ['停止', '停下来', 'stop', '别改了']) expect(parseIntent(t).kind).toBe('stop')
    for (const t of ['撤回', '撤销上一个任务', 'undo', '还原']) expect(parseIntent(t).kind).toBe('revert')
  })

  it('falls back to help for anything else, including a no-op replacement', () => {
    expect(parseIntent('帮我润色一下摘要').kind).toBe('help')
    expect(parseIntent('把方法替换为方法').kind).toBe('help')
  })
})
