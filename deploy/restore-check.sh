#!/usr/bin/env bash
# Proves a backup is restorable: restores it into a throw-away database and checks that the core tables have rows.
#   ./restore-check.sh backups/oja-XXXX.dump          # stack mode (uses the `db` container)
#   ADMIN_DATABASE_URL=postgres://postgres:pw@host:5432/postgres ./restore-check.sh file.dump   # direct mode
# It never touches the live database. To really restore after a disaster, see DEPLOY.md ("Restoring").
set -euo pipefail
cd "$(dirname "$0")"
FILE="${1:?usage: restore-check.sh <backup.dump>}"; [ -s "$FILE" ] || { echo "no such backup: $FILE" >&2; exit 1; }
SCRATCH="oja_restore_check_$$"
if [ -n "${ADMIN_DATABASE_URL:-}" ]; then
  q() { psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -qAt "$@"; }
  base="${ADMIN_DATABASE_URL%/*}"
  q -c "CREATE DATABASE $SCRATCH"
  trap 'q -c "DROP DATABASE IF EXISTS $SCRATCH" >/dev/null' EXIT
  pg_restore --no-owner --exit-on-error -d "$base/$SCRATCH" "$FILE"
  count() { psql "$base/$SCRATCH" -qAt -c "SELECT count(*) FROM \"$1\""; }
else
  dbx() { docker compose exec -T db "$@"; }
  dbx psql -U oja -d postgres -v ON_ERROR_STOP=1 -qAt -c "CREATE DATABASE $SCRATCH"
  trap 'dbx psql -U oja -d postgres -qAt -c "DROP DATABASE IF EXISTS $SCRATCH" >/dev/null' EXIT
  dbx pg_restore -U oja --no-owner --exit-on-error -d "$SCRATCH" < "$FILE"
  count() { dbx psql -U oja -d "$SCRATCH" -qAt -c "SELECT count(*) FROM \"$1\""; }
fi
users=$(count User); cats=$(count ServiceCategory); mig=$(count _prisma_migrations)
echo "restored OK: users=$users categories=$cats migrations=$mig"
[ "$cats" -gt 0 ] && [ "$mig" -gt 0 ] || { echo "restore looks empty — do not trust this backup" >&2; exit 1; }
