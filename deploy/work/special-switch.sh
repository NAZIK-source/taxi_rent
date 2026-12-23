#!/usr/bin/env bash
# Открыть или закрыть раздел спецтехники: флаг, приложение, меню, sitemap, индексация. При сбое — возврат прежнего состояния.
#   sudo bash deploy/work/special-switch.sh on|off
# FORCE=1 — открыть, даже если опубликованных объявлений меньше 10.
set -Eeuo pipefail
MODE="${1:-}"; case "$MODE" in on) V=true;; off) V=false;; *) echo "Использование: special-switch.sh on|off"; exit 2;; esac
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
WWW="${WWW:-/var/www/taxirent}"; SITE="${SITE:-https://taxirent.kz}"; APP="${APP_URL:-http://127.0.0.1:3200}"; ENVF="$HERE/.env.work"
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$REPO"
dc() { docker compose --env-file "$ENVF" -f "$HERE/docker-compose.work.yml" "$@"; }
die() { echo "ОСТАНОВЛЕНО: $*" >&2; exit 1; }
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@" || true; }
healthy() { for _ in $(seq "${TRIES:-30}"); do [ "$(code "$APP/api/health")" = 200 ] && return 0; sleep 2; done; return 1; }
[ -f "$ENVF" ] || die "нет $ENVF"
[ "$(code "$APP/api/health")" = 200 ] || die "приложение нездорово, ничего не изменено"
OLDSITE="$(readlink -f "$WWW/current")"; [ -d "$OLDSITE" ] || die "нет текущего релиза сайта"
if [ "$MODE" = on ]; then
  N="$(dc exec -T db psql -U taxirent_work -d taxirent_work -Atc "SELECT count(*) FROM listings WHERE section='special' AND status='active'")"
  echo "опубликованных объявлений спецтехники: $N"
  [ "$N" -ge 10 ] || [ "${FORCE:-}" = 1 ] || die "меньше 10 объявлений (ориентир 10–15). Если открывать сейчас — FORCE=1"
fi
BAK="$(mktemp)"; cat "$ENVF" > "$BAK"; chmod 600 "$BAK"; OK=0
undo() {
  if [ "$OK" != 1 ]; then
    set +e; echo "!! СБОЙ — возвращаю прежнее состояние"
    cat "$BAK" > "$ENVF"; dc up -d --no-build --no-deps app
    ln -sfn "$OLDSITE" "$WWW/current.new" && mv -T "$WWW/current.new" "$WWW/current"
    healthy && echo "!! Прежнее состояние восстановлено" || echo "!! Приложение не отвечает — проверьте логи"
  fi
  rm -f "$BAK"
}
trap undo EXIT
trap 'exit 1' INT TERM HUP
# cat > сохраняет владельца и права файла
{ grep -v '^SPECIAL_PUBLIC=' "$BAK"; echo "SPECIAL_PUBLIC=$V"; } > "$ENVF"
dc up -d --no-build --no-deps app
healthy || die "приложение не отвечает"
bash "$HERE/publish-site.sh"
# тело страницы — в переменную, без конвейера (curl | grep -q при pipefail даёт ложные срабатывания из-за SIGPIPE); сбой загрузки = остановка
fetch() { local b; b="$(curl -fsS --max-time 15 "$1")" || return 1; printf '%s' "$b"; }
META="$(fetch "$SITE/api/special/meta")" || die "не загрузился /api/special/meta"
[[ "$META" == *"\"open\":$V"* ]] || die "API не видит новое состояние"
[ "$(code "$SITE/special/")" = 200 ] || die "/special/ не открывается"
SPG="$(fetch "$SITE/special/")" || die "не загрузился /special/"
HOME_PG="$(fetch "$SITE/")" || die "не загрузилась главная"
if [ "$MODE" = on ]; then
  [[ "$SPG" != *'content="noindex'* ]] || die "на /special/ остался noindex"
  [[ "$HOME_PG" == *'href="/special/"'* ]] || die "нет пункта меню"
else
  [[ "$SPG" == *'content="noindex'* ]] || die "на /special/ нет noindex"
  bash "$HERE/rollback.sh" cache   # чтобы фото закрытого раздела не остались в кэше nginx
fi
OK=1
echo "ГОТОВО: SPECIAL_PUBLIC=$V. Индексация всего сайта управляется отдельно (indexing.sh)."
