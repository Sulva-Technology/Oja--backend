#!/usr/bin/env bash
# Boots the whole stack for the browser suite: migrates + seeds a database, starts the API (mock payments, console mail)
# and the three portals. Usage:  DATABASE_URL=postgresql://… ./stack.sh [start|stop]
# Expects the repos side by side (…/Oja--backend, …/Oja-Marketplace, …/Oja-worker-s-portal, …/Oja-Admin-portal),
# each with dependencies installed and, for the portals, already built with OJA_API_URL=http://localhost:3001/api/v1.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND="$(cd "$HERE/.." && pwd)"
ROOT="$(cd "$BACKEND/.." && pwd)"
RUN="${E2E_RUN_DIR:-$HERE/.run}"
mkdir -p "$RUN"

case "${1:-start}" in
  stop)
    for f in "$RUN"/*.pid; do [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null || true; done
    pkill -f next-server 2>/dev/null || true
    exit 0 ;;
esac

: "${DATABASE_URL:?set DATABASE_URL}"
export NODE_ENV=development PORT=3001
export JWT_SECRET="${JWT_SECRET:-e2e-only-jwt-secret-0123456789abcdef0123456789abcdef}"
export DATA_ENCRYPTION_KEY="${DATA_ENCRYPTION_KEY:-$(printf 'e%.0s' {1..64})}"
export CORS_ORIGINS=http://localhost:3000,http://localhost:3002,http://localhost:3003
export BUYER_PORTAL_URL=http://localhost:3000 WORKER_PORTAL_URL=http://localhost:3002 ADMIN_PORTAL_URL=http://localhost:3003
export PAYMENT_PROVIDER=mock MAIL_PROVIDER=console
export ADMIN_EMAIL=admin@oja.test ADMIN_PASSWORD=Admin12345pass
export THROTTLE_DISABLED=1

cd "$BACKEND"
[ -f dist/main.js ] || npm run build
npx prisma migrate deploy
node dist/seed.js
nohup node dist/main.js > "$RUN/api.log" 2>&1 < /dev/null & echo $! > "$RUN/api.pid"

start_portal() { # dir port
  (cd "$ROOT/$1" && OJA_API_URL=http://localhost:3001/api/v1 nohup npx next start -p "$2" > "$RUN/$1.log" 2>&1 < /dev/null & echo $! > "$RUN/$1.pid")
}
start_portal Oja-Marketplace 3000
start_portal Oja-worker-s-portal 3002
start_portal Oja-Admin-portal 3003
# The public landing page (optional): it refuses to start without its two portal URLs.
if [ -d "$ROOT/Oja-landing-page/.next" ]; then
  (cd "$ROOT/Oja-landing-page" && NEXT_PUBLIC_MARKETPLACE_URL=http://localhost:3000 NEXT_PUBLIC_WORKER_PORTAL_URL=http://localhost:3002 \
    nohup npx next start -p 3004 > "$RUN/landing.log" 2>&1 < /dev/null & echo $! > "$RUN/landing.pid")
fi

for url in http://localhost:3001/api/v1/health http://localhost:3000 http://localhost:3002 http://localhost:3003; do
  for _ in $(seq 1 60); do curl -fsS -o /dev/null "$url" && break; sleep 1; done
  curl -fsS -o /dev/null "$url" || { echo "stack did not come up: $url"; tail -n 30 "$RUN"/*.log; exit 1; }
done
echo "stack up. API log: $RUN/api.log"
