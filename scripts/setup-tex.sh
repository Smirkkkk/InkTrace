#!/usr/bin/env bash
# Prepare a TeX Live install for InkTrace (needs write access to it):
# - language packs, and Noto fonts for the scripts TeX Live has no font for
#   (Devanagari, Thai, Hebrew; SIL Open Font License, checksums pinned);
# - the ACM class and the fonts it asks for (Libertine, Inconsolata,
#   newtxmath on pdfLaTeX, Libertinus Math on LuaLaTeX);
# - the LuaTeX font index that the sandboxed compiles read.
#   scripts/setup-tex.sh /opt/texlive/2026
set -euo pipefail
ROOT="${1:?usage: setup-tex.sh <texlive root>}"
BIN="$(ls -d "$ROOT"/bin/*/ | head -1)"
export PATH="$BIN:$PATH"

tlmgr install \
  collection-langchinese collection-langcjk collection-langjapanese collection-langkorean \
  collection-langeuropean collection-langenglish collection-langfrench collection-langgerman \
  collection-langitalian collection-langspanish collection-langportuguese collection-langcyrillic \
  collection-langgreek collection-langarabic collection-langother \
  noto amiri fonts-tlwg lua-ul luacolor \
  acmart libertine inconsolata newtx fontaxes mweights libertinus-fonts libertinus-otf unicode-math

FONTS="$ROOT/texmf-local/fonts/truetype/inktrace-noto"
mkdir -p "$FONTS"
cd "$FONTS"
COMMIT=e785e59e4275d8f69cdb745a2c45a1d02fd50414 # notofonts/notofonts.github.io
fetch() {
  local path="$1" sum="$2" name
  name="$(basename "$path")"
  [ -f "$name" ] || curl -fsSL --max-time 300 -o "$name" "https://raw.githubusercontent.com/notofonts/notofonts.github.io/$COMMIT/fonts/$path"
  echo "$sum  $name" | sha256sum -c -
}
fetch NotoSerifDevanagari/hinted/ttf/NotoSerifDevanagari-Regular.ttf e272d11d271c61a8d5d0f65764fd368ae53b9f9dabcce244a8941aa8f32ccc70
fetch NotoSerifDevanagari/hinted/ttf/NotoSerifDevanagari-Bold.ttf 0544878a7b09ea1dc16d9de1f7a1f8cf82beb255d66a287712bb05a24336bcc0
fetch NotoSerifThai/hinted/ttf/NotoSerifThai-Regular.ttf 747b5bb1fdd329850ddd3218d872a3d2a96ab0dd544f51e5300c6d1b12071b62
fetch NotoSerifThai/hinted/ttf/NotoSerifThai-Bold.ttf af3f64944248fe0dd9a37c0d2e8eed69930623d962eb5b2130fa81bb9e879dd1
fetch NotoSerifHebrew/hinted/ttf/NotoSerifHebrew-Regular.ttf dfd5a6aefe97a99f68fe43388342913d50bb9fbf6d3afc4d2c7725661bc4a2b1
fetch NotoSerifHebrew/hinted/ttf/NotoSerifHebrew-Bold.ttf 9dc92fcff313103397ec593cfda58e68f88ee71ff2d4a32aa9cff5a8b2725ea1

mktexlsr "$ROOT/texmf-local" >/dev/null
# compiles run in a read-only sandbox: build the font index once, here
luaotfload-tool --update --force --flush-lookups >/dev/null
echo "TeX languages ready: $(luaotfload-tool --find='Noto Serif Devanagari' 2>/dev/null | tail -1)"
