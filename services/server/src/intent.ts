/**
 * What a chat message asks the agent to do. A rule-based reader for now:
 * the agent has no language model yet, so it understands find-and-replace,
 * stop and revert, and says so for anything else. A model-backed planner
 * will replace this behind the same shape.
 */
export type Intent =
  | { kind: 'replace_term'; find: string; replace: string }
  | { kind: 'stop' }
  | { kind: 'revert' }
  | { kind: 'sign' }
  | { kind: 'help' }

const QUOTES = /^[\s“”"'‘’「」『』《》`]+|[\s“”"'‘’「」『』《》`]+$/g
const clean = (s: string) => s.replace(QUOTES, '').trim()
const END = /[\s。．.!！？?；;]*$/

const REPLACE: RegExp[] = [
  // 把“方法”替换为“分析框架” / 将方法都改成分析框架 / 帮我把 A 换成 B
  /^(?:请|麻烦|帮我|帮忙)?\s*(?:你)?\s*(?:把|将)\s*(.+?)\s*(?:全部|都|统一|一律|全都)?\s*(?:替换|改|换|修改|改写)\s*(?:为|成|作)\s*(.+)$/,
  // 替换 A 为 B / 用 B 替换 A
  /^(?:请|帮我)?\s*替换\s*(.+?)\s*(?:为|成)\s*(.+)$/,
  /^(?:请|帮我)?\s*用\s*(.+?)\s*替换\s*(.+)$/,
  // A -> B / A → B
  /^(.+?)\s*(?:->|→|=>|⟶)\s*(.+)$/,
  // replace A with B / change A to B
  /^(?:please\s+)?(?:replace|change|rename|swap)\s+(.+?)\s+(?:with|to|into|by)\s+(.+)$/i,
]

export function parseIntent(input: string): Intent {
  const text = input.trim().replace(END, '')
  if (/^(?:停|停止|停下|暂停|别改了|stop|cancel|halt)/i.test(text)) return { kind: 'stop' }
  if (/^(?:撤回|撤销|还原|回滚|undo|revert|roll ?back)/i.test(text)) return { kind: 'revert' }
  if (/(?:签字|签名|签署|盖章|用印|sign|seal)/i.test(text) && !/替换|改成|换成|->|→/.test(text)) return { kind: 'sign' }
  for (let i = 0; i < REPLACE.length; i++) {
    const m = REPLACE[i].exec(text)
    if (!m) continue
    // "用 B 替换 A" names the replacement first
    const [find, replace] = i === 2 ? [m[2], m[1]] : [m[1], m[2]]
    const f = clean(find)
    const r = clean(replace)
    if (f && f !== r) return { kind: 'replace_term', find: f, replace: r }
  }
  return { kind: 'help' }
}
