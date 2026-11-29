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

describe('chat intents in every interface language', () => {
  it.each([
    ['把「方法」替換為「分析框架」', '方法', '分析框架'],
    ['Replace “method” with “framework”', 'method', 'framework'],
    ['Reemplaza «método» por «marco»', 'método', 'marco'],
    ['Remplacez « méthode » par « cadre »', 'méthode', 'cadre'],
    ['Ersetze „Methode“ durch „Rahmen“', 'Methode', 'Rahmen'],
    ['„Methode“ durch „Rahmen“ ersetzen', 'Methode', 'Rahmen'],
    ['Sostituisci «metodo» con «quadro»', 'metodo', 'quadro'],
    ['Substitua “método” por “modelo”', 'método', 'modelo'],
    ['Замени «метод» на «схему»', 'метод', 'схему'],
    ['「手法」を「枠組み」に置き換えて', '手法', '枠組み'],
    ['‘방법’을 ‘프레임워크’로 바꿔 줘', '방법', '프레임워크'],
    ['استبدل “طريقة” بـ “إطار”', 'طريقة', 'إطار'],
    ['“विधि” को “ढांचा” से बदलें', 'विधि', 'ढांचा'],
    ['Ganti “metode” dengan “kerangka”', 'metode', 'kerangka'],
    ['Thay “phương pháp” bằng “khung”', 'phương pháp', 'khung'],
    ['เปลี่ยน “วิธี” เป็น “กรอบ”', 'วิธี', 'กรอบ'],
    ['“yöntem”i “çerçeve” ile değiştir', 'yöntem', 'çerçeve'],
  ])('%s', (text, find, replace) => {
    expect(parseIntent(text)).toEqual({ kind: 'replace_term', find, replace })
  })
  it.each(['Stop', 'Detener', 'Arrêtez', 'Stoppen', 'Ferma', 'Parar', 'Остановить', '止めて', '중지', 'توقف', 'रोकें', 'Hentikan', 'Dừng lại', 'หยุด', 'Durdur', '暫停'])('stop: %s', (t) => {
    expect(parseIntent(t).kind).toBe('stop')
  })
  it.each(['Undo', 'Deshacer', 'Annuler', 'Rückgängig machen', 'Annulla', 'Desfazer', 'Отменить', '元に戻す', '되돌리기', 'تراجع', 'वापस लें', 'Urungkan', 'Hoàn tác', 'ย้อนกลับ', 'Geri al', '還原'])('revert: %s', (t) => {
    expect(parseIntent(t).kind).toBe('revert')
  })
  it('does not read ordinary words as commands', () => {
    expect(parseIntent('para la sección dos, ¿qué opinas?').kind).toBe('help')
    expect(parseIntent('durum nedir').kind).toBe('help')
    expect(parseIntent('Stopwatch results look odd').kind).toBe('help')
    expect(parseIntent('Bitte unterschreiben Sie den Vertrag').kind).toBe('sign')
  })
})
