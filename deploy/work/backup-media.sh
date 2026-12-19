#!/usr/bin/env bash
# Резервная копия постоянного тома с фото (только ph/…; временные st/… и *.tmp не копируются).
#   bash deploy/work/backup-media.sh
# Создаёт в BACKUP_DIR три файла с одним именем: media-<время>.tar.gz, .sha256 (хэш архива), .manifest (sha256 каждого файла) и .meta (время начала).
# Исходные файлы не меняются: они неизменяемы (имя содержит хэш, запись атомарная), поэтому копия консистентна и без остановки сервиса.
# Независимая копия: задайте MEDIA_BACKUP_RSYNC=user@host:/путь/  — архив и служебные файлы будут отправлены туда (rsync через ssh).
#   Без неё копия лежит на том же сервере/диске и НЕ защищает от потери диска: скачайте её к себе (scp) и проверьте verify-media-restore.sh.
# Переменные для тестов и нестандартных путей: MEDIA_DIR, BACKUP_DIR, KEEP.
set -euo pipefail
MEDIA_DIR="${MEDIA_DIR:-/opt/taxirent-work/media}"
BACKUP_DIR="${BACKUP_DIR:-/opt/taxirent-work/backups}"
KEEP="${KEEP:-14}"
OUT_DIR="${OUT_DIR:-$BACKUP_DIR}"          # комплект БД+медиа (backup-set.sh) кладёт файлы в свой каталог с именем OUT_NAME=media
[[ "$KEEP" =~ ^[0-9]+$ ]] && [ "$KEEP" -ge 2 ] || { echo "KEEP: целое ≥ 2"; exit 2; }
[ -d "$MEDIA_DIR" ] || { echo "Нет каталога медиа: $MEDIA_DIR"; exit 1; }
mkdir -p "$OUT_DIR"; umask 077
NAME="${OUT_NAME:-media-$(date +%Y%m%d-%H%M%S)}"; OUT="$OUT_DIR/$NAME"
STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
cd "$MEDIA_DIR"
# список файлов: только ph/, обычные файлы, без временных
if [ -d ph ]; then find ph -type f ! -name '*.tmp' -print0 | LC_ALL=C sort -z > "$T/list"; else : > "$T/list"; fi
N="$(tr -cd '\0' < "$T/list" | wc -c)"
xargs -0 -r sha256sum -- < "$T/list" > "$T/manifest"
[ "$(wc -l < "$T/manifest")" -eq "$N" ] || { echo "Ошибка: манифест не совпал со списком файлов"; exit 1; }
tar --null -T "$T/list" -czf "$OUT.tar.gz.part" && mv "$OUT.tar.gz.part" "$OUT.tar.gz"
cp "$T/manifest" "$OUT.manifest"; echo "$STARTED" > "$OUT.meta"
( cd "$OUT_DIR" && sha256sum "$NAME.tar.gz" > "$NAME.tar.gz.sha256" )
# самопроверка архива: целый gzip, число файлов совпало с манифестом
gzip -t "$OUT.tar.gz"
[ "$(tar -tzf "$OUT.tar.gz" | wc -l)" -eq "$N" ] || { echo "Ошибка: в архиве не $N файлов"; exit 1; }
echo "Копия медиа: $OUT.tar.gz ($(du -h "$OUT.tar.gz" | cut -f1), файлов: $N)"
if [ -n "${MEDIA_BACKUP_RSYNC:-}" ]; then
  if rsync -a --partial -- "$OUT.tar.gz" "$OUT.tar.gz.sha256" "$OUT.manifest" "$OUT.meta" "$MEDIA_BACKUP_RSYNC"; then echo "Отправлено на $MEDIA_BACKUP_RSYNC"
  else echo "ОШИБКА: rsync на $MEDIA_BACKUP_RSYNC не удался. Локальная копия $OUT.* ЦЕЛА и сохранена, ротация пропущена."; exit 3; fi
else
  echo "ВНИМАНИЕ: независимая копия не настроена (MEDIA_BACKUP_RSYNC пуст). Скачайте $NAME.* на свой компьютер."
fi
# ротация одиночных копий: хранится KEEP последних наборов (комплекты ротирует backup-set.sh)
[ -n "${OUT_NAME:-}" ] || ls -1t "$BACKUP_DIR"/media-*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r f; do b="${f%.tar.gz}"; rm -f "$f" "$f.sha256" "$b.manifest" "$b.meta"; done
exit 0
