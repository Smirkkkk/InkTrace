/**
 * Voice input for a text box, with the browser's own speech recognition (Chrome, Edge,
 * Safari). The browser sends the sound to its maker's speech service; InkTrace never
 * receives it. Not offered where the browser has none (Firefox), nor in a desktop app that
 * does not say it may use the microphone: the Mac app does from 0.1.5 (macOS would stop an
 * older one), Windows and Linux do not.
 */
import { desktop } from './desktop'
import { lang, tr } from './i18n'

interface Alternative { transcript: string }
interface Result { isFinal: boolean; length: number; [i: number]: Alternative }
interface Recognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  start(): void
  stop(): void
  abort(): void
  onresult: ((e: { results: { length: number; [i: number]: Result } }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
}
type Ctor = new () => Recognition
const w = window as unknown as { SpeechRecognition?: Ctor; webkitSpeechRecognition?: Ctor; __INKTRACE_APP__?: { mic?: boolean } }
const Speech = w.SpeechRecognition ?? w.webkitSpeechRecognition

export const voiceSupported = !!Speech && (!desktop || w.__INKTRACE_APP__?.mic === true)

/** The interface language, with the region this browser prefers for it (en → en-GB in Britain). */
function speechLang(): string {
  if (lang.includes('-')) return lang
  const mine = (navigator.languages?.length ? navigator.languages : [navigator.language]).find((l) => l.split('-')[0] === lang)
  return mine ?? lang
}

/** What a recognition error means for the person, or '' when there is nothing to say. */
function errorText(code: string): string {
  if (code === 'aborted') return ''
  if (code === 'not-allowed' || code === 'service-not-allowed') return tr('没有麦克风权限：请在浏览器地址栏旁允许使用麦克风')
  if (code === 'audio-capture') return tr('找不到麦克风')
  if (code === 'network') return tr('连不上浏览器的语音服务')
  if (code === 'no-speech') return tr('没有听到声音')
  return tr('语音输入出错：{0}', code)
}

export interface Dictation {
  /** stop listening; what was already said still arrives */
  stop(): void
  /** stop and drop what has not arrived yet */
  abort(): void
}

/**
 * Listens and writes what is heard into `ta` where the caret is (replacing a selection),
 * words still being recognized shown as they come. Typing in the box stops it.
 * `end` is called once, with what went wrong if anything did.
 */
export function dictate(ta: HTMLTextAreaElement, on: { change(): void; end(error: string): void }): Dictation {
  const rec = new Speech!()
  rec.lang = speechLang()
  rec.continuous = true
  rec.interimResults = true
  const at = ta.selectionStart ?? ta.value.length
  const before = ta.value.slice(0, at)
  const after = ta.value.slice(ta.selectionEnd ?? at)
  // languages written with spaces between words get one before what is said
  const gap = before && !/\s$/.test(before) && !/^(zh|ja|th)/.test(rec.lang) ? ' ' : ''
  let error = ''
  let ended = false

  rec.onresult = (e) => {
    let heard = ''
    for (let i = 0; i < e.results.length; i++) heard += e.results[i][0].transcript
    heard = heard.replace(/^\s+/, '')
    const head = before + (heard ? gap + heard : '')
    ta.value = head + after
    ta.setSelectionRange(head.length, head.length)
    on.change()
  }
  rec.onerror = (e) => (error = errorText(e.error))
  rec.onend = () => {
    if (ended) return
    ended = true
    ta.removeEventListener('input', typed)
    on.end(error)
  }
  // the person typed: their text wins, and later results would overwrite it
  const typed = () => rec.abort()
  ta.addEventListener('input', typed)
  rec.start()
  return { stop: () => rec.stop(), abort: () => rec.abort() }
}

export const voiceTitle = () => tr('语音输入（浏览器自带的识别：声音由浏览器发给它的语音服务，例如 Chrome 发给 Google）')
export const voiceStopTitle = () => tr('停止语音输入')
