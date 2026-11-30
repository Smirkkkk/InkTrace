#!/usr/bin/env bash
# Set up figures: a Python environment with matplotlib, in which each
# figure's plot.py turns its data.json into a PDF (in the same sandbox as TeX).
#   scripts/setup-figures.sh /opt/inktrace-figures
# then in .env:
#   INKTRACE_FIGURE_PYTHON=<dir>/venv/bin/python
set -euo pipefail
DIR="${1:?usage: setup-figures.sh <install dir>}"
mkdir -p "$DIR"
cd "$DIR"
PKGS=("matplotlib>=3.8,<4" "numpy>=1.26,<3")
if command -v uv >/dev/null || [ -x "$DIR/../uv/uv" ]; then
  UV=$(command -v uv || echo "$DIR/../uv/uv")
  [ -x venv/bin/python ] || "$UV" venv -q --python python3 venv
  "$UV" pip install -q --python venv/bin/python "${PKGS[@]}"
else
  # plain Python: python3 -m venv (Ubuntu: apt install python3-venv)
  [ -x venv/bin/python ] || python3 -m venv venv
  venv/bin/pip install -q --disable-pip-version-check "${PKGS[@]}"
fi
# the font list, built once here (every build would otherwise scan the fonts again)
mkdir -p mplconfig
MPLCONFIGDIR="$DIR/mplconfig" venv/bin/python -c "
import matplotlib; matplotlib.use('pdf')
from matplotlib import font_manager as fm
cjk = [f.name for f in fm.fontManager.ttflist if 'CJK' in f.name or f.name.startswith('Fandol')]
print('figure toolchain ready, matplotlib', matplotlib.__version__, '· CJK fonts:', ', '.join(sorted(set(cjk))[:4]) or 'none (install fonts-noto-cjk for Chinese, Japanese, Korean labels)')
"
