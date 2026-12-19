#!/usr/bin/env bash
# СОГЛАСОВАННЫЙ комплект резервной копии: дамп БД + архив медиа в одном каталоге set-<время>/.
#   bash deploy/work/backup-set.sh
# Согласованность: сначала снимается дамп БД, и только ПОТОМ архивируется медиа. Файл фото записывается ДО строки в БД и никогда не меняется и не
# удаляется (окончательные ph/… не удаляются никаким кодом), поэтому медиа из архива ⊇ файлов, на которые ссылается дамп: каждое фото из БД есть в копии.
# Фото, добавленные между дампом и архивом, попадут в архив без строки в дампе — это безвредный «лишний» файл.
# Независимая копия: MEDIA_BACKUP_RSYNC=user@host:/путь/ — каталог комплекта отправляется целиком (rsync), иначе скачайте set-… на свой компьютер.
# Сбой rsync: код возврата 3, локальный комплект остаётся, ротация не выполняется (не теряем старые копии, пока новая не ушла).
# Затем ОБЯЗАТЕЛЬНО: bash deploy/work/verify-backup-set.sh  (восстанавливает дамп во временную БД и сверяет с медиа из ТОГО ЖЕ комплекта).
# Переменные: BACKUP_DIR, MEDIA_DIR, KEEP, DB_DUMP_CMD (команда, пишущая дамп в stdout; по умолчанию docker compose + pg_dump).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/opt/taxirent-work/backups}"; KEEP="${KEEP:-14}"
[[ "$KEEP" =~ ^[0-9]+$ ]] && [ "$KEEP" -ge 2 ] || { echo "KEEP: целое ≥ 2"; exit 2; }
DB_DUMP_CMD="${DB_DUMP_CMD:-docker compose --env-file '$HERE/.env.work' -f '$HERE/docker-compose.work.yml' exec -T db pg_dump -U taxirent_work taxirent_work}"
mkdir -p "$BACKUP_DIR"; umask 077
SET="set-$(date +%Y%m%d-%H%M%S)"; D="$BACKUP_DIR/$SET"; mkdir "$D"
trap 'rc=$?; [ "$rc" -eq 0 ] || { echo "Комплект НЕ создан, удаляю неполный каталог $D"; rm -rf "$D"; }' EXIT
# метка «идёт копирование» в корне медиа: приложение в это время не удаляет файлы фото (стирание аккаунтов откладывается и повторяется само)
MEDIA_LOCK="${MEDIA_DIR:-/opt/taxirent-work/media}/.backup-in-progress"
[ -d "$(dirname "$MEDIA_LOCK")" ] && touch "$MEDIA_LOCK"
trap 'rc=$?; rm -f "$MEDIA_LOCK"; [ "$rc" -eq 0 ] || { echo "Комплект НЕ создан, удаляю неполный каталог $D"; rm -rf "$D"; }' EXIT
DB_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
bash -c "$DB_DUMP_CMD" | gzip > "$D/db.sql.gz"
[ -s "$D/db.sql.gz" ] && gzip -t "$D/db.sql.gz" || { echo "Дамп БД пуст или повреждён"; exit 1; }
[ "$(zcat "$D/db.sql.gz" | grep -c '^COPY public.photos ')" -ge 1 ] || { echo "В дампе нет таблицы photos"; exit 1; }
MEDIA_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
OUT_DIR="$D" OUT_NAME=media BACKUP_DIR="$BACKUP_DIR" MEDIA_DIR="${MEDIA_DIR:-/opt/taxirent-work/media}" MEDIA_BACKUP_RSYNC= bash "$HERE/backup-media.sh" | grep -v '^ВНИМАНИЕ'
printf 'db_dump_started=%s\nmedia_archive_started=%s\nhost=%s\n' "$DB_AT" "$MEDIA_AT" "$(hostname)" > "$D/SET.info"
( cd "$D" && sha256sum db.sql.gz media.tar.gz media.tar.gz.sha256 media.manifest media.meta SET.info > SET.sha256 )
rm -f "$MEDIA_LOCK"
echo "Комплект: $D"
# С этого места локальный комплект ЦЕЛ и готов: что бы ни случилось с отправкой, его нельзя удалять (снимаем очистку неполного каталога).
trap - EXIT; rm -f "$MEDIA_LOCK"
if [ -n "${MEDIA_BACKUP_RSYNC:-}" ]; then
  if rsync -a --partial -- "$D" "$MEDIA_BACKUP_RSYNC"; then echo "Отправлено на $MEDIA_BACKUP_RSYNC"
  else echo "ОШИБКА: rsync на $MEDIA_BACKUP_RSYNC не удался. Локальный комплект $D ЦЕЛ и сохранён (не удалён), старые комплекты не тронуты. Повторите отправку: rsync -a $D <назначение>"; exit 3; fi
else echo "ВНИМАНИЕ: независимая копия не настроена (MEDIA_BACKUP_RSYNC пуст). Скачайте каталог $SET на свой компьютер и проверьте там verify-backup-set.sh."; fi
ls -1d "$BACKUP_DIR"/set-* 2>/dev/null | sort -r | tail -n +$((KEEP + 1)) | xargs -r rm -rf
