-- InkTrace DOCX import cleanup (pandoc Lua filter).
--  * LaTeX numbers sections itself: strip numbers typed into Word headings
--    ("1 引言", "1.2 方法", "一、背景", "第二章 ...").
--  * Drop identifiers pandoc invents for headings (\label{ux6458...}).
--  * A leading "摘要" / "Abstract" heading becomes the abstract.

local CN_NUM = {}
for _, c in utf8.codes('零一二三四五六七八九十百') do CN_NUM[c] = true end
local SEP = { [utf8.codepoint('、')] = true, [utf8.codepoint('．')] = true, [46] = true }
local UNIT = {}
for _, c in utf8.codes('章节部分篇') do UNIT[c] = true end
local SPACE = { [32] = true, [9] = true, [0x3000] = true, [0xA0] = true }

-- Byte length of a heading number typed by hand, or nil.
local function number_prefix(text)
  local m = text:match('^%d+[%.%d]*%s+') or text:match('^%d+、%s*')
  if m then return #m end
  local cps = {}
  for pos, c in utf8.codes(text) do
    cps[#cps + 1] = { pos = pos, c = c }
    if #cps > 12 then break end
  end
  local k = 1
  local function numerals()
    local n = 0
    while cps[k] and (CN_NUM[cps[k].c] or (cps[k].c >= 48 and cps[k].c <= 57)) do k = k + 1; n = n + 1 end
    return n
  end
  local function finish()
    while cps[k] and SPACE[cps[k].c] do k = k + 1 end
    return cps[k] and (cps[k].pos - 1) or nil
  end
  if not cps[1] then return nil end
  local first = cps[1].c
  if first == utf8.codepoint('第') then
    k = 2
    if numerals() > 0 and cps[k] and UNIT[cps[k].c] then k = k + 1; return finish() end
    return nil
  end
  if first == utf8.codepoint('（') or first == 40 then
    k = 2
    if numerals() > 0 and cps[k] and (cps[k].c == utf8.codepoint('）') or cps[k].c == 41) then k = k + 1; return finish() end
    return nil
  end
  k = 1
  if numerals() > 0 and cps[k] and SEP[cps[k].c] then k = k + 1; return finish() end
  return nil
end

local function strip_number(inlines)
  local first = inlines[1]
  if not first or first.t ~= 'Str' then return inlines end
  local need = number_prefix(pandoc.utils.stringify(inlines))
  if not need then return inlines end
  local out, consumed, i = pandoc.List(), 0, 1
  while i <= #inlines and consumed < need do
    local el = inlines[i]
    local s2 = el.t == 'Str' and el.text or (el.t == 'Space' and ' ' or nil)
    if not s2 then return inlines end
    if consumed + #s2 <= need then
      consumed = consumed + #s2
    else
      out:insert(pandoc.Str(s2:sub(need - consumed + 1)))
      consumed = need
    end
    i = i + 1
  end
  for j = i, #inlines do out:insert(inlines[j]) end
  while #out > 0 and out[1].t == 'Space' do out:remove(1) end
  if #out == 0 then return inlines end
  return out
end

local ABSTRACT = { ['摘要'] = true, ['摘 要'] = true, ['abstract'] = true, ['内容摘要'] = true }

function Pandoc(doc)
  local blocks = pandoc.List()
  local abstract = nil
  local seen_heading = false
  local i = 1
  while i <= #doc.blocks do
    local b = doc.blocks[i]
    if b.t == 'Header' then
      local name = pandoc.utils.stringify(b.content):lower():gsub('%s+$', '')
      if not seen_heading and ABSTRACT[name] and not doc.meta.abstract then
        abstract = pandoc.List()
        i = i + 1
        while i <= #doc.blocks and doc.blocks[i].t ~= 'Header' do
          abstract:insert(doc.blocks[i])
          i = i + 1
        end
        goto continue
      end
      seen_heading = true
      b.identifier = ''
      b.content = strip_number(b.content)
    end
    blocks:insert(b)
    i = i + 1
    ::continue::
  end
  if abstract and #abstract > 0 then doc.meta.abstract = pandoc.MetaBlocks(abstract) end
  doc.blocks = blocks
  return doc
end
