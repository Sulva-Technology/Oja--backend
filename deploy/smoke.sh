#!/usr/bin/env bash
# Post-deploy smoke test: run it after every deploy, from anywhere. Exits non-zero on the first failing group.
#   DOMAIN=example.com ./smoke.sh                      # checks https://{,app.,partners.,admin.,api.}example.com
#   LANDING_URL=.. BUYER_URL=.. WORKER_URL=.. ADMIN_URL=.. API_URL=.. ./smoke.sh   # explicit (e.g. local)
# API_PUBLIC=0 skips the "API edge exposes only webhook+health" checks (local stacks where the API is open on purpose).
set -uo pipefail
if [ -n "${DOMAIN:-}" ]; then
  LANDING_URL=${LANDING_URL:-https://$DOMAIN}; BUYER_URL=${BUYER_URL:-https://app.$DOMAIN}
  WORKER_URL=${WORKER_URL:-https://partners.$DOMAIN}; ADMIN_URL=${ADMIN_URL:-https://admin.$DOMAIN}; API_URL=${API_URL:-https://api.$DOMAIN}
fi
: "${LANDING_URL:?}" "${BUYER_URL:?}" "${WORKER_URL:?}" "${ADMIN_URL:?}" "${API_URL:?}"
API_PUBLIC=${API_PUBLIC:-1}
fails=0
ok()   { printf '  ✓ %s\n' "$1"; }
bad()  { printf '  ✗ %s\n' "$1"; fails=$((fails+1)); }
code() { curl -s -o /dev/null -m 15 -w '%{http_code}' "$@"; }
hdrs() { curl -sI -m 15 "$@"; }
expect() { local want=$1 got=$2 what=$3; [ "$got" = "$want" ] && ok "$what" || bad "$what (wanted $want, got $got)"; }

echo "Public sites"
for pair in "landing:$LANDING_URL" "buyer:$BUYER_URL" "worker:$WORKER_URL" "admin:$ADMIN_URL"; do
  name=${pair%%:*}; url=${pair#*:}
  expect 200 "$(code "$url/")" "$name serves $url/"
  h=$(hdrs "$url/")
  echo "$h" | grep -qi '^content-security-policy:' && ok "$name sends a Content-Security-Policy" || bad "$name has no CSP"
  echo "$h" | grep -qi '^x-powered-by:' && bad "$name leaks X-Powered-By" || ok "$name hides X-Powered-By"
  case "$url" in https://*) echo "$h" | grep -qi '^strict-transport-security:' && ok "$name sends HSTS" || bad "$name has no HSTS" ;; esac
  echo "$h" | grep -qi '^set-cookie:' && bad "$name sets a cookie on a public page" || ok "$name sets no cookie on public pages"
done
expect 200 "$(code "$LANDING_URL/terms")" "landing /terms"
expect 200 "$(code "$LANDING_URL/privacy")" "landing /privacy"

echo "Session proxy (CSRF)"
for pair in "buyer:$BUYER_URL" "worker:$WORKER_URL" "admin:$ADMIN_URL"; do
  name=${pair%%:*}; url=${pair#*:}
  expect 403 "$(code -X POST "$url/api/oja/auth/logout")" "$name proxy rejects a POST without X-Oja-Client"
  expect 403 "$(code -X POST -H 'X-Oja-Client: web' -H 'Origin: https://evil.example' "$url/api/oja/auth/logout")" "$name proxy rejects a foreign Origin"
  expect 401 "$(code "$url/api/oja/users/me")" "$name proxy: no session -> 401"
done

echo "API"
expect 200 "$(code "$API_URL/api/v1/health")" "liveness"
r=$(curl -s -m 15 "$API_URL/api/v1/health/ready"); echo "$r" | grep -q '"ok"' && ok "readiness (database reachable)" || bad "readiness: $r"
expect 401 "$(code -X POST -H 'Content-Type: application/json' -d '{"event":"charge.success"}' "$API_URL/api/v1/payments/webhook")" "payment webhook rejects an unsigned call"
if [ "$API_PUBLIC" = 1 ]; then
  for p in /api/v1/auth/me /api/v1/admin/users /api/docs /api/v1/workers; do expect 404 "$(code "$API_URL$p")" "edge hides $p"; done
fi

echo "Transport"
case "$BUYER_URL" in https://*)
  expect 301 "$(code --max-redirs 0 "http://${BUYER_URL#https://}/")" "http redirects to https" 2>/dev/null || true
  curl -s -o /dev/null -m 15 "$BUYER_URL/" && ok "TLS certificate is valid" || bad "TLS certificate not trusted" ;;
esac
echo
[ "$fails" -eq 0 ] && echo "SMOKE PASSED" || { echo "SMOKE FAILED ($fails)"; exit 1; }
