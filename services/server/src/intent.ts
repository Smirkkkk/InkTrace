/**
 * What a chat message asks the agent to do. A rule-based reader for now:
 * the agent has no language model yet, so it understands find-and-replace,
 * stop and revert (in every interface language), and says so for anything
 * else. A model-backed planner will replace this behind the same shape.
 * The chat buttons send `command` directly, so they never depend on wording.
 *
 * @i18n-keywords: the words below are what people type, not interface text.
 */
export type Intent =
  | { kind: 'replace_term'; find: string; replace: string }
  | { kind: 'stop' }
  | { kind: 'revert' }
  | { kind: 'sign' }
  | { kind: 'help' }

const QUOTES = /^[\s“”"'‘’「」『』《》〈〉«»‹›„‚`]+|[\s“”"'‘’「」『』《》〈〉«»‹›„‚`]+$/g
const clean = (s: string) => s.replace(QUOTES, '').trim()
const END = /[\s。．.!！？?；;،؟।]*$/

// Words that start a "stop" or "revert" message. Scripts without spaces match as a prefix;
// the others need a word boundary after the word ("dur" must not match "durum").
const STOP_PREFIX = ['停止', '停下', '暂停', '暫停', '别改了', '別改了', '停', '止めて', '中止', 'ストップ', '중지', '멈춰', '그만', '정지', 'หยุด']
const STOP_WORDS = ['stop', 'cancel', 'halt', 'abort', 'detener', 'detente', 'parar', 'arrête', 'arrêter', 'arrêtez', 'stopp', 'stoppen', 'anhalten', 'abbrechen', 'ferma', 'fermati', 'interrompi', 'стоп', 'остановить', 'остановись', 'остановитесь', 'хватит', 'прекрати', 'توقف', 'أوقف', 'إيقاف', 'रुको', 'रोकें', 'रोको', 'berhenti', 'hentikan', 'dừng', 'ngừng', 'dur', 'durdur', 'durun']
const REVERT_PREFIX = ['撤回', '撤销', '撤銷', '还原', '還原', '回滚', '復原', '元に戻', '取り消', '戻して', '되돌리', '되돌려', '원래대로', 'ย้อนกลับ', 'เลิกทำ']
const REVERT_WORDS = ['undo', 'revert', 'roll back', 'rollback', 'deshacer', 'revertir', 'annuler', 'défaire', 'rückgängig', 'zurücksetzen', 'annulla', 'ripristina', 'desfazer', 'reverter', 'отменить', 'отмени', 'откатить', 'откати', 'верни', 'تراجع', 'استرجاع', 'إلغاء', 'वापस', 'पूर्ववत', 'urungkan', 'batalkan', 'kembalikan', 'hoàn tác', 'hoàn lại', 'khôi phục', 'geri al', 'geri dön']
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const starts = (prefix: string[], words: string[]) =>
  new RegExp(`^(?:${prefix.map(esc).join('|')}|(?:${words.map(esc).join('|')})(?![\\p{L}\\p{M}]))`, 'iu')
const STOP = starts(STOP_PREFIX, STOP_WORDS)
const REVERT = starts(REVERT_PREFIX, REVERT_WORDS)
const SIGN = /签字|簽字|签名|簽名|签署|簽署|盖章|蓋章|用印|\bsign\b|\bseal\b|署名|押印|서명|날인|firma|signer|unterschreib|stempel|assinar|подпис|печать|توقيع|ختم|हस्ताक्षर|मुहर|tanda\s*tangan|\bký\b|ลงนาม|imzala|mühürle/iu

type Rule = { re: RegExp; swap?: boolean }
const REPLACE: Rule[] = [
  // A -> B / A → B (what the chat buttons send)
  { re: /^(.+?)\s*(?:->|→|=>|⟶|⇒)\s*(.+)$/ },
  // 把“方法”替换为“分析框架” / 将方法都改成分析框架 / 帮我把 A 换成 B (also Traditional)
  { re: /^(?:请|請|麻烦|麻煩|帮我|幫我|帮忙|幫忙)?\s*(?:你)?\s*(?:把|将|將)\s*(.+?)\s*(?:全部|都|统一|統一|一律|全都)?\s*(?:替换|替換|改|换|換|修改|改写|改寫)\s*(?:为|為|成|作)\s*(.+)$/ },
  { re: /^(?:请|請|帮我|幫我)?\s*(?:替换|替換)\s*(.+?)\s*(?:为|為|成)\s*(.+)$/ },
  { re: /^(?:请|請|帮我|幫我)?\s*用\s*(.+?)\s*(?:替换|替換)\s*(.+)$/, swap: true },
  // en: replace A with B / change A to B
  { re: /^(?:please\s+)?(?:replace|change|rename|swap)\s+(.+?)\s+(?:with|to|into|by)\s+(.+)$/i },
  // es / it / pt / fr: reemplaza A por B, sostituisci A con B, substitua A por B, remplace A par B
  { re: /^(?:por\s+favor,?\s+)?(?:reemplaza|reemplazar|sustituye|sustituir|cambia|cambiar|sostituisci|sostituire|cambia|cambiare|substitua|substituir|substitui|troque|trocar|mude|mudar|remplace|remplacez|remplacer|change|changez|changer)\s+(.+?)\s+(?:por|con|para|par|en|in|a|à)\s+(.+)$/i },
  // de: ersetze A durch B / ändere A in B / A durch B ersetzen
  { re: /^(?:bitte\s+)?(?:ersetze|ersetzen\s+sie|ändere|ändern\s+sie)\s+(.+?)\s+(?:durch|mit|in|zu)\s+(.+)$/i },
  { re: /^(.+?)\s+durch\s+(.+?)\s+ersetzen$/i },
  // ru: замени A на B
  { re: /^(?:пожалуйста,?\s+)?(?:замени|заменить|замените|поменяй|поменять|измени)\s+(.+?)\s+на\s+(.+)$/i },
  // ja: 「A」を「B」に置き換えて / A を B に変更
  { re: /^(.+?)\s*を\s*(.+?)\s*に\s*(?:置き換え|置換|変更|変え|書き換え|直)/ },
  // ko: A을/를 B(으)로 바꿔 줘
  { re: /^(.+?)\s*(?:을|를)\s*(.+?)\s*(?:으로|로)\s*(?:바꿔|바꾸|변경|교체|대체|수정)/ },
  // ar: استبدل A بـ B / غيّر A إلى B
  { re: /^(?:استبدل|استبدال|غيّر|غير|بدّل|بدل)\s+(.+?)\s+(?:بـ\s*|ب\s+|إلى\s+|الى\s+)(.+)$/ },
  // hi: A को B से बदलें
  { re: /^(.+?)\s+को\s+(.+?)\s+(?:से|में)\s+(?:बदल|बदलें|बदलो|बदलिए)/ },
  // id: ganti A dengan B / ubah A menjadi B
  { re: /^(?:tolong\s+)?(?:ganti|gantikan|ubah)\s+(.+?)\s+(?:dengan|menjadi|jadi|ke)\s+(.+)$/i },
  // vi: thay A bằng B / đổi A thành B
  { re: /^(?:hãy\s+)?(?:thay(?:\s+thế)?|đổi)\s+(.+?)\s+(?:bằng|thành|sang)\s+(.+)$/i },
  // th: เปลี่ยน A เป็น B / แทนที่ A ด้วย B
  { re: /^(?:เปลี่ยน|แทนที่)\s*(.+?)\s*(?:เป็น|ด้วย)\s*(.+)$/ },
  // tr: A'yı B ile değiştir
  { re: /^(.+?)(?:['’]?(?:y?[ıiuü]|n[ıiuü]))?\s+(.+?)\s+(?:ile|olarak)\s+değiştir/i },
]

/** The whole message asks what the agent can do (any interface language). */
const HELP = /^(?:help|\?|？|帮助|帮忙|說明|帮助一下|怎么用|怎麼用|你能做什么|你能做什麼|使い方|ヘルプ|도움말|도움|ayuda|aide|hilfe|aiuto|ajuda|помощь|справка|مساعدة|मदद|bantuan|trợ giúp|ช่วยเหลือ|yardım)$/i
export const asksForHelp = (input: string) => HELP.test(input.trim()) || HELP.test(input.trim().replace(END, ''))

export function parseIntent(input: string): Intent {
  const text = input.trim().replace(END, '')
  if (STOP.test(text)) return { kind: 'stop' }
  if (REVERT.test(text)) return { kind: 'revert' }
  for (const { re, swap } of REPLACE) {
    const m = re.exec(text)
    if (!m) continue
    // "用 B 替换 A" names the replacement first
    const [find, replace] = swap ? [m[2], m[1]] : [m[1], m[2]]
    const f = clean(find)
    const r = clean(replace)
    if (f && r && f !== r) return { kind: 'replace_term', find: f, replace: r }
  }
  if (SIGN.test(text)) return { kind: 'sign' }
  return { kind: 'help' }
}
