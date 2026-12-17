# Общие настройки и откат nginx для switch-to-work.sh и rollback.sh. Подключается через source.
# Переменные можно переопределить (нужно для selftest.sh): NGINX_DIR, NGINX_BIN, SYSTEMCTL, STATE, CACHE_CONF, CERT, WWW.
NGINX_DIR="${NGINX_DIR:-/etc/nginx}"
NGINX_BIN="${NGINX_BIN:-nginx}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
STATE="${STATE:-/opt/taxirent-work/nginx-backup}"
CACHE_CONF="${CACHE_CONF:-$NGINX_DIR/conf.d/taxirent-cache.conf}"
# Новый конфиг ставится под ОТДЕЛЬНЫМ именем (.work): файл демо никогда не перезаписывается, даже если он называется taxirent.kz.
NEW_AV="$NGINX_DIR/sites-available/taxirent.kz.work"
NEW_EN="$NGINX_DIR/sites-enabled/taxirent.kz.work"

# Полный возврат к состоянию из бэкапа $1. Можно вызывать повторно (идемпотентно).
revert_nginx() {
  local B="$1"
  [ -f "$B/old.path" ] || { echo "Бэкап $B неполный (нет old.path) — автоматический откат невозможен"; return 1; }
  local OLD KIND; OLD="$(cat "$B/old.path")"; KIND="$(cat "$B/old.kind")"
  # 1. выключить рабочий конфиг (только наши файлы)
  rm -f "$NEW_EN"
  rm -f "$NEW_AV"
  # 2. вернуть прежний конфиг в прежнем виде
  if [ "$KIND" = symlink ]; then
    [ -e "$OLD" ] || [ -L "$OLD" ] || ln -s "$(cat "$B/old.linkto")" "$OLD"
  else
    [ -e "$OLD" ] || cp -a "$B/old.conf" "$OLD"
  fi
  # 3. вернуть прежнее состояние файла кэша
  if [ "$(cat "$B/cache.state")" = present ]; then cp -a "$B/cache.orig" "$CACHE_CONF"; else rm -f "$CACHE_CONF"; fi
  # 4. проверить и перезагрузить
  if ! "$NGINX_BIN" -t; then echo "ВНИМАНИЕ: после отката nginx -t не проходит. Бэкап: $B — вернуть вручную."; return 1; fi
  if ! "$SYSTEMCTL" reload nginx; then echo "ВНИМАНИЕ: после отката reload не удался. Проверьте: systemctl status nginx"; return 1; fi
  echo "nginx возвращён в прежнее состояние ($OLD)"
}
