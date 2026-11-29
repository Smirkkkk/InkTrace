#!/usr/bin/env python3
"""Redline (tracked-changes style) HTML for two Markdown versions of a spec.

Usage: python3 redline.py OLD.md NEW.md OUT.html

Paragraphs and headings are compared token by token (each CJK character is a
token), tables cell by cell, code blocks line by line. Deleted text is struck
through, inserted text underlined, both in red, with a change bar in the margin.
"""
import difflib
import html
import re
import sys

# ---------------------------------------------------------------- parsing
SPECIAL = re.compile(r'^(#{1,6}\s|```|\||\d+\.\s|[-*]\s)')


def split_row(line):
    s = line.strip()
    if s.startswith('|'):
        s = s[1:]
    if s.endswith('|'):
        s = s[:-1]
    return [c.strip() for c in s.split('|')]


def parse(text):
    L = text.split('\n')
    i, out = 0, []
    while i < len(L):
        line = L[i]
        if not line.strip():
            i += 1
            continue
        if line.startswith('```'):
            lang, body = line[3:].strip(), []
            i += 1
            while i < len(L) and not L[i].startswith('```'):
                body.append(L[i])
                i += 1
            i += 1
            out.append({'t': 'code', 'lang': lang, 'lines': body})
            continue
        m = re.match(r'^(#{1,6})\s+(.*)$', line)
        if m:
            out.append({'t': 'h', 'lv': len(m.group(1)), 'text': m.group(2)})
            i += 1
            continue
        if line.startswith('|'):
            rows = []
            while i < len(L) and L[i].startswith('|'):
                rows.append(L[i])
                i += 1
            out.append({'t': 'table', 'head': split_row(rows[0]),
                        'rows': [split_row(r) for r in rows[2:]]})
            continue
        m = re.match(r'^(\d+)\.\s+(.*)$', line)
        if m:
            out.append({'t': 'ol', 'num': m.group(1), 'text': m.group(2)})
            i += 1
            continue
        m = re.match(r'^[-*]\s+(.*)$', line)
        if m:
            out.append({'t': 'ul', 'text': m.group(1)})
            i += 1
            continue
        para = [line]
        i += 1
        while i < len(L) and L[i].strip() and not SPECIAL.match(L[i]):
            para.append(L[i])
            i += 1
        out.append({'t': 'p', 'text': ' '.join(para)})
    return out


# ---------------------------------------------------------------- inline
def esc(s):
    return html.escape(s, quote=False)


INL = re.compile(r'`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)')


def inline(s):
    out, pos = [], 0
    for m in INL.finditer(s):
        out.append(esc(s[pos:m.start()]))
        if m.group(1) is not None:
            out.append('<code>' + esc(m.group(1)) + '</code>')
        elif m.group(2) is not None:
            out.append('<strong>' + inline(m.group(2)) + '</strong>')
        else:
            out.append('<a href="' + html.escape(m.group(4), quote=True)
                       + '" target="_blank" rel="noopener">' + inline(m.group(3)) + '</a>')
        pos = m.end()
    out.append(esc(s[pos:]))
    return ''.join(out)


def plain(s):
    return re.sub(r'<[^>]+>', '', html.unescape(inline(s)))


# ---------------------------------------------------------------- token diff
TOK = re.compile(r'<[^>]+>|&[#\w]+;|[A-Za-z0-9_]+|\s+|.', re.S)


def toks(h):
    return TOK.findall(h)


def tlen(ts):
    n = 0
    for t in ts:
        if t[0] == '<' or t.isspace():
            continue
        n += 1 if (t[0] == '&' and t.endswith(';')) else len(t)
    return n


def wrap(ts, kind):
    """Mark text runs; keep tags only on the inserted side so the output
    always carries exactly the new version's (balanced) tag sequence."""
    out, run = [], []

    def flush():
        if run:
            txt = ''.join(run)
            if txt.strip():
                out.append('<%s>%s</%s>' % (kind, txt, kind))
            elif kind == 'ins':
                out.append(txt)
            run.clear()
    for t in ts:
        if t[0] == '<':
            flush()
            if kind == 'ins':
                out.append(t)
        else:
            run.append(t)
    flush()
    return ''.join(out)


def cleanup(ops):
    """Fold tiny equal islands between changes into the change (less chop)."""
    for _ in range(2):
        for k in range(1, len(ops) - 1):
            tag, a, _b = ops[k]
            if tag == 'equal' and ops[k - 1][0] != 'equal' and ops[k + 1][0] != 'equal' and tlen(a) <= 3:
                ops[k] = ['replace', list(a), list(a)]
        merged = []
        for op in ops:
            if merged and op[0] != 'equal' and merged[-1][0] != 'equal':
                merged[-1] = ['replace', merged[-1][1] + op[1], merged[-1][2] + op[2]]
            else:
                merged.append([op[0], list(op[1]), list(op[2])])
        ops = merged
    return ops


def diff_inline(a_h, b_h):
    a, b = toks(a_h), toks(b_h)
    sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
    if sm.ratio() < 0.3:
        ops = [['replace', a, b]]
    else:
        ops = cleanup([[t, a[i1:i2], b[j1:j2]] for t, i1, i2, j1, j2 in sm.get_opcodes()])
    out, st = [], [0, 0, 0]
    for tag, at, bt in ops:
        if tag == 'equal':
            out.append(''.join(at))
            st[0] += tlen(at)
        else:
            if at:
                out.append(wrap(at, 'del'))
                st[2] += tlen(at)
            if bt:
                out.append(wrap(bt, 'ins'))
                st[1] += tlen(bt)
    return ''.join(out), st


def add(st, s):
    for k in range(3):
        st[k] += s[k]


# ---------------------------------------------------------------- pairing
def btext(b):
    if b['t'] == 'table':
        return ' '.join(b['head']) + ' ' + ' '.join(' '.join(r) for r in b['rows'])
    if b['t'] == 'code':
        return '\n'.join(b['lines'])
    return b.get('text', '')


def kind(b):
    return 'txt' if b['t'] in ('p', 'ol', 'ul') else b['t']


def sim(x, y):
    sm = difflib.SequenceMatcher(None, x, y, autojunk=False)
    if sm.real_quick_ratio() < 0.3 or sm.quick_ratio() < 0.3:
        return 0.0
    return sm.ratio()


def pair(olds, news, key, thresh):
    """Greedy in-order pairing of similar items inside a replaced range."""
    res, j0, used = [], 0, []
    for i, o in enumerate(olds):
        best, br = None, 0.0
        for j in range(j0, len(news)):
            if key(o) is None or key(news[j]) is None:
                continue
            if key(o)[0] != key(news[j])[0]:
                continue
            r = sim(key(o)[1], key(news[j])[1])
            if r > br:
                best, br = j, r
        if best is not None and br >= thresh:
            used.append((i, best))
            j0 = best + 1
    i = j = 0
    for pi, pj in used:
        res += [('del', olds[k], None) for k in range(i, pi)]
        res += [('ins', None, news[k]) for k in range(j, pj)]
        res.append(('mod', olds[pi], news[pj]))
        i, j = pi + 1, pj + 1
    res += [('del', olds[k], None) for k in range(i, len(olds))]
    res += [('ins', None, news[k]) for k in range(j, len(news))]
    return res


def align(A, B, keyf, pairkey, thresh):
    sm = difflib.SequenceMatcher(None, [keyf(x) for x in A], [keyf(x) for x in B], autojunk=False)
    items = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == 'equal':
            items += [('same', A[i], B[j]) for i, j in zip(range(i1, i2), range(j1, j2))]
        elif tag == 'delete':
            items += [('del', A[i], None) for i in range(i1, i2)]
        elif tag == 'insert':
            items += [('ins', None, B[j]) for j in range(j1, j2)]
        else:
            items += pair(A[i1:i2], B[j1:j2], pairkey, thresh)
    return items


def bkey(b):
    if b['t'] == 'h':
        return 'h%d:%s' % (b['lv'], b['text'])
    if b['t'] == 'ol':
        return 'ol:%s.%s' % (b['num'], b['text'])
    return b['t'] + ':' + btext(b)


# ---------------------------------------------------------------- blocks
def cell_html(tag, inner, cls, label):
    c = ' class="%s"' % cls if cls else ''
    lab = ' data-l="%s"' % html.escape(label, quote=True) if label is not None else ''
    return '<%s%s%s>%s</%s>' % (tag, c, lab, inner, tag)


def cells(oc, nc, tag, labels, st):
    oc, nc = oc or [], nc or []
    out = []
    lab = (lambda k: labels[k] if labels and k < len(labels) else '') if tag == 'td' else (lambda k: None)
    sm = difflib.SequenceMatcher(None, oc, nc, autojunk=False)
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == 'equal':
            for k in range(j1, j2):
                h = inline(nc[k])
                st[0] += tlen(toks(h))
                out.append(cell_html(tag, h, '', lab(k)))
            continue
        n = min(i2 - i1, j2 - j1)
        for k in range(n):
            h, s = diff_inline(inline(oc[i1 + k]), inline(nc[j1 + k]))
            add(st, s)
            out.append(cell_html(tag, h, 'm', lab(j1 + k)))
        for k in range(i1 + n, i2):
            t = toks(inline(oc[k]))
            st[2] += tlen(t)
            out.append(cell_html(tag, wrap(t, 'del'), 'dc', lab(k)))
        for k in range(j1 + n, j2):
            t = toks(inline(nc[k]))
            st[1] += tlen(t)
            out.append(cell_html(tag, wrap(t, 'ins'), 'ic', lab(k)))
    return ''.join(out)


def table(ot, nt, st):
    labels = [plain(c) for c in (nt or ot)['head']]
    head = cells(ot and ot['head'], nt and nt['head'], 'th', None, st)
    rows = align(ot['rows'] if ot else [], nt['rows'] if nt else [],
                 lambda r: '|'.join(r), lambda r: ('r', ' '.join(r)), 0.35)
    body = []
    for k, o, n in rows:
        if k == 'same':
            body.append('<tr>' + cells(o, n, 'td', labels, st) + '</tr>')
        elif k == 'mod':
            body.append('<tr class="mr">' + cells(o, n, 'td', labels, st) + '</tr>')
        elif k == 'ins':
            inner = ''
            for c, lab in zip(n, labels + [''] * len(n)):
                t = toks(inline(c))
                st[1] += tlen(t)
                inner += cell_html('td', wrap(t, 'ins'), '', lab)
            body.append('<tr class="ir">' + inner + '</tr>')
        else:
            inner = ''
            for c, lab in zip(o, labels + [''] * len(o)):
                t = toks(inline(c))
                st[2] += tlen(t)
                inner += cell_html('td', wrap(t, 'del'), '', lab)
            body.append('<tr class="dr">' + inner + '</tr>')
    return ('<div class="scroll"><table class="stack"><thead><tr>' + head + '</tr></thead><tbody>'
            + ''.join(body) + '</tbody></table></div>')


def code(oc, nc, st):
    lines = align(oc['lines'] if oc else [], nc['lines'] if nc else [],
                  lambda x: x, lambda x: ('l', x), 0.4)
    out = []
    for k, o, n in lines:
        if k == 'same':
            st[0] += tlen(toks(esc(n)))
            out.append('<span class="ln">%s</span>' % (esc(n) or ' '))
        elif k == 'mod':
            h, s = diff_inline(esc(o), esc(n))
            add(st, s)
            out.append('<span class="ln m">%s</span>' % h)
        elif k == 'ins':
            st[1] += tlen(toks(esc(n)))
            out.append('<span class="ln i"><ins>%s</ins></span>' % esc(n))
        else:
            st[2] += tlen(toks(esc(o)))
            out.append('<span class="ln d"><del>%s</del></span>' % esc(o))
    lang = (nc or oc)['lang']
    lab = '<span class="lang">%s</span>' % esc(lang) if lang else ''
    return '<div class="code">%s<pre><code>%s</code></pre></div>' % (lab, ''.join(out))


def textblock(o, n, status, st):
    b = n or o
    if status == 'same':
        h = inline(n['text'])
        st[0] += tlen(toks(h))
    elif status == 'mod':
        h, s = diff_inline(inline(o['text']), inline(n['text']))
        add(st, s)
    else:
        t = toks(inline(b['text']))
        h = wrap(t, 'ins' if status == 'ins' else 'del')
        st[1 if status == 'ins' else 2] += tlen(t)
    t = b['t']
    if t == 'h':
        tag = {1: 'h2 class="dt"', 2: 'h2', 3: 'h3'}.get(b['lv'], 'h4')
        return '<%s>%s</%s>' % (tag, h, tag.split()[0])
    if t == 'ol':
        num = esc(b['num'])
        if status == 'mod' and o['t'] == 'ol' and o['num'] != n['num']:
            num = diff_inline(esc(o['num']), esc(n['num']))[0]
        return '<div class="ol"><span class="n">%s.</span><p>%s</p></div>' % (num, h)
    if t == 'ul':
        return '<div class="ul"><p>%s</p></div>' % h
    return '<p>%s</p>' % h


def render(o, n, status, st):
    b = n or o
    if b['t'] == 'table':
        return table(o, n, st)
    if b['t'] == 'code':
        return code(o, n, st)
    return textblock(o, n, status, st)


# ---------------------------------------------------------------- page
def build(old_md, new_md):
    A, B = parse(old_md), parse(new_md)
    items = align(A, B, bkey, lambda b: (kind(b), btext(b)), 0.35)
    secs = [{'title': '开头', 'html': [], 'st': [0, 0, 0], 'chg': 0, 'allins': True}]
    for status, o, n in items:
        b = n or o
        is_h = b['t'] == 'h'
        if is_h and b['lv'] == 2:
            secs.append({'title': plain(b['text']), 'html': [], 'st': [0, 0, 0], 'chg': 0, 'allins': True})
        st = [0, 0, 0]
        inner = render(o, n, status, st)
        changed = st[1] + st[2] > 0
        cls = status if changed else 'same'
        sec = secs[-1]
        add(sec['st'], st)
        if changed:
            sec['chg'] += 1
            if status != 'ins':
                sec['allins'] = False
        else:
            if status != 'ins':
                sec['allins'] = False
        sec['html'].append('<div class="b %s%s%s">%s</div>' % (
            cls, ' chg' if changed else '', ' h' if is_h else '', inner))
    for k, s in enumerate(secs):
        s['id'] = 's%d' % k
        s['status'] = 'same' if s['chg'] == 0 else ('new' if s['allins'] else 'mod')
    return secs


def page(secs):
    tot = [0, 0, 0]
    for s in secs:
        add(tot, s['st'])
    nchg = sum(s['chg'] for s in secs)
    named = secs[1:]
    n_new = sum(1 for s in named if s['status'] == 'new')
    n_mod = sum(1 for s in named if s['status'] == 'mod')
    n_same = sum(1 for s in named if s['status'] == 'same')
    mx = max(sum(s['st']) for s in secs) or 1

    rows = []
    for s in secs:
        e, i, d = s['st']
        w = 100.0 * (e + i + d) / mx
        nums = ('+%d −%d' % (i, d)) if (i or d) else '未改'
        rows.append(
            '<a class="row %s" href="#%s"><span class="nm">%s</span>'
            '<span class="track"><span class="fill" style="width:%.1f%%">'
            '<i class="e" style="flex-grow:%d"></i><i class="i" style="flex-grow:%d"></i>'
            '<i class="d" style="flex-grow:%d"></i></span></span><span class="nums">%s</span></a>'
            % (s['status'], s['id'], esc(s['title']), max(w, 1.5), e, i, d, nums))

    doc = ''.join('<section class="sec %s" id="%s">%s</section>' % (s['status'], s['id'], ''.join(s['html']))
                  for s in secs)
    head, rest = TEMPLATE.split('<script>', 1)
    script, tail = rest.split('</script>', 1)
    t = head + '<script>' + script.replace('{{', '{').replace('}}', '}') + '</script>' + tail
    subs = [('nchg', str(nchg)), ('ins', f'{tot[1]:,}'), ('dele', f'{tot[2]:,}'), ('n_new', str(n_new)),
            ('n_mod', str(n_mod)), ('n_same', str(n_same)), ('nsec', str(len(named))),
            ('rows', ''.join(rows)), ('doc', doc)]
    for k, v in subs:
        t = t.replace('{' + k + '}', v)
    return t


TEMPLATE = r'''<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>InkTrace 0.4 红线</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;500;700&family=Noto+Serif+SC:wght@600;700&display=swap" rel="stylesheet">
<style>
/* VOICE work: a review document for a product team, calm and exact
   IDEA the redline an editor hands back: red ink on white paper, change bars in the margin
   PICTURE a change map, one bar per chapter, sized by length and split into kept, inserted, deleted text
   COLOUR white paper, near-black ink, editor's red for every change; night is charcoal with a lighter red
   TYPE Noto Serif SC for headings, Noto Sans SC for text
   LAYOUT laptop: title and figures across the top, change map in two columns, then a sticky tool row over a 780px document; phone: everything in one column */
:root{color-scheme:light dark;--bg:light-dark(#ffffff,#141213);--ink:light-dark(#1b1a19,#ecebea);--mute:light-dark(#6b6866,#a5a09c);--rule:light-dark(#e7e4e1,#2f2b2b);--soft:light-dark(#f6f5f3,#1d1b1b);--red:light-dark(#c8102e,#ff6b74);--redbg:light-dark(#fdeef0,#3b1b20);--eq:light-dark(#d9d5d1,#3d3838)}
:root[data-theme=light]{color-scheme:light}
:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
html{scroll-padding-top:80px}
body{margin:0;background:var(--bg);color:var(--ink);font:16.5px/1.8 "Noto Sans SC","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;overflow-x:clip}
a{color:inherit}
.wrap{max-width:1240px;margin:0 auto;padding:0 max(4vw,16px)}
header.top{padding-block:clamp(28px,4vw,56px) 8px}
h1{font:700 clamp(30px,4.4vw,46px)/1.08 "Noto Serif SC","Songti SC",serif;letter-spacing:-.01em;margin:0 0 14px;text-wrap:balance}
h1 .arrow{color:var(--red)}
.lede{font-size:17px;max-width:62em;margin:0 0 22px}
.figs{display:grid;grid-template-columns:repeat(auto-fit,minmax(9.5em,1fr));gap:12px 28px;margin:0 0 28px;padding:16px 0;border-block:1px solid var(--rule)}
.fig b{display:block;font:700 clamp(26px,3.2vw,36px)/1.1 "Noto Serif SC",serif;font-variant-numeric:tabular-nums;white-space:nowrap}
.fig span{color:var(--mute);font-size:14px}
.fig.r b{color:var(--red)}
.maphead{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 20px;align-items:baseline;margin-bottom:6px}
.maphead h2{font:600 19px/1.3 "Noto Serif SC",serif;margin:0}
.key{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:14px;color:var(--mute)}
.key i{display:inline-block;width:14px;height:10px;margin-right:6px;vertical-align:baseline}
.map{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:44px;margin-bottom:34px}
.row{display:grid;grid-template-columns:minmax(0,13.5em) minmax(0,1fr) 6.6em;gap:12px;align-items:center;padding:5px 0;border-bottom:1px solid var(--rule);text-decoration:none;font-size:14.5px;line-height:1.35}
.row:hover .nm,.row:focus-visible .nm{color:var(--red)}
.row:focus-visible{outline:2px solid var(--red);outline-offset:2px}
.row .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row.same .nm{color:var(--mute)}
.row.new .nm{font-weight:700}
.track{height:12px;display:block}
.fill{display:flex;height:100%}
.fill i{display:block;height:100%}
.i,.key .ki{background:var(--red)}
.e,.key .ke{background:var(--eq)}
.d,.key .kd{background:repeating-linear-gradient(135deg,var(--red) 0 2px,transparent 2px 5px);box-shadow:inset 0 0 0 1px var(--red)}
.nums{font-variant-numeric:tabular-nums;white-space:nowrap;text-align:right;color:var(--mute);font-size:13.5px}
.row.new .nums,.row.mod .nums{color:var(--ink)}
.tools{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--rule)}
.tools .wrap{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;padding-block:10px}
.seg{display:inline-flex;border:1px solid var(--ink);border-radius:8px;overflow:hidden}
.seg button,.nav button{font:500 15px/1 inherit;font-family:inherit;color:var(--ink);background:var(--bg);border:0;min-height:40px;padding:0 14px;cursor:pointer}
.seg button+button{border-left:1px solid var(--ink)}
.seg button[aria-pressed=true]{background:var(--ink);color:var(--bg)}
.nav{display:inline-flex;align-items:center;gap:6px;margin-left:auto}
.nav button{border:1px solid var(--rule);border-radius:8px}
.nav button:hover,.seg button:hover{color:var(--red)}
.seg button[aria-pressed=true]:hover{color:var(--bg)}
button:focus-visible{outline:2px solid var(--red);outline-offset:2px}
#pos{font-variant-numeric:tabular-nums;color:var(--mute);font-size:14px;min-width:5.5em;text-align:center;white-space:nowrap}
main.doc{max-width:820px;margin:0 auto;padding:26px max(4vw,22px) 80px}
.b{position:relative}
.b.chg::before{content:"";position:absolute;left:-14px;top:.35em;bottom:.35em;width:3px;border-radius:2px;background:var(--red)}
.b.flash{animation:fl 1s ease-out}
@keyframes fl{from{background:var(--redbg)}to{background:transparent}}
@media (prefers-reduced-motion:reduce){.b.flash{animation:none}}
ins{color:var(--red);text-decoration:underline;text-decoration-thickness:1.5px;text-underline-offset:3px;background:var(--redbg);border-radius:2px}
del{color:var(--red);text-decoration:line-through;text-decoration-thickness:1.5px;opacity:.78}
.doc h2,.doc h3{font-family:"Noto Serif SC","Songti SC",serif;line-height:1.3;text-wrap:balance}
.doc h2.dt{font-size:27px;margin:0 0 8px}
.doc h2{font-size:23px;margin:46px 0 12px;padding-top:6px}
.doc h3{font-size:19px;margin:30px 0 8px}
.doc p{margin:0 0 14px}
.ol,.ul{display:grid;grid-template-columns:2em minmax(0,1fr);margin:0 0 10px}
.ol .n{font-variant-numeric:tabular-nums;color:var(--mute)}
.ul::before{content:"•";color:var(--mute);text-align:center}
.ol p,.ul p{margin:0}
code{font:14px/1.5 ui-monospace,"SF Mono",Menlo,Consolas,monospace;overflow-wrap:anywhere;background:var(--soft);padding:1px 4px;border-radius:4px}
.code{position:relative;margin:0 0 16px}
.code .lang{position:absolute;right:10px;top:6px;font-size:12.5px;color:var(--mute)}
pre{overflow-x:auto;background:var(--soft);border:1px solid var(--rule);border-radius:8px;padding:14px 16px;margin:0}
pre code{background:none;padding:0;overflow-wrap:normal;white-space:pre}
.ln{display:block;min-height:1.5em}
.scroll{overflow-x:auto;margin:0 0 18px}
table{border-collapse:collapse;width:100%;font-size:14.5px;line-height:1.6}
th,td{text-align:left;vertical-align:top;padding:8px 10px;border-bottom:1px solid var(--rule)}
th{background:var(--soft);font-weight:700;white-space:nowrap}
tr.ir td{box-shadow:inset 0 0 0 9999px color-mix(in srgb,var(--redbg) 55%,transparent)}
tr.dr td{opacity:.85}
.doc a{color:var(--ink);text-decoration-color:color-mix(in srgb,var(--ink) 35%,transparent)}
footer{color:var(--mute);font-size:14px;border-top:1px solid var(--rule);margin-top:40px;padding-top:14px}
body.v-chg .sec.same{display:none}
body.v-chg .b.same:not(.h){display:none}
body.v-final del,body.v-final .b.del,body.v-final tr.dr,body.v-final .dc{display:none}
body.v-final ins{color:inherit;text-decoration:none;background:none}
body.v-final .b.chg::before{display:none}
body.v-final tr.ir td{box-shadow:none}
@media (max-width:860px){.map{grid-template-columns:minmax(0,1fr)}}
@media (max-width:600px){
.row{grid-template-columns:minmax(0,9.5em) minmax(0,1fr) 5.8em;font-size:14px}
.tools .wrap{gap:8px;flex-wrap:nowrap;justify-content:space-between}
.nav{margin-left:0;gap:2px}
.nav .t{display:none}
.nav button{min-width:40px;padding:0 10px}
#pos{min-width:4.2em;font-size:13px}
.seg button{padding:0 9px;font-size:14px}
main.doc{padding-inline:22px 16px}
.b.chg::before{left:-11px}
table{font-size:13.5px}
.stack thead{display:none}
.stack tr{display:grid;padding-block:8px;border-bottom:1px solid var(--rule)}
.stack td{display:flow-root;border:0;padding:3px 0 3px 6.6em}
.stack td::before{content:attr(data-l);float:left;width:6.1em;margin-left:-6.6em;color:var(--mute);font-size:13px}
.stack td:empty{display:none}
}
</style>
</head>
<body class="v-red">
<header class="top wrap">
<h1>InkTrace 方案 0.3 <span class="arrow">→</span> 0.4 红线</h1>
<p class="lede">0.4 保留 0.3 的全部产品承诺，改的是交付顺序和版本分层：以 AGPL-3.0 开源；首发收窄到网页端 Chrome 与 Edge，桌面端放到 M3；检查点存储成为版本事实来源，GitHub 改为单向发布；红线稿列为首发能力。</p>
<div class="figs">
<div class="fig r"><b>{nchg}</b><span>处改动</span></div>
<div class="fig"><b>{ins}</b><span>字新增</span></div>
<div class="fig"><b>{dele}</b><span>字删除</span></div>
<div class="fig"><b>{n_new} 新 · {n_mod} 改</b><span>{nsec} 个章节中，{n_same} 个未改</span></div>
</div>
<div class="maphead"><h2>每章改了多少</h2>
<div class="key"><span><i class="ke"></i>保留</span><span><i class="ki"></i>新增</span><span><i class="kd"></i>删除</span><span>条长按章节字数</span></div></div>
<nav class="map" aria-label="章节改动">{rows}</nav>
</header>
<div class="tools"><div class="wrap">
<div class="seg" role="group" aria-label="视图">
<button type="button" data-view="red" aria-pressed="true">红线</button>
<button type="button" data-view="chg" aria-pressed="false">只看改动</button>
<button type="button" data-view="final" aria-pressed="false">0.4 定稿</button>
</div>
<div class="nav">
<button type="button" id="prev" title="上一处改动（k）" aria-label="上一处改动">↑<span class="t"> 上一处</span></button>
<span id="pos" aria-live="polite"></span>
<button type="button" id="next" title="下一处改动（j）" aria-label="下一处改动"><span class="t">下一处 </span>↓</button>
</div>
</div></div>
<main class="doc">
{doc}
<footer>由 0.3 与 0.4 的 Markdown 源文件逐字比对生成：段落按字比对，表格按单元格比对，代码块按行比对。红色下划线为新增，删除线为删除，左侧竖条标出有改动的段落。</footer>
</main>
<script>
{{
const body=document.body;
const bar=document.querySelector('.tools');
const pos=document.getElementById('pos');
const btns=[...document.querySelectorAll('[data-view]')];
const reduce=matchMedia('(prefers-reduced-motion: reduce)');
const marks=()=>[...document.querySelectorAll('.b.chg')].filter(e=>e.offsetParent!==null);
const edge=()=>bar.getBoundingClientRect().bottom;
const pad=()=>{{document.documentElement.style.scrollPaddingTop=(bar.offsetHeight+14)+'px'}};
const count=()=>{{const m=marks();const t=edge()+8;let k=0;m.forEach((e,i)=>{{if(e.getBoundingClientRect().top<=t)k=i+1}});pos.textContent=m.length?k+' / '+m.length:'无改动'}};
const setView=v=>{{body.classList.remove('v-red','v-chg','v-final');body.classList.add('v-'+v);btns.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.view===v)));try{{localStorage.setItem('inktrace-redline-view',v)}}catch(e){{}}count()}};
const go=d=>{{const m=marks();const t=edge();let el;if(d>0){{el=m.find(e=>e.getBoundingClientRect().top>t+10)}}else{{const a=m.filter(e=>e.getBoundingClientRect().top<t-10);el=a[a.length-1]}}if(!el)return;el.scrollIntoView({{block:'start',behavior:reduce.matches?'auto':'smooth'}});el.classList.remove('flash');void el.offsetWidth;el.classList.add('flash')}};
btns.forEach(b=>b.addEventListener('click',()=>setView(b.dataset.view)));
document.getElementById('next').addEventListener('click',()=>go(1));
document.getElementById('prev').addEventListener('click',()=>go(-1));
document.addEventListener('keydown',e=>{{if(e.metaKey||e.ctrlKey||e.altKey)return;if(e.key==='j')go(1);else if(e.key==='k')go(-1)}});
let ticking=false;
addEventListener('scroll',()=>{{if(!ticking){{ticking=true;requestAnimationFrame(()=>{{count();ticking=false}})}}}},{{passive:true}});
const ro=new ResizeObserver(()=>{{pad();count()}});
ro.observe(bar);
let saved='red';
try{{saved=localStorage.getItem('inktrace-redline-view')||'red'}}catch(e){{}}
setView(['red','chg','final'].includes(saved)?saved:'red');
pad();
}}
</script>
</body>
</html>
'''


def main():
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    old = open(sys.argv[1], encoding='utf-8').read()
    new = open(sys.argv[2], encoding='utf-8').read()
    secs = build(old, new)
    with open(sys.argv[3], 'w', encoding='utf-8') as f:
        f.write(page(secs))
    for s in secs:
        print('%-4s %-5s +%-5d -%-5d %s' % (s['id'], s['status'], s['st'][1], s['st'][2], s['title']))


if __name__ == '__main__':
    main()
