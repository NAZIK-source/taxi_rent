#!/usr/bin/env bash
# Проверка ВОССТАНОВЛЕНИЯ из ОДНОГО комплекта (backup-set.sh): дамп БД восстанавливается во ВРЕМЕННУЮ базу, фото из неё сверяются с медиа-архивом
# ТОГО ЖЕ комплекта (наличие и sha256 полного фото и миниатюры), затем база удаляется. Рабочая БД и рабочий каталог медиа не затрагиваются.
#   bash deploy/work/verify-backup-set.sh [каталог-комплекта]        (по умолчанию — самый свежий set-* в BACKUP_DIR)
# Переменные: BACKUP_DIR; DB_EXEC — префикс запуска клиентов PostgreSQL (по умолчанию docker compose … exec -T db; пусто = локальные psql/createdb),
# DB_USER (taxirent_work), SCRATCH_DB (имя временной базы, по умолчанию restore_check_<pid>; обязано начинаться с restore_check_).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/opt/taxirent-work/backups}"
D="${1:-$(ls -1d "$BACKUP_DIR"/set-* 2>/dev/null | sort | tail -1 || true)}"
[ -n "$D" ] && [ -d "$D" ] || { echo "Комплект не найден"; exit 1; }
DB_EXEC="${DB_EXEC-docker compose --env-file '$HERE/.env.work' -f '$HERE/docker-compose.work.yml' exec -T db}"
DB_USER="${DB_USER:-taxirent_work}"; SCRATCH="${SCRATCH_DB:-restore_check_$$}"
[[ "$SCRATCH" =~ ^restore_check_[a-z0-9_]+$ ]] || { echo "SCRATCH_DB должно быть restore_check_…"; exit 2; }
echo "Комплект: $D"
cat "$D/SET.info"
( cd "$D" && sha256sum -c --quiet SET.sha256 ) && echo "0. хэши всех файлов комплекта: ок" || { echo "ОШИБКА: комплект повреждён (SET.sha256)"; exit 1; }
LIST="$(mktemp)"; created=0
cleanup() { [ "$created" -eq 1 ] && bash -c "$DB_EXEC dropdb -U '$DB_USER' --if-exists '$SCRATCH'" >/dev/null 2>&1 || true; rm -f "$LIST"; }
trap cleanup EXIT
bash -c "$DB_EXEC createdb -U '$DB_USER' '$SCRATCH'"; created=1
gzip -dc "$D/db.sql.gz" | bash -c "$DB_EXEC psql -U '$DB_USER' -d '$SCRATCH' -v ON_ERROR_STOP=1 -q -o /dev/null" || { echo "ОШИБКА: дамп не восстанавливается"; exit 1; }
echo "A. дамп восстановлен во временную БД $SCRATCH"
bash -c "$DB_EXEC psql -U '$DB_USER' -d '$SCRATCH' -At -F ' ' -c \"SELECT storage_key, sha256 FROM photos WHERE storage_key IS NOT NULL UNION ALL SELECT thumb_key, thumb_sha256 FROM photos WHERE thumb_key IS NOT NULL\"" > "$LIST"
N="$(bash -c "$DB_EXEC psql -U '$DB_USER' -d '$SCRATCH' -At -c 'SELECT (SELECT count(*) FROM listings), (SELECT count(*) FROM photos)'")"
echo "B. в восстановленной БД (объявлений|фото): $N"
DB_LIST_CMD="cat '$LIST'" bash "$HERE/verify-media-restore.sh" "$D/media.tar.gz"
