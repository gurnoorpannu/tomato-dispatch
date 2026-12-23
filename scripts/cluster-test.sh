#!/usr/bin/env bash
# Two instances share one load run, and all of Redis is wiped halfway through.
# Starts its own Redis on a spare port, so nothing else is touched.
set -euo pipefail
cd "$(dirname "$0")/.."
RP="${TEST_REDIS_PORT:-6390}"; A="${PORT_A:-3097}"; B="${PORT_B:-3098}"
DB="tomato_cluster_$$"
ADMIN_URL="${ADMIN_DATABASE_URL:-postgres://localhost:5432/postgres}"
export DATABASE_URL="${ADMIN_URL%/*}/$DB" REDIS_URL="redis://127.0.0.1:$RP" OFFER_TTL_SECONDS=10 EVAL_HOOKS=true DB_POOL=15
sql() { ADMIN_URL="$ADMIN_URL" node -e "import('pg').then(async({default:p})=>{const c=new p.Client(process.env.ADMIN_URL);await c.connect();await c.query(process.argv[1]);await c.end()})" "$1"; }
PIDS=()
cleanup() { for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; sql "DROP DATABASE IF EXISTS $DB WITH (FORCE)"; }
trap cleanup EXIT
redis-server --port "$RP" --bind 127.0.0.1 --save "" --logfile /dev/null & REDIS=$!
sql "CREATE DATABASE $DB"
until redis-cli -p "$RP" ping >/dev/null 2>&1; do sleep 0.1; done
for port in "$A" "$B"; do PORT=$port node src/main.ts & PIDS+=($!); done
PIDS+=("$REDIS")
for port in "$A" "$B"; do until curl -sf "localhost:$port/health" >/dev/null; do sleep 0.2; done; done

node scripts/simulate.ts --url "http://localhost:$A,http://localhost:$B" --orders 150 --riders 50 --seconds 22 --trip 2 --grace 40 & SIM=$!
sleep 11
echo ">>> wiping Redis: positions, queue, everything"
redis-cli -p "$RP" FLUSHALL
wait "$SIM"
