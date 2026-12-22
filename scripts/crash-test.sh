#!/usr/bin/env bash
# Kills the server with SIGKILL in the middle of a load run, restarts it, and lets the
# simulator check that no order was lost or given to two riders.
# Uses its own database and Redis namespace.
set -euo pipefail
cd "$(dirname "$0")/.."
export PORT="${PORT:-3099}" REDIS_PREFIX="crash-$$" OFFER_TTL_SECONDS=10 EVAL_HOOKS=true
DB="tomato_crash_$$"
ADMIN_URL="${ADMIN_DATABASE_URL:-postgres://localhost:5432/postgres}"
export DATABASE_URL="${ADMIN_URL%/*}/$DB"
sql() { ADMIN_URL="$ADMIN_URL" node -e "import('pg').then(async({default:p})=>{const c=new p.Client(process.env.ADMIN_URL);await c.connect();await c.query(process.argv[1]);await c.end()})" "$1"; }
sql "CREATE DATABASE $DB"
SERVER=""
cleanup() { [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null && wait "$SERVER" 2>/dev/null || true; sql "DROP DATABASE IF EXISTS $DB WITH (FORCE)"; }
trap cleanup EXIT
start() { node src/main.ts & SERVER=$!; until curl -sf "localhost:$PORT/health" >/dev/null; do sleep 0.2; done; }

start
node scripts/simulate.ts --url "http://localhost:$PORT" --orders 120 --riders 40 --seconds 24 --trip 2 --grace 40 & SIM=$!
for at in 8 16; do
  sleep 8
  echo ">>> kill -9 at ${at}s"
  kill -9 "$SERVER"; wait "$SERVER" 2>/dev/null || true
  sleep 1
  start
  echo ">>> back up"
done
wait "$SIM"
