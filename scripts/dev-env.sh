#!/usr/bin/env bash
# Create .env with random secrets for local development. Never overwrites.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -f .env ]; then
  echo ".env already exists; leaving it alone"
  exit 0
fi
rand() { openssl rand -hex "${1:-24}"; }
DB_PW=$(rand 16)
PORT=${INKTRACE_PORT:-8787}
DB_PORT=${INKTRACE_DB_PORT:-55432}
umask 077
cat > .env <<EOF
INKTRACE_PORT=$PORT
INKTRACE_HOST=127.0.0.1
INKTRACE_DB_PORT=$DB_PORT
INKTRACE_DB_PASSWORD=$DB_PW
DATABASE_URL=postgres://inktrace:$DB_PW@127.0.0.1:$DB_PORT/inktrace
INKTRACE_SECRET=$(rand)
INKTRACE_WORKER_TOKEN=$(rand)
INKTRACE_SERVER_URL=http://127.0.0.1:$PORT
INKTRACE_AGENT_STEP_MS=700
EOF
echo "wrote .env (mode 600)"
