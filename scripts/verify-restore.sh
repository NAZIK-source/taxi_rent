#!/usr/bin/env bash
# Проверка восстановления: разворачивает дамп во ВРЕМЕННУЮ БД, сравнивает число строк со "живой" БД, удаляет временную.
#   DATABASE_URL=postgres://... bash scripts/verify-restore.sh backups/taxirent-XXXX.dump
# Код выхода != 0, если восстановление не удалось или данные не совпали.
set -euo pipefail
: "${DATABASE_URL:?нужна DATABASE_URL}"
dump="${1:?укажите файл дампа}"
tmp="restore_check_$$_$(date +%s)"
# Меняем только имя БД в URL; все параметры подключения после «?» (sslmode, sslrootcert, connect_timeout…) сохраняются.
with_db() { echo "$DATABASE_URL" | sed -E "s#/[^/?]+(\?.*)?\$#/$1\1#"; }
admin_url="$(with_db postgres)"
tmp_url="$(with_db "$tmp")"
if [ "${VERIFY_DRY_URLS:-}" = 1 ]; then echo "$admin_url"; echo "$tmp_url"; exit 0; fi
cleanup() { psql "$admin_url" -qc "DROP DATABASE IF EXISTS \"$tmp\"" >/dev/null 2>&1 || true; }
trap cleanup EXIT
psql "$admin_url" -qc "CREATE DATABASE \"$tmp\"" >/dev/null
pg_restore --no-owner --exit-on-error --dbname="$tmp_url" "$dump"
tables=$(psql "$tmp_url" -Atc "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1")
bad=0
for t in $tables; do
  a=$(psql "$DATABASE_URL" -Atc "SELECT count(*) FROM \"$t\"")
  b=$(psql "$tmp_url" -Atc "SELECT count(*) FROM \"$t\"")
  if [ "$a" != "$b" ]; then echo "РАСХОЖДЕНИЕ $t: live=$a restored=$b"; bad=1; fi
done
mig=$(psql "$tmp_url" -Atc "SELECT count(*) FROM schema_migrations")
[ "$mig" -ge 1 ] || { echo "в восстановленной БД нет миграций"; bad=1; }
n=$(echo "$tables" | wc -w)
[ "$bad" = 0 ] && echo "OK: восстановление проверено, таблиц: $n, миграций: $mig" || exit 1
