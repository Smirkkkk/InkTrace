#!/usr/bin/env bash
# Start / stop the M0 stack on a dev box: PostgreSQL (docker), server, agent worker.
#   scripts/run.sh up | down | restart | status | logs
# Set INKTRACE_NODE_HOME to a Node 22 install if node is not on PATH.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -n "${INKTRACE_NODE_HOME:-}" ] && export PATH="$INKTRACE_NODE_HOME/bin:$PATH"
mkdir -p logs

start() {
  local name=$1; shift
  if [ -f "logs/$name.pid" ] && kill -0 "$(cat "logs/$name.pid")" 2>/dev/null; then
    echo "$name already running (pid $(cat "logs/$name.pid"))"; return
  fi
  nohup "$@" >>"logs/$name.log" 2>&1 &
  echo $! >"logs/$name.pid"
  echo "$name started (pid $!)"
}

stop() {
  local name=$1
  if [ -f "logs/$name.pid" ]; then
    kill "$(cat "logs/$name.pid")" 2>/dev/null && echo "$name stopped" || true
    rm -f "logs/$name.pid"
  fi
}

case "${1:-up}" in
  up)
    [ -f .env ] || scripts/dev-env.sh
    set -a; . ./.env; set +a
    docker compose up -d --wait db
    [ -d apps/web/dist ] || npm run build:web
    start server node --import tsx services/server/src/index.ts
    for _ in $(seq 1 40); do
      curl -fsS "http://127.0.0.1:${INKTRACE_PORT:-8787}/healthz" >/dev/null 2>&1 && break
      sleep 0.5
    done
    start worker node --import tsx services/agent-worker/src/index.ts
    echo "open http://127.0.0.1:${INKTRACE_PORT:-8787} (through an SSH tunnel if remote)"
    ;;
  down)
    stop worker; stop server
    if [ "${2:-}" = "--db" ]; then docker compose down; fi
    ;;
  restart)
    "$0" down; "$0" up
    ;;
  status)
    for n in server worker; do
      if [ -f "logs/$n.pid" ] && kill -0 "$(cat "logs/$n.pid")" 2>/dev/null; then echo "$n: running (pid $(cat "logs/$n.pid"))"; else echo "$n: stopped"; fi
    done
    docker compose ps --format '{{.Name}}: {{.Status}}' db || true
    ;;
  logs)
    tail -n "${2:-50}" logs/server.log logs/worker.log
    ;;
  *)
    echo "usage: $0 up|down [--db]|restart|status|logs [n]"; exit 2
    ;;
esac
