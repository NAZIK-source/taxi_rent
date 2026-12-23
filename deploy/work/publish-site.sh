#!/usr/bin/env bash
# Публикует site/ в /var/www/taxirent/releases/<commit-время> и атомарно переключает симлинк current (previous — для отката).
# Демо-файлы и демо-фото сюда НЕ попадают: это отдельный каталог /var/www/taxirent (dev лежит в /var/www/taxirent-dev).
#   sudo bash deploy/work/publish-site.sh
set -euo pipefail
ROOT="${WORK_WWW:-/var/www/taxirent}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
if [ -n "$(git -C "$REPO" status --porcelain -- site)" ]; then
  echo "ВНИМАНИЕ: в site/ есть незакоммиченные правки (локальные изменения не из git):"; git -C "$REPO" status --short -- site
  [ "${ALLOW_DIRTY:-}" = 1 ] || { echo "Остановлено. Выясните, что это за правки (git diff), или запустите с ALLOW_DIRTY=1."; exit 1; }
fi
REL="$ROOT/releases/$(git -C "$REPO" rev-parse --short HEAD)-$(date +%H%M%S)"
mkdir -p "$ROOT/releases"
cp -a "$REPO/site" "$REL"
bash "$REPO/deploy/work/special-site.sh" "$REL" "${SPECIAL_ENV:-$REPO/deploy/work/.env.work}"
[ -e "$ROOT/current" ] && ln -sfn "$(readlink -f "$ROOT/current")" "$ROOT/previous"
ln -sfn "$REL" "$ROOT/current.new" && mv -T "$ROOT/current.new" "$ROOT/current"
chmod -R a+rX "$ROOT"
echo "Опубликовано: $REL"
echo "previous -> $(readlink -f "$ROOT/previous" 2>/dev/null || echo '—')"
