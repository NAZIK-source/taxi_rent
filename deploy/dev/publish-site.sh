#!/usr/bin/env bash
# Публикует site/ в новый релиз /var/www/taxirent-dev/releases/<commit> и атомарно переключает симлинк current.
# Предыдущий релиз запоминается в previous (для быстрого отката). Запускать из клона репозитория на сервере:  sudo bash deploy/dev/publish-site.sh
set -euo pipefail
ROOT="${DEV_WWW:-/var/www/taxirent-dev}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
REL="$ROOT/releases/$(git -C "$REPO" rev-parse --short HEAD)-$(date +%H%M%S)"
mkdir -p "$ROOT/releases" "$ROOT/demo/demo-photos"
cp -a "$REPO/site" "$REL"
cp -a "$REPO/deploy/dev/demo-photos/." "$ROOT/demo/demo-photos/"
[ -e "$ROOT/current" ] && ln -sfn "$(readlink -f "$ROOT/current")" "$ROOT/previous"
ln -sfn "$REL" "$ROOT/current.new" && mv -T "$ROOT/current.new" "$ROOT/current"
chmod -R a+rX "$ROOT"
echo "Опубликовано: $REL"
echo "previous -> $(readlink -f "$ROOT/previous" 2>/dev/null || echo '—')"
