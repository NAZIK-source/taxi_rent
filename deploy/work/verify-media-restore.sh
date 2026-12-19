#!/usr/bin/env bash
# Проверка ВОССТАНОВЛЕНИЯ медиа из копии. Ничего не меняет в рабочем каталоге: архив распаковывается во временный каталог.
#   bash deploy/work/verify-media-restore.sh [путь/к/media-….tar.gz]      (по умолчанию — самый свежий в BACKUP_DIR)
# Проверяет: (1) хэш архива; (2) распаковка; (3) sha256 каждого файла по манифесту; (4) каждый файл — WebP; (5) каждое фото из БД,
# сохранённое до начала копии (stored_at ≤ время копии), есть в копии с тем же sha256 (полное и миниатюра). Код выхода 0 — всё цело.
# Переменные: BACKUP_DIR, DB_LIST_CMD (команда, печатающая строки «ключ sha256» всех файлов фото из БД; по умолчанию — docker compose + psql;
#   для неё подставляется метка времени копии в переменной CUTOFF), KEEP_TMP=1 (оставить распакованное для осмотра).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/opt/taxirent-work/backups}"
ARC="${1:-$(ls -1t "$BACKUP_DIR"/media-*.tar.gz 2>/dev/null | head -1 || true)}"
[ -n "$ARC" ] && [ -f "$ARC" ] || { echo "Копия не найдена (искали в $BACKUP_DIR)"; exit 1; }
B="${ARC%.tar.gz}"; fail=0; bad() { echo "ОШИБКА: $*"; fail=1; }
for f in "$ARC.sha256" "$B.manifest" "$B.meta"; do [ -f "$f" ] || { echo "Нет файла $f"; exit 1; }; done
CUTOFF="$(cat "$B.meta")"; export CUTOFF
echo "Копия: $ARC (начата $CUTOFF)"
( cd "$(dirname "$ARC")" && sha256sum -c --quiet "$(basename "$ARC").sha256" ) && echo "1. хэш архива: ок" || { bad "хэш архива не совпал"; exit 1; }
R="$(mktemp -d)"; [ "${KEEP_TMP:-0}" = 1 ] && echo "Распаковано в $R" || trap 'rm -rf "$R"' EXIT
tar -xzf "$ARC" -C "$R" || { bad "архив не распаковывается"; exit 1; }
echo "2. распаковка: ок"
total="$(wc -l < "$B.manifest")"; cnt="$(find "$R" -type f | wc -l)"
[ "$cnt" -eq "$total" ] || bad "в архиве $cnt файлов, в манифесте $total"
( cd "$R" && sha256sum -c --quiet "$B.manifest" 2>/dev/null ) && echo "3. sha256 всех файлов ($total): ок" || bad "есть файлы с неверным sha256"
nonweb=0
while IFS= read -r f; do [ "$(head -c 4 "$f")" = RIFF ] && [ "$(dd if="$f" bs=1 skip=8 count=4 2>/dev/null)" = WEBP ] || { nonweb=$((nonweb + 1)); echo "  не WebP: ${f#"$R"/}"; }; done < <(find "$R" -type f)
[ "$nonweb" -eq 0 ] && echo "4. все файлы — WebP: ок" || bad "файлов не WebP: $nonweb"
if [ -z "${DB_LIST_CMD:-}" ]; then
  DB_LIST_CMD="docker compose --env-file '$HERE/.env.work' -f '$HERE/docker-compose.work.yml' exec -T db psql -U taxirent_work -d taxirent_work -At -F ' ' -c \"SELECT storage_key, sha256 FROM photos WHERE storage_key IS NOT NULL AND stored_at <= '\$CUTOFF' UNION ALL SELECT thumb_key, thumb_sha256 FROM photos WHERE thumb_key IS NOT NULL AND stored_at <= '\$CUTOFF'\""
fi
LIST="$(mktemp)"; trap 'rm -f "$LIST"; [ "${KEEP_TMP:-0}" = 1 ] || rm -rf "$R"' EXIT
bash -c "$DB_LIST_CMD" > "$LIST" || { bad "не удалось получить список фото из БД"; exit 1; }
want=0; missing=0; diff=0
while read -r key sum; do
  [ -n "${key:-}" ] || continue; want=$((want + 1))
  if [ ! -f "$R/$key" ]; then missing=$((missing + 1)); echo "  нет в копии: $key"
  elif [ "$(sha256sum "$R/$key" | cut -d' ' -f1)" != "$sum" ]; then diff=$((diff + 1)); echo "  хэш отличается от БД: $key"; fi
done < "$LIST"
[ "$missing" -eq 0 ] && [ "$diff" -eq 0 ] && echo "5. фото из БД ($want файлов) есть в копии с теми же хэшами: ок" || bad "из $want файлов БД: нет в копии $missing, не совпал хэш $diff"
[ "$fail" -eq 0 ] && echo "ВОССТАНОВЛЕНИЕ ПРОВЕРЕНО: копия цела и покрывает БД" || echo "ПРОВЕРКА НЕ ПРОЙДЕНА"
exit "$fail"
