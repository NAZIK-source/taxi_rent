#!/usr/bin/env bash
# Резервная копия БД (pg_dump, custom format) + ротация. Использование:
#   DATABASE_URL=postgres://... BACKUP_DIR=./backups KEEP=14 bash scripts/backup.sh
set -euo pipefail
: "${DATABASE_URL:?нужна DATABASE_URL}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
KEEP="${KEEP:-14}"
mkdir -p "$BACKUP_DIR"; chmod 700 "$BACKUP_DIR"
file="$BACKUP_DIR/taxirent-$(date -u +%Y%m%dT%H%M%SZ).dump"
umask 077
pg_dump --format=custom --no-owner --dbname="$DATABASE_URL" --file="$file.part"
pg_restore --list "$file.part" >/dev/null   # файл должен читаться
mv "$file.part" "$file"
ls -1t "$BACKUP_DIR"/taxirent-*.dump | tail -n +$((KEEP+1)) | xargs -r rm -f
echo "$file"
