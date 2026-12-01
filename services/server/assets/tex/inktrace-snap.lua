--[[
Fast preview for LuaTeX: page snapshots.

LuaTeX loads this file before its format (--lua=inktrace-snap.lua). During a compile it keeps a
copy of the running TeX (a fork) at \begin{document} and then after a page every SNAP_EVERY
seconds. Each copy waits. When a source file changes, the server asks the newest copy that has
not read the changed text yet to continue: it typesets from there with the new text, into its
own folder, and stops as soon as a page and everything after it (counters, float queues, where
each file is read) match the original run again. The pages before and after are the original's.

Only for the sandboxed server: the copies hold the `ffi` library (fork, file descriptors). The
document cannot load it: without shell escape LuaTeX's own startup empties the shared module
right after this file, and only the private references below remain.

Environment
  SNAP_CTL    folder for what the copies know (snap-N.meta) and how they are reached (snap-N.fifo)
  SNAP_EVERY  seconds of typesetting between copies (default 1)
  SNAP_FREE   no new copy while the machine has less memory free than this, in MB (default 1200)

Protocol (text, one command per write to snap-N.fifo)
  quit
  resume <dir>
  file <a> <oldEnd> <newEnd> <newfile> <path>      (tab separated; one line per changed file)
The resumed run writes <dir>/status: "resumed N", "page P <fingerprint> <seconds>",
"realigned P <seconds>", "finished <seconds> <pages>" or "error <message>". A file <dir>/stop
makes it end at the next page.
]]

local ffi = require('ffi')
local C = ffi.C
local ffi_new, ffi_string, ffi_cast = ffi.new, ffi.string, ffi.cast
ffi.cdef [[
  int fork(void);
  int open(const char *path, int flags, int mode);
  int close(int fd);
  int dup2(int a, int b);
  long lseek(int fd, long off, int whence);
  long read(int fd, void *buf, unsigned long n);
  long write(int fd, const void *buf, unsigned long n);
  int mkfifo(const char *path, unsigned int mode);
  long readlink(const char *path, char *buf, unsigned long n);
  void *signal(int sig, void *handler);
  void _exit(int status);
]]
local O_RDONLY, O_WRONLY, O_CREAT, O_TRUNC, O_NONBLOCK = 0, 1, 64, 512, 2048
local SEEK_SET, SEEK_CUR = 0, 1
-- LuaTeX's startup also wraps io.open (openout_any): keep the plain one for this file's own work
local io_open = io.open
local clock = os.gettimeofday

local CTL = os.getenv('SNAP_CTL')
local EVERY = tonumber(os.getenv('SNAP_EVERY') or '') or 1
local FREE = tonumber(os.getenv('SNAP_FREE') or '') or 1200
local BASE = lfs.currentdir()
if not CTL then return end

local function slurp(p)
  local f = io_open(p, 'rb')
  if not f then return nil end
  local s = f:read('*a')
  f:close()
  return s
end
local function spit(p, s, mode)
  local f = io_open(p, mode or 'w')
  if f then f:write(s); f:close() end
end

-- a new run (latexmk runs LuaTeX more than once): the copies of the run before are done
for name in lfs.dir(CTL) do
  local full = CTL .. '/' .. name
  if name:match('%.fifo$') then
    local fd = C.open(full, O_WRONLY + O_NONBLOCK, 0)
    if fd >= 0 then C.write(fd, 'quit', 4); C.close(fd) end
    os.remove(full)
  elseif name:match('%.meta$') or name == 'pages' or name == 'done' then
    os.remove(full)
  end
end

-- ------------------------------------------------------------------ reading: every file whole
-- A copy then never shares a read position with another process, and a resumed copy can swap
-- in the edited text from the point where the original had read up to.
local readers = {}   -- open readers: { path, s, pos, project }
local closed = {}    -- files read to the end before now
local overrides = {} -- in a resumed copy: path -> new text
local inject = nil   -- a line to hand TeX next
local hooked = false
local resumed = nil  -- in a resumed copy: what it compares with
local snapshot       -- defined below

-- an absolute path without '.', '..' or doubled slashes (the server names files the same way)
local function abs(p)
  if p:sub(1, 1) ~= '/' then p = BASE .. '/' .. p end
  local out = {}
  for part in p:gmatch('[^/]+') do
    if part == '..' then out[#out] = nil elseif part ~= '.' then out[#out + 1] = part end
  end
  return '/' .. table.concat(out, '/')
end

callback.register('open_read_file', function(name)
  local path = abs(name)
  local s = overrides[path] or slurp(path)
  if not s then return nil end
  local r = { path = path, s = s, pos = 1, project = path:sub(1, #BASE + 1) == BASE .. '/' }
  readers[r] = true
  return {
    reader = function()
      if inject then
        local l = inject
        inject = nil
        return l
      end
      local text, pos = r.s, r.pos
      if pos > #text then return nil end
      local e = text:find('\n', pos, true)
      local line
      if e then line = text:sub(pos, e - 1); r.pos = e + 1 else line = text:sub(pos); r.pos = #text + 1 end
      if line:byte(-1) == 13 then line = line:sub(1, -2) end
      if not hooked and r.project and line:find('^%s*\\begin%s*{document}') then
        -- the document starts: a copy here (edits on the first pages skip the preamble), and a
        -- fingerprint of every page from now on; this line is read again after ours
        hooked = true
        r.pos = pos
        if not resumed then snapshot(0) end
        return '\\AddToHook{shipout/before}{\\directlua{inktrace_fingerprint()}}'
      end
      return line
    end,
    close = function()
      readers[r] = nil
      closed[path] = true
      if resumed and resumed.edits[path] then resumed.closed[path] = true end
    end,
  }
end)

-- ------------------------------------------------------------------ writing
local outdir = nil -- in a resumed copy: its folder for files opened from now on
local function flat(path) return (path:sub(#BASE + 2):gsub('/', '__')) end
callback.register('find_write_file', function(_, name)
  if outdir then return outdir .. '/' .. flat(abs(name)) end
  return name
end)
-- the PDF too: a copy resumed before the first page opens it after the resume
callback.register('find_output_file', function(name)
  if outdir then return outdir .. '/' .. flat(abs(name)) end
  return name
end)

-- the files this run writes (log, PDF, aux, SyncTeX ...) and how far
local function writing()
  local out = {}
  local buf = ffi_new('char[4096]')
  for fd in lfs.dir('/proc/self/fd') do
    local n = tonumber(fd)
    if n and n > 2 then
      local flags = tonumber((slurp('/proc/self/fdinfo/' .. n) or ''):match('flags:%s*(%d+)') or '0', 8)
      local len = tonumber(C.readlink('/proc/self/fd/' .. n, buf, 4096))
      local target = len > 0 and ffi_string(buf, len) or ''
      if flags % 4 ~= 0 and target:sub(1, #BASE + 1) == BASE .. '/' then
        out[#out + 1] = { fd = n, path = target, off = tonumber(C.lseek(n, 0, SEEK_CUR)) }
      end
    end
  end
  return out
end

-- ------------------------------------------------------------------ page fingerprints and state
local GLYPH, HLIST, VLIST, RULE, GLUE, KERN, DISC, WHATSIT =
  node.id('glyph'), node.id('hlist'), node.id('vlist'), node.id('rule'), node.id('glue'),
  node.id('kern'), node.id('disc'), node.id('whatsit')
local LITERAL = {}
for k, v in pairs(node.whatsits()) do if v == 'pdf_literal' or v == 'pdf_late_literal' then LITERAL[k] = true end end
local function walk(n, acc)
  while n do
    local id = n.id
    if id == GLYPH then
      acc[#acc + 1] = 'g' .. n.char .. '.' .. n.font .. '.' .. n.xoffset .. '.' .. n.yoffset
    elseif id == HLIST or id == VLIST then
      acc[#acc + 1] = (id == HLIST and 'h' or 'v') .. n.width .. '.' .. n.height .. '.' .. n.depth .. '.' .. n.shift .. '.' .. (n.glue_set or 0) .. '('
      walk(n.head, acc)
      acc[#acc + 1] = ')'
    elseif id == RULE then
      acc[#acc + 1] = 'r' .. n.subtype .. '.' .. n.width .. '.' .. n.height .. '.' .. n.depth
    elseif id == GLUE then
      acc[#acc + 1] = 'u' .. n.width .. '.' .. n.stretch .. '.' .. n.shrink
    elseif id == KERN then
      acc[#acc + 1] = 'k' .. n.kern
    elseif id == DISC then
      acc[#acc + 1] = 'd('
      walk(n.replace, acc)
      acc[#acc + 1] = ')'
    elseif id == WHATSIT then
      -- only PDF literals: reading a \write's token list from Lua would disturb it
      acc[#acc + 1] = 'w' .. n.subtype .. (LITERAL[n.subtype] and ('.' .. tostring(n.data)) or '')
    end
    n = n.next
  end
end

local page = 0
local fingerprint = ''
function inktrace_fingerprint()
  local b = tex.getbox('ShipoutBox')
  local acc = {}
  if b then walk(b.head, acc) end
  fingerprint = md5.sumhexa(table.concat(acc, ' '))
end

-- what the rest of the document depends on, besides what is still to be read: every register,
-- the material read but not on a page yet (the next page's lines, held-over inserts, saved
-- boxes such as floats), marks (running heads), the float queues and the group level
local LISTS = { 'contrib_head', 'page_head', 'hold_head', 'page_ins_head' }
local function state()
  local acc = {}
  local function add(...) acc[#acc + 1] = table.concat({ ... }, '.') end
  for i = 0, 32767 do
    local c, d, t, b = tex.count[i], tex.dimen[i], tex.toks[i], tex.box[i]
    if c ~= 0 then add('c', i, c) end
    if d ~= 0 then add('d', i, d) end
    if t and t ~= '' then add('t', i, t) end
    if b then add('b', i); walk(b, acc) end
  end
  for i = 0, 32767 do
    local w, st, sh = tex.getglue(i)
    if w and (w ~= 0 or st ~= 0 or sh ~= 0) then add('s', i, w, st, sh) end
  end
  for _, name in ipairs(LISTS) do
    local ok, head = pcall(function() return tex.lists[name] end)
    if ok and head then add('l', name); walk(head, acc) end
  end
  for i = 0, tex.nest.ptr - 1 do
    local n = tex.nest[i]
    if n and n.head then add('n', i, n.mode); walk(n.head, acc) end
  end
  for class = 0, 31 do
    for _, kind in ipairs({ 'top', 'first', 'bot' }) do
      local ok, m = pcall(tex.getmark, kind, class)
      if ok and m and m ~= '' then add('m', class, kind, m) end
    end
  end
  add('g', tex.currentgrouplevel, tex.currentiflevel)
  for _, m in ipairs({ '@deferlist', '@dbldeferlist', '@currlist', '@freelist', '@toplist', '@botlist', '@midlist', '@dbltoplist' }) do
    add('q', m, token.get_macro(m) or '')
  end
  return md5.sumhexa(table.concat(acc, ';'))
end

local function positions()
  local list = {}
  for r in pairs(readers) do list[#list + 1] = { path = r.path, pos = r.pos } end
  table.sort(list, function(a, b) return a.path < b.path or (a.path == b.path and a.pos < b.pos) end)
  return list
end

local function read_meta(n)
  local s = slurp(CTL .. '/snap-' .. n .. '.meta')
  if not s then return nil end
  local m = { open = {} }
  m.hash = s:match('\nhash (%S+)')
  m.state = s:match('\nstate (%S+)')
  for pos, path in s:gmatch('\nopen (%d+) ([^\n]+)') do m.open[#m.open + 1] = { pos = tonumber(pos), path = path } end
  return m
end

-- ------------------------------------------------------------------ resuming
local function resume(n, fds, cmd)
  local dir = cmd:match('^resume ([^\n]+)')
  local t0 = clock()
  local edits = {}
  for a, oldEnd, newEnd, newfile, path in cmd:gmatch('\nfile\t(%d+)\t(%d+)\t(%d+)\t([^\t\n]+)\t([^\n]+)') do
    edits[path] = { a = tonumber(a), oldEnd = tonumber(oldEnd), delta = tonumber(newEnd) - tonumber(oldEnd), text = assert(slurp(newfile), newfile) }
  end
  local log = C.open(dir .. '/run.out', O_WRONLY + O_CREAT + O_TRUNC, 420)
  C.dup2(log, 1); C.dup2(log, 2); C.close(log)
  -- its own copies of what the original had written up to here
  for _, x in ipairs(fds) do
    local from = x.path
    -- SyncTeX writes NAME.synctex(busy) and renames it when the run ends
    if not lfs.isfile(from) and from:match('%(busy%)$') then from = from:gsub('%(busy%)$', '.gz') end
    local src = assert(io_open(from, 'rb'), 'cannot read ' .. from)
    local prefix = x.off > 0 and src:read(x.off) or ''
    src:close()
    local dest = dir .. '/' .. flat(x.path)
    spit(dest, prefix, 'wb')
    local fd = C.open(dest, O_WRONLY, 0)
    assert(fd >= 0, 'cannot open ' .. dest)
    C.dup2(fd, x.fd); C.close(fd)
    C.lseek(x.fd, x.off, SEEK_SET)
  end
  outdir = dir
  -- SyncTeX writes by name in the original's folder: a preview has no use for it
  tex.synctex = 0
  for r in pairs(readers) do
    local e = edits[r.path]
    if e then
      if r.pos - 1 > e.a or r.s:sub(1, r.pos - 1) ~= e.text:sub(1, r.pos - 1) then error('the copy had read past the change') end
      r.s = e.text
    end
  end
  for path, e in pairs(edits) do overrides[path] = e.text end
  resumed = { dir = dir, edits = edits, t0 = t0, closed = {} }
  spit(dir .. '/status', string.format('resumed %d %.3f\n', n, clock() - t0))
end

-- the copy itself: wait for a command; a resume forks again and the new process carries on
local function wait(n, fds)
  local null = C.open('/dev/null', O_WRONLY, 0)
  C.dup2(null, 1); C.dup2(null, 2); C.close(null)
  C.signal(17, ffi_cast('void *', 1)) -- SIGCHLD ignored: finished resumed runs are reaped
  local fifo = CTL .. '/snap-' .. n .. '.fifo'
  C.mkfifo(fifo, 384)
  local buf = ffi_new('char[65536]')
  while true do
    local fd = C.open(fifo, O_RDONLY, 0)
    if fd < 0 then C._exit(0) end
    local parts = {}
    while true do
      local k = tonumber(C.read(fd, buf, 65536))
      if k <= 0 then break end
      parts[#parts + 1] = ffi_string(buf, k)
    end
    C.close(fd)
    local cmd = table.concat(parts)
    if cmd:match('^quit') then C._exit(0) end
    if cmd:match('^resume ') and C.fork() == 0 then
      local ok, err = pcall(resume, n, fds, cmd)
      if ok then return end -- back into TeX, with the new text
      local dir = cmd:match('^resume ([^\n]+)')
      if dir then spit(dir .. '/status', 'error ' .. tostring(err):gsub('\n', ' ') .. '\n', 'a') end
      C._exit(3) -- without flushing buffers shared with the original's files
    end
  end
end

-- each copy ends up holding memory of its own (the Lua heap the run goes on touching)
local function short_of_memory()
  local kb = tonumber((slurp('/proc/meminfo') or ''):match('MemAvailable:%s*(%d+)') or '')
  return kb ~= nil and kb / 1024 < FREE
end

local last = clock()
snapshot = function(n)
  if short_of_memory() then
    last = clock()
    return
  end
  local fds = writing()
  local pos = positions()
  local st = n > 0 and state() or ''
  local fp = n > 0 and fingerprint or ''
  if C.fork() == 0 then
    wait(n, fds)
    return
  end
  last = clock()
  local lines = { 'snap ' .. n, 'page ' .. page, 'hash ' .. fp, 'state ' .. st }
  for _, x in ipairs(pos) do lines[#lines + 1] = 'open ' .. x.pos .. ' ' .. x.path end
  for path in pairs(closed) do lines[#lines + 1] = 'closed ' .. path end
  spit(CTL .. '/snap-' .. n .. '.meta', table.concat(lines, '\n') .. '\n')
end

-- in a resumed copy: does the run continue from here exactly as the original did?
local pages = {} -- the original's fingerprint and state after each page
local function original(p)
  if pages[p] == nil then
    pages[p] = false
    local s = slurp(CTL .. '/pages')
    for q, h, st, rest in (s or ''):gmatch('page (%d+) (%S+) (%S+)([^\n]*)') do
      local open = {}
      for pos, path in rest:gmatch(' (%d+):([^ ]+)') do open[#open + 1] = { pos = tonumber(pos), path = path } end
      pages[tonumber(q)] = { hash = h, state = st, open = open }
    end
  end
  return pages[p]
end
-- the run has read all of the changed text (until then everything matches the original trivially)
local function past()
  for path, e in pairs(resumed.edits) do
    if not resumed.closed[path] then
      local ok = false
      for r in pairs(readers) do
        if r.path == path and r.pos - 1 >= e.oldEnd + e.delta then ok = true end
      end
      if not ok then return false end
    end
  end
  return true
end

local function realigned(p)
  if not past() then return false end
  local o = original(p)
  if not o or o.hash ~= fingerprint or o.state ~= state() then return false end
  local mine = positions()
  if #mine ~= #o.open then return false end
  for i, x in ipairs(mine) do
    local b = o.open[i]
    if x.path ~= b.path then return false end
    local want = b.pos
    local e = resumed.edits[x.path]
    if e then
      if b.pos - 1 >= e.oldEnd then want = b.pos + e.delta
      elseif b.pos - 1 > e.a then return false end
    end
    if x.pos ~= want then return false end
  end
  return true
end

local record = {} -- the original's pages, for resumed copies to compare with
callback.register('finish_pdfpage', function()
  page = page + 1
  if resumed then
    local t = clock() - resumed.t0
    spit(resumed.dir .. '/status', string.format('page %d %s %.3f\n', page, fingerprint, t), 'a')
    if realigned(page) then
      spit(resumed.dir .. '/status', string.format('realigned %d %.3f\n', page, t), 'a')
      inject = '\\csname @@end\\endcsname' -- the rest of the document is the original's
    elseif lfs.isfile(resumed.dir .. '/stop') then
      inject = '\\csname @@end\\endcsname'
    end
    return
  end
  local pos = {}
  for _, x in ipairs(positions()) do pos[#pos + 1] = x.pos .. ':' .. x.path end
  -- paths with spaces cannot be compared this way: such a document simply never realigns
  record[#record + 1] = string.format('page %d %s %s %s', page, fingerprint, state(), table.concat(pos, ' '))
  spit(CTL .. '/pages', table.concat(record, '\n') .. '\n')
  if clock() - last >= EVERY then snapshot(page) end
end)

callback.register('stop_run', function()
  if resumed then
    spit(resumed.dir .. '/status', string.format('finished %.3f %d\n', clock() - resumed.t0, page), 'a')
  else
    spit(CTL .. '/done', string.format('%d\n', page))
  end
end)
