#!/usr/bin/env bash
# Put InkTrace on a fresh Ubuntu 24.04 server, with HTTPS, in one go. As root:
#
#   curl -fsSL https://raw.githubusercontent.com/XuweiyiChen/InkTrace/main/scripts/deploy/setup-server.sh -o setup.sh
#   bash setup.sh inktrace.example.org     # a domain whose A record points at this server
#   bash setup.sh                          # no domain yet: <ip>.sslip.io, which points here by itself
#
# What it does (each step is skipped when already done, so it is safe to run again):
#   1. packages: PostgreSQL, bubblewrap (the LaTeX sandbox), Caddy (HTTPS), Node 22, pandoc
#   2. InkTrace in /opt/inktrace/app, run by the user `inktrace`
#   3. TeX Live 2026 in /opt/texlive (about 3 GB; 15 to 40 minutes), language packs, ACM fonts
#   4. the face check for signing (OpenCV and two small models), and matplotlib for figures
#   5. a database, and .env with fresh secrets (invite-only sign-up, behind the proxy)
#   6. systemd services, Caddy in front, a firewall letting in only SSH, HTTP and HTTPS
#   7. a nightly backup of the database and files to /opt/inktrace/backups
#   8. the agent's models: each person brings their own (an API key, or the agent on their
#      computer), so the server pays for nothing. INKTRACE_SERVER_AGENT=1 also installs
#      Claude Code here for everyone to use; you sign it in once afterwards.
#
# Options (environment): INKTRACE_REPO, INKTRACE_BRANCH, INKTRACE_TZ (time zone printed
# under signatures), TEXLIVE_MIRROR, INKTRACE_SOURCE (copy a local checkout instead of
# cloning, for tests), INKTRACE_TEX_SMALL=1 (a small TeX Live, for tests),
# INKTRACE_SERVER_AGENT=1 (the server offers its own Claude Code to everyone).
set -euo pipefail

DOMAIN=${1:-}
REPO=${INKTRACE_REPO:-https://github.com/XuweiyiChen/InkTrace.git}
BRANCH=${INKTRACE_BRANCH:-main}
HOME_DIR=/opt/inktrace
APP=$HOME_DIR/app
TL=/opt/texlive
PANDOC_VERSION=${PANDOC_VERSION:-3.14}
TEX_SMALL=${INKTRACE_TEX_SMALL:-0}
SERVER_AGENT=${INKTRACE_SERVER_AGENT:-0}
COLLECTIONS="basic bibtexextra binextra fontsrecommended langarabic langchinese langcjk langcyrillic langenglish langeuropean langfrench langgerman langgreek langitalian langjapanese langkorean langother langportuguese langspanish latex latexextra latexrecommended luatex mathscience pictures plaingeneric xetex"
[ "$TEX_SMALL" = 1 ] && COLLECTIONS="basic latex latexrecommended fontsrecommended luatex xetex"

step() { printf '\n\033[1;35m== %s\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
as_app() { runuser -u inktrace -- env HOME="$HOME_DIR" PATH="$HOME_DIR/.local/bin:/usr/local/bin:/usr/bin:/bin" bash -c "$1"; }
rand() { openssl rand -hex "${1:-24}"; }

[ "$(id -u)" = 0 ] || { echo "run as root (sudo bash $0 ...)" >&2; exit 1; }
. /etc/os-release
[ "${ID:-}" = ubuntu ] || note "warning: written for Ubuntu 24.04; this is ${PRETTY_NAME:-unknown}"
case "$(dpkg --print-architecture)" in
  amd64) ARCH=amd64; NODE_ARCH=x64; TL_ARCH=x86_64-linux ;;
  arm64) ARCH=arm64; NODE_ARCH=arm64; TL_ARCH=aarch64-linux ;;
  *) echo "unsupported architecture $(dpkg --print-architecture)" >&2; exit 1 ;;
esac
SYSTEMD=0
[ -d /run/systemd/system ] && SYSTEMD=1

if [ -z "$DOMAIN" ]; then
  IP=$(curl -4fsS --max-time 10 https://api.ipify.org || true)
  [ -n "$IP" ] || { echo "could not find this server's public address; pass a domain: bash $0 inktrace.example.org" >&2; exit 1; }
  DOMAIN="${IP//./-}.sslip.io"
  note "no domain given: using $DOMAIN (it resolves to $IP); run again with your own domain later"
fi

# ------------------------------------------------------------------ 1. packages
step "1/8 system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ca-certificates curl git openssl postgresql bubblewrap caddy ufw cron \
  python3 python3-venv perl wget xz-utils fontconfig unzip fonts-noto-cjk qpdf poppler-utils

if ! node --version 2>/dev/null | grep -q '^v22\.'; then
  note "Node 22 from nodejs.org (checksum verified)"
  work=$(mktemp -d)
  base=https://nodejs.org/dist/latest-v22.x
  curl -fsSL "$base/SHASUMS256.txt" -o "$work/SHASUMS256.txt"
  tarball=$(grep -oE "node-v22\.[0-9]+\.[0-9]+-linux-$NODE_ARCH\.tar\.xz" "$work/SHASUMS256.txt" | head -1)
  curl -fsSL "$base/$tarball" -o "$work/$tarball"
  (cd "$work" && grep " $tarball\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf /opt/node && mkdir -p /opt/node
  tar -xJf "$work/$tarball" -C /opt/node --strip-components=1
  ln -sf /opt/node/bin/node /opt/node/bin/npm /opt/node/bin/npx /usr/local/bin/
  rm -rf "$work"
fi
note "node $(node --version)"

if ! pandoc --version 2>/dev/null | head -1 | grep -q "pandoc $PANDOC_VERSION\$"; then
  deb="pandoc-$PANDOC_VERSION-1-$ARCH.deb"
  curl -fsSL "https://github.com/jgm/pandoc/releases/download/$PANDOC_VERSION/$deb" -o "/tmp/$deb"
  apt-get install -y -q "/tmp/$deb"
  rm -f "/tmp/$deb"
fi
note "$(pandoc --version | head -1)"

# ------------------------------------------------------------------ 2. the app
step "2/8 InkTrace in $APP"
id inktrace >/dev/null 2>&1 || useradd --system --create-home --home-dir "$HOME_DIR" --shell /bin/bash inktrace
chmod 750 "$HOME_DIR"
if [ -n "${INKTRACE_SOURCE:-}" ]; then
  mkdir -p "$APP"
  tar -C "$INKTRACE_SOURCE" --exclude=node_modules --exclude=dist --exclude=.env --exclude=data --exclude=logs -cf - . | tar -C "$APP" -xf -
  chown -R inktrace: "$APP"
elif [ -d "$APP/.git" ]; then
  as_app "cd '$APP' && git pull --ff-only"
else
  as_app "git clone --branch '$BRANCH' '$REPO' '$APP'"
fi
as_app "cd '$APP' && npm ci --no-audit --no-fund --loglevel=error && npm run build:web --silent"

# the LaTeX sandbox needs user namespaces; Ubuntu 24.04 restricts them unless bwrap has a profile
bwrap_ok() { runuser -u inktrace -- bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent true 2>/dev/null; }
if ! bwrap_ok; then
  if [ -d /etc/apparmor.d ] && ! grep -rlqs '/usr/bin/bwrap' /etc/apparmor.d/*; then
    cat > /etc/apparmor.d/inktrace-bwrap <<'EOF'
# InkTrace: let bubblewrap create the user namespace its LaTeX sandbox needs
abi <abi/4.0>,
include <tunables/global>
profile inktrace-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/inktrace-bwrap>
}
EOF
    apparmor_parser -r /etc/apparmor.d/inktrace-bwrap 2>/dev/null || true
  fi
  bwrap_ok || note "warning: bubblewrap cannot create a sandbox here; LaTeX will run without it (INKTRACE_SANDBOX=none)"
fi
SANDBOX=bwrap
bwrap_ok || SANDBOX=none

# ------------------------------------------------------------------ 3. TeX Live
step "3/8 TeX Live in $TL (this is the long one)"
if ! ls "$TL"/bin/*/latexmk >/dev/null 2>&1; then
  mirror=${TEXLIVE_MIRROR:-https://mirror.ctan.org/systems/texlive/tlnet}
  work=$(mktemp -d)
  curl -fsSL "$mirror/install-tl-unx.tar.gz" | tar -xz -C "$work" --strip-components=1
  {
    echo "selected_scheme scheme-custom"
    echo "TEXDIR $TL"
    echo "TEXMFLOCAL $TL/texmf-local"
    echo "TEXMFSYSVAR $TL/texmf-var"
    echo "TEXMFSYSCONFIG $TL/texmf-config"
    echo "binary_$TL_ARCH 1"
    for c in $COLLECTIONS; do echo "collection-$c 1"; done
    echo "tlpdbopt_install_docfiles 0"
    echo "tlpdbopt_install_srcfiles 0"
    echo "instopt_adjustpath 0"
  } > "$work/profile"
  perl "$work/install-tl" --profile="$work/profile" --location "$mirror"
  rm -rf "$work"
fi
TLBIN=$(ls -d "$TL"/bin/*/ | head -1)
TLBIN=${TLBIN%/}
if [ "$TEX_SMALL" != 1 ]; then
  # the -dev formats (% !TeX program = lualatex-dev), then language packs, ACM fonts and the LuaTeX font index
  "$TLBIN/tlmgr" install latex-base-dev l3kernel-dev latex-amsmath-dev latex-bin-dev latex-firstaid-dev latex-graphics-dev latex-lab-dev latex-tools-dev xelatex-dev || true
  bash "$APP/scripts/setup-tex.sh" "$TL"
fi
note "$("$TLBIN/tex" --version | head -1)"

# ------------------------------------------------------------------ 4. face check
step "4/8 face check for signing, figures"
mkdir -p "$HOME_DIR/face" "$HOME_DIR/figures" && chown inktrace: "$HOME_DIR/face" "$HOME_DIR/figures"
as_app "bash '$APP/scripts/setup-face.sh' '$HOME_DIR/face'"
as_app "bash '$APP/scripts/setup-figures.sh' '$HOME_DIR/figures'"

# ------------------------------------------------------------------ 5. database and .env
step "5/8 database and .env"
if [ "$SYSTEMD" = 1 ]; then systemctl enable --now postgresql >/dev/null; else service postgresql start >/dev/null; fi
ENV="$APP/.env"
if [ ! -f "$ENV" ]; then
  DB_PW=$(rand 16)
  if runuser -u postgres -- psql -tAc "select 1 from pg_roles where rolname = 'inktrace'" | grep -q 1; then
    runuser -u postgres -- psql -qc "alter role inktrace with login password '$DB_PW'"
  else
    runuser -u postgres -- psql -qc "create role inktrace with login password '$DB_PW'"
  fi
  runuser -u postgres -- psql -tAc "select 1 from pg_database where datname = 'inktrace'" | grep -q 1 || runuser -u postgres -- createdb -O inktrace inktrace
  umask 077
  cat > "$ENV" <<EOF
# written by scripts/deploy/setup-server.sh
INKTRACE_PORT=8787
INKTRACE_HOST=127.0.0.1
DATABASE_URL=postgres://inktrace:$DB_PW@127.0.0.1:5432/inktrace
INKTRACE_SECRET=$(rand)
INKTRACE_WORKER_TOKEN=$(rand)
INKTRACE_SERVER_URL=http://127.0.0.1:8787
INKTRACE_DATA_DIR=$HOME_DIR/data
INKTRACE_TEXLIVE_BIN=$TLBIN
INKTRACE_PANDOC=$(command -v pandoc)
INKTRACE_SANDBOX=$SANDBOX
INKTRACE_FACE_PYTHON=$HOME_DIR/face/venv/bin/python
INKTRACE_FACE_MODELS=$HOME_DIR/face/models
INKTRACE_FIGURE_PYTHON=$HOME_DIR/figures/venv/bin/python
# behind Caddy on this machine; sign-up only with an invite code or invite link (the first account excepted)
INKTRACE_TRUST_PROXY=1
INKTRACE_REGISTRATION=invite
EOF
  # the agent's models: people's own, unless this server offers Claude Code to everyone
  if [ "$SERVER_AGENT" = 1 ]; then echo "INKTRACE_AGENT_MODEL=claude-code" >> "$ENV"; else echo "INKTRACE_AGENT_MODELS=off" >> "$ENV"; fi
  [ -n "${INKTRACE_TZ:-}" ] && echo "INKTRACE_TZ=$INKTRACE_TZ" >> "$ENV"
  umask 022
  chown inktrace: "$ENV"
  chmod 600 "$ENV"
  note "wrote $ENV (mode 600)"
else
  note "$ENV exists; leaving it alone"
  # added in later versions
  grep -q '^INKTRACE_FIGURE_PYTHON=' "$ENV" || echo "INKTRACE_FIGURE_PYTHON=$HOME_DIR/figures/venv/bin/python" >> "$ENV"
fi
mkdir -p "$HOME_DIR/data" && chown inktrace: "$HOME_DIR/data" && chmod 700 "$HOME_DIR/data"

# ------------------------------------------------------------------ 6. services, HTTPS, firewall
step "6/8 services, HTTPS for $DOMAIN, firewall"
unit() {
  local name=$1 what=$2 after=$3
  cat > "/etc/systemd/system/inktrace-$name.service" <<EOF
[Unit]
Description=InkTrace $name
After=network-online.target postgresql.service $after
Wants=network-online.target postgresql.service

[Service]
User=inktrace
WorkingDirectory=$APP
EnvironmentFile=$APP/.env
Environment=HOME=$HOME_DIR
Environment=PATH=$HOME_DIR/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/local/bin/node --import tsx $what
Restart=always
RestartSec=3
NoNewPrivileges=yes
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF
}
unit server services/server/src/index.ts ""
unit worker services/agent-worker/src/index.ts inktrace-server.service
[ -f /etc/caddy/Caddyfile ] && [ ! -f /etc/caddy/Caddyfile.orig ] && cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.orig
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	encode zstd gzip
	reverse_proxy 127.0.0.1:8787
}
EOF
if [ "$SYSTEMD" = 1 ]; then
  systemctl daemon-reload
  systemctl enable --now inktrace-server inktrace-worker >/dev/null
  systemctl restart inktrace-server inktrace-worker
  systemctl enable --now caddy >/dev/null && systemctl reload caddy
  ufw allow OpenSSH >/dev/null && ufw allow 80/tcp >/dev/null && ufw allow 443/tcp >/dev/null && ufw --force enable >/dev/null
  note "firewall: $(ufw status | head -1)"
else
  note "no systemd here (a container?): units written, not started"
fi

# ------------------------------------------------------------------ 7. backups
step "7/8 nightly backups"
cat > /etc/cron.daily/inktrace-backup <<EOF
#!/bin/sh
# InkTrace: the database and the files (signing photos included), kept for 14 days.
# Copy $HOME_DIR/backups somewhere else too: a backup on the same disk is not enough.
set -e
d=$HOME_DIR/backups
mkdir -p "\$d" && chmod 700 "\$d"
stamp=\$(date +%F)
runuser -u postgres -- pg_dump -Fc inktrace > "\$d/db-\$stamp.dump"
tar -C $HOME_DIR -czf "\$d/files-\$stamp.tgz" --exclude=data/build --exclude=data/pdf --exclude=data/jobs data
find "\$d" -type f -mtime +14 -delete
EOF
chmod 755 /etc/cron.daily/inktrace-backup

# ------------------------------------------------------------------ 8. Claude Code
step "8/8 the agent's models"
if [ "$SERVER_AGENT" = 1 ]; then
  if ! as_app "command -v claude >/dev/null"; then
    as_app "curl -fsSL https://claude.ai/install.sh | bash" || note "could not install Claude Code; install it by hand as the user inktrace"
  fi
  as_app "command -v claude >/dev/null && claude --version" || true
else
  note "people bring their own: an API key, or the agent on their computer (avatar menu -> My connections)"
fi

# ------------------------------------------------------------------ done
ok=no
for _ in $(seq 1 40); do curl -fsS http://127.0.0.1:8787/healthz >/dev/null 2>&1 && ok=yes && break; sleep 1; done
cat <<EOF

InkTrace is set up.
  Address:      https://$DOMAIN   (the certificate arrives within a minute once DNS points here)
  Server up:    $ok
  First step:   open the address and register: the first account is yours. Everyone else
                signs up with an invite code you make (avatar menu -> Invite codes)
                or through an invite link from a project's Share button.
  The agent:    each person adds their own API key, or runs the agent on their computer
                (avatar menu -> My connections). With INKTRACE_SERVER_AGENT=1, sign the
                server's Claude Code in once:  sudo -iu inktrace claude   (then /login)
  Logs:         journalctl -u inktrace-server -f    (and -u inktrace-worker)
  Update:       sudo bash $0 $DOMAIN     (pulls the latest InkTrace and restarts)
  Backups:      $HOME_DIR/backups, nightly; copy them off this machine too.
EOF
