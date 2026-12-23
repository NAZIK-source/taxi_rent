#!/usr/bin/env bash
# Проверка миграции 023 на копии рабочей БД. Рабочая БД только читается (pg_dump).
# Копия поднимается в отдельном временном контейнере без сети и портов и удаляется после проверки.
#   ENV_DIR=<deploy/work рабочей копии с .env.work> bash deploy/work/check-migration-023.sh
# Скрипт можно запускать из отдельной копии ветки — выкладывать её не нужно.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
ENV_DIR="${ENV_DIR:-$HERE}"
C="tr-check023-$$"; T="$(mktemp -d)"; chmod 700 "$T"
trap 'docker rm -f -v "$C" >/dev/null 2>&1 || true; rm -rf "$T"' EXIT
# соль хэшей посетителей: только проверяем, что задана; значение не печатается
grep -qE '^VIEW_SALT=.{32,}' "$ENV_DIR/.env.work" && echo "VIEW_SALT: задан" || echo "ВНИМАНИЕ: VIEW_SALT в .env.work не задан или короче 32 символов"
docker compose --env-file "$ENV_DIR/.env.work" -f "$ENV_DIR/docker-compose.work.yml" exec -T db pg_dump -U taxirent_work --no-owner --no-privileges taxirent_work > "$T/dump.sql"
docker run -d --name "$C" --network none -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=copy postgres:16 >/dev/null
# -h 127.0.0.1: во время инициализации временный сервер слушает только сокет
for _ in $(seq 60); do docker exec "$C" pg_isready -q -h 127.0.0.1 -d copy && break; sleep 1; done
docker exec "$C" mkdir -p /w/db /w/deploy/work
docker cp "$ROOT/db/migrations" "$C:/w/db/migrations"; docker cp "$ROOT/db/rollback" "$C:/w/db/rollback"
docker cp "$HERE/check-023.sql" "$C:/w/deploy/work/check-023.sql"
docker exec -i "$C" psql -q -h 127.0.0.1 -U postgres -d copy -v ON_ERROR_STOP=1 < "$T/dump.sql" >/dev/null
echo "Уже применено: $(docker exec "$C" psql -h 127.0.0.1 -U postgres -d copy -Atc 'SELECT max(name) FROM schema_migrations')"
docker exec -w /w "$C" psql -h 127.0.0.1 -U postgres -d copy -f deploy/work/check-023.sql
