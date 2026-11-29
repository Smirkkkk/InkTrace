/**
 * Where a contract or bid wants a signature, a seal or a date.
 *
 * A spot is a label that names a signature ("甲方（盖章）：", "法定代表人
 * （签字）：", "Signature:") followed by a blank: underscores, \underline
 * {\hspace{..}}, \rule, \hrulefill, or nothing at the end of the line.
 * Signing replaces the blank with \InkSign{<image>}{<caption>} (a seal:
 * \InkStamp{..}{..}, stamped over the line). The caption prints who signed,
 * when, and the evidence record id under the mark; a date blank right
 * after a signature is filled with the signing date.
 */
import type * as Y from 'yjs'
import { entries } from './model'
import { lineOf, maskComments, protectedMask } from './latex'

export type SpotKind = 'sign' | 'seal' | 'date'

export interface SignSpot {
  id: string
  fileId: string
  path: string
  kind: SpotKind
  /** label as written, e.g. "法定代表人或授权代表（签字）" */
  label: string
  labelStart: number
  labelEnd: number
  /** the blank to replace (may be empty: insert at blankStart) */
  blankStart: number
  blankEnd: number
  signed: boolean
  image: string | null
  line: number
  /** the blank sits on the next line, under the label */
  below: boolean
}

// labels in the interface languages (and their usual contract wording)
const SIGN = [
  '签字|签名|签署|亲笔签名|签章|簽字|簽名|簽署|簽章|親筆簽名', // zh
  '署名|記名|サイン|서명', // ja, ko
  'signature|signed\\s+by|signed|sign\\s+here', // en, fr "signature"
  'firma|firmado\\s+por|signé\\s+par|unterschrift|unterzeichnet|assinatura|assinado\\s+por|imza', // es it, fr, de, pt, tr
  'подпись|подписал|توقيع|हस्ताक्षर|tanda\\s+tangan|ditandatangani|chữ\\s+ký|ký\\s+tên|người\\s+ký|ลงนาม|ลายมือชื่อ|ลายเซ็น',
].join('|')
const SEAL = [
  '盖章|公章|印章|单位章|蓋章|單位章|押印|捺印|社印|印鑑|날인|직인|도장',
  'seal|stamp|sello|cachet|sceau|stempel|siegel|timbro|carimbo|печать|ختم|मुहर|đóng\\s+dấu|con\\s+dấu|ตราประทับ|ประทับตรา|mühür|kaşe',
].join('|')
const DATE = [
  '签署日期|签字日期|签订日期|簽署日期|簽字日期|日期|日付|年月日|날짜|일자',
  'date|fecha|datum|data|дата|التاريخ|تاريخ|दिनांक|तारीख|tanggal|ngày|วันที่|tarih',
].join('|')
const LABEL = new RegExp(
  `([^\\n：:&{}\\\\]{0,28}?(?:(${DATE})|(${SIGN})|(${SEAL}))[^\\n：:&{}\\\\]{0,14}?)\\s*[：:]`,
  'giu',
)
// one blank piece; a blank is one or more pieces
const PIECE =
  /^(?:[ \t~]+|\\quad|\\qquad|\\hfill|\\hrulefill|\\dotfill|\\hspace\*?\{[^{}]*\}|\\(?:underline|uline|ul)\{(?:[^{}]|\{[^{}]*\})*\}|\\rule(?:\[[^\]]*\])?\{[^{}]*\}\{[^{}]*\}|\\makebox(?:\[[^\]]*\]){0,2}\{[^{}]*\}|\\_|_+|＿+|\\Ink(?:Signed|Seal|Sign|Stamp|Date)\{[^{}]*\}(?:\{[^{}]*\})?)/

export const SIGNED_MACRO = '\\InkSigned'

function blankAfter(text: string, at: number): number {
  let i = at
  for (let guard = 0; guard < 40; guard++) {
    const m = PIECE.exec(text.slice(i, i + 400))
    if (!m || !m[0].length) break
    i += m[0].length
  }
  // trailing spaces are not part of the blank
  while (i > at && /[ \t~]/.test(text[i - 1])) i--
  return i
}

function hasBlankMark(s: string): boolean {
  return /_|＿|\\(?:underline|uline|ul|rule|hrulefill|dotfill|makebox|InkSigned|InkSeal|InkSign|InkStamp)\b|\\hspace/.test(s)
}

export function findSignSpots(doc: Y.Doc): SignSpot[] {
  const out: SignSpot[] = []
  for (const e of entries(doc)) {
    if (!e.text || !/\.tex$/i.test(e.path)) continue
    const src = e.text.toString()
    const masked = maskComments(src)
    const prot = protectedMask(src)
    const seen = new Map<string, number>()
    LABEL.lastIndex = 0
    for (let m = LABEL.exec(masked); m; m = LABEL.exec(masked)) {
      const raw = m[1]
      const lead = raw.length - raw.trimStart().length
      const labelStart = m.index + lead
      const labelEnd = m.index + m[0].length
      // keyword must be prose, not inside a command or its protected argument
      const kwAt = m.index + raw.search(new RegExp(`${DATE}|${SIGN}|${SEAL}`, 'iu'))
      if (prot[kwAt]) continue
      const kind: SpotKind = m[2] ? 'date' : m[3] ? 'sign' : 'seal'
      let blankStart = labelEnd
      let blankEnd = blankAfter(src, blankStart)
      let below = false
      if (!hasBlankMark(src.slice(blankStart, blankEnd))) {
        // "签字：\\[0.6em]" then the blank on the next line
        const br = /^[ \t]*(?:\\\\(?:\[[^\]]*\])?|\\newline\b|\\par\b)?\s*/.exec(src.slice(labelEnd, labelEnd + 80))
        if (br && (br[0].includes('\n') || /\\\\|newline|par/.test(br[0]))) {
          const s2 = labelEnd + br[0].length
          const e2 = blankAfter(src, s2)
          if (hasBlankMark(src.slice(s2, e2))) {
            blankStart = s2
            blankEnd = e2
            below = true
          }
        }
      }
      const blank = src.slice(blankStart, blankEnd)
      const rest = src.slice(blankEnd, src.indexOf('\n', blankEnd) < 0 ? src.length : src.indexOf('\n', blankEnd)).trim()
      if (!hasBlankMark(blank)) {
        // no drawn blank: a signature may still go at the end of a line ("签字：" then nothing)
        const endsLine = rest === '' || /^(?:\\\\|\\par\b|\\newline\b|&|\\end\{)/.test(rest)
        if (kind === 'date' || !endsLine) continue
        blankEnd = blankStart
      }
      const label = src.slice(labelStart, labelEnd).replace(/[：:]\s*$/, '').trim()
      const n = (seen.get(label) ?? 0) + 1
      seen.set(label, n)
      const img = /\\Ink(?:Signed|Seal|Sign|Stamp)\{([^{}]*)\}/.exec(src.slice(blankStart, blankEnd))
      out.push({
        id: `${e.id}:${label}:${n}`,
        fileId: e.id,
        path: e.path,
        kind,
        label,
        labelStart,
        labelEnd,
        blankStart,
        blankEnd,
        signed: !!img,
        image: img ? img[1] : null,
        line: lineOf(src, labelStart),
        below,
      })
      LABEL.lastIndex = Math.max(LABEL.lastIndex, blankEnd)
    }
  }
  return out
}

/** Preamble lines that make the signing macros work in any document; each is added only if missing. */
export const SIGN_PREAMBLE: Array<{ test: RegExp; line: string }> = [
  { test: /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bgraphicx\b/, line: '\\usepackage{graphicx}% InkTrace: signatures and seals' },
  { test: /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bx?color\b/, line: '\\usepackage{xcolor}' },
  {
    test: /\\(?:provide|new|renew)command\{?\\InkSign\b/,
    // the signature, and under it who signed, when (to the second) and the evidence record id
    line: '\\providecommand{\\InkSign}[2]{\\begin{tabular}[b]{@{}l@{}}\\includegraphics[height=2.4em]{#1}\\\\[-0.45em]{\\fontsize{5.5pt}{6pt}\\selectfont\\color{gray}#2}\\end{tabular}}',
  },
  {
    test: /\\(?:provide|new|renew)command\{?\\InkStamp\b/,
    line: '\\providecommand{\\InkStamp}[2]{\\makebox[3.4cm][l]{\\smash{\\raisebox{-0.5\\height}{\\begin{tabular}{@{}c@{}}\\includegraphics[height=3cm]{#1}\\\\[-0.5em]{\\fontsize{5.5pt}{6pt}\\selectfont\\color{gray}#2}\\end{tabular}}}}}',
  },
  // a date filled in at signing; marked so that undoing the signature can put the blank back
  { test: /\\(?:provide|new|renew)command\{?\\InkDate\b/, line: '\\providecommand{\\InkDate}[1]{#1}' },
  { test: /\\(?:provide|new|renew)command\{?\\InkSigned\b/, line: '\\providecommand{\\InkSigned}[1]{\\raisebox{-0.3\\height}{\\includegraphics[height=2.4em]{#1}}}' },
  {
    test: /\\(?:provide|new|renew)command\{?\\InkSeal\b/,
    // a stamp: about 3 cm, centred on the line, overlapping text like a real seal without moving it
    line: '\\providecommand{\\InkSeal}[1]{\\makebox[3.4cm][l]{\\smash{\\raisebox{-0.42\\height}{\\includegraphics[height=3cm]{#1}}}}}',
  },
]

const BABEL: Record<string, string> = {
  english: 'en', american: 'en-US', british: 'en-GB', USenglish: 'en-US', UKenglish: 'en-GB', french: 'fr', francais: 'fr', german: 'de', ngerman: 'de',
  spanish: 'es', italian: 'it', portuguese: 'pt', brazilian: 'pt-BR', brazil: 'pt-BR', russian: 'ru', arabic: 'ar', hindi: 'hi', indonesian: 'id',
  bahasai: 'id', vietnamese: 'vi', thai: 'th', turkish: 'tr', japanese: 'ja', korean: 'ko', chinese: 'zh',
}

/** The document's language as a BCP 47 tag: its babel/polyglossia setting, else its script. */
export function docLocale(text: string): string {
  const head = text.slice(0, Math.max(0, text.search(/\\begin\s*\{document\}/)) || 20000)
  const poly = /\\setmain(?:language|lang)\s*(?:\[([^\]]*)\])?\s*\{(\w+)\}/.exec(head)
  if (poly) return poly[2] === 'portuguese' && /brazil/.test(poly[1] ?? '') ? 'pt-BR' : BABEL[poly[2]] ?? 'en'
  const babel = /\\usepackage\s*\[([^\]]*)\]\s*\{babel\}/.exec(head)
  if (babel) {
    const main = /main\s*=\s*(\w+)/.exec(babel[1])?.[1] ?? babel[1].split(',').map((s) => s.trim()).filter((s) => BABEL[s]).pop()
    if (main && BABEL[main]) return BABEL[main]
  }
  const body = text.replace(/\\[a-zA-Z@]+/g, ' ')
  if (/[\u3040-\u30ff]/.test(body)) return 'ja'
  if (/[\uac00-\ud7af]/.test(body)) return 'ko'
  if (/[\u4e00-\u9fff]/.test(body)) return /[們這個說為關於與從]/.test(body) ? 'zh-TW' : 'zh-CN'
  if (/[\u0600-\u06ff]/.test(body)) return 'ar'
  if (/[\u0900-\u097f]/.test(body)) return 'hi'
  if (/[\u0e00-\u0e7f]/.test(body)) return 'th'
  if (/[\u0400-\u04ff]/.test(body)) return 'ru'
  return 'en'
}

/**
 * Date text for a signing date, in the document's language and the signing time zone.
 * `locale`: a BCP 47 tag (see docLocale); `true`/`false` mean Chinese/ISO, for older callers.
 */
export function signDate(d: Date, locale: string | boolean, timeZone = 'UTC'): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(d).map((x) => [x.type, x.value]))
  if (locale === false) return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
  if (locale === true || /^(zh|ja)/.test(locale)) return `${p.year}年${p.month}月${p.day}日`
  if (/^ko/.test(locale)) return `${p.year}년 ${p.month}월 ${p.day}일`
  try {
    return new Intl.DateTimeFormat(locale, { timeZone, year: 'numeric', month: 'long', day: 'numeric' }).format(d)
  } catch {
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
  }
}
