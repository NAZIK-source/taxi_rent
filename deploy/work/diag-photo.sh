#!/usr/bin/env bash
# Диагностика фото в рабочем контейнере (только чтение, ничего не меняет и не публикует). Токен, file_id и адреса не выводятся.
#   bash deploy/work/diag-photo.sh 1        # 1 = ID фото из /api/listings → photo_ids
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; cd "$HERE"
ID="${1:?Укажите ID фото: bash diag-photo.sh 1}"
[[ "$ID" =~ ^[0-9]+$ ]] || { echo "ID фото — число"; exit 2; }
docker compose --env-file .env.work -f docker-compose.work.yml exec -T -e PHOTO_ID="$ID" app node --input-type=module - < "$HERE/diag-photo.mjs"
