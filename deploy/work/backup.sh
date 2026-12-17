#!/usr/bin/env bash
# Дамп рабочей БД в /opt/taxirent-work/backups (вне git). Хранит 14 последних.   bash deploy/work/backup.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; D=/opt/taxirent-work/backups; mkdir -p "$D"; umask 077
F="$D/taxirent_work-$(date +%Y%m%d-%H%M%S).sql.gz"
docker compose --env-file "$HERE/.env.work" -f "$HERE/docker-compose.work.yml" exec -T db pg_dump -U taxirent_work taxirent_work | gzip > "$F"
[ -s "$F" ] && echo "Дамп: $F ($(du -h "$F" | cut -f1))"
ls -1t "$D"/*.sql.gz | tail -n +15 | xargs -r rm -f
