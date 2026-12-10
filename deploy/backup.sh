#!/usr/bin/env bash
# Logical backup of the Oja database (custom format, compressed), with retention and an optional off-site hook.
#   ./backup.sh                      # stack mode: dumps from the running `db` container (run from this folder)
#   DATABASE_URL=postgres://... ./backup.sh   # direct mode: any reachable Postgres (needs pg_dump 16+)
# Env: BACKUP_DIR (default ./backups) · KEEP_DAYS (default 14) · OFFSITE_CMD (e.g. 'rclone copy "$FILE" r2:oja-backups/')
# An untested backup is not a backup: run ./restore-check.sh on the newest file at least weekly.
set -euo pipefail
cd "$(dirname "$0")"
BACKUP_DIR="${BACKUP_DIR:-./backups}"; KEEP_DAYS="${KEEP_DAYS:-14}"
mkdir -p "$BACKUP_DIR"; umask 077
FILE="$BACKUP_DIR/oja-$(date -u +%Y%m%dT%H%M%SZ).dump"
if [ -n "${DATABASE_URL:-}" ]; then
  pg_dump --format=custom --no-owner --compress=6 "$DATABASE_URL" > "$FILE.partial"
else
  docker compose exec -T db pg_dump -U oja -d oja --format=custom --no-owner --compress=6 > "$FILE.partial"
fi
mv "$FILE.partial" "$FILE"
[ -s "$FILE" ] || { echo "backup is empty: $FILE" >&2; rm -f "$FILE"; exit 1; }
echo "backup ok: $FILE ($(du -h "$FILE" | cut -f1))"
if [ -n "${OFFSITE_CMD:-}" ]; then export FILE; bash -c "$OFFSITE_CMD" && echo "offsite copy ok"; fi
find "$BACKUP_DIR" -name 'oja-*.dump' -mtime +"$KEEP_DAYS" -delete
