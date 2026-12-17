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

# ---- Проверка через nginx после reload ----
# После `reload` старые воркеры nginx ещё несколько десятков миллисекунд отвечают по СТАРОМУ конфигу (проверено на nginx 1.24),
# поэтому одиночный запрос сразу после reload ненадёжен. probe повторяется, пока не получит подтверждение от НОВОГО конфига.
APP_HEALTH_URL="${APP_HEALTH_URL:-http://127.0.0.1:3200/api/health}"   # само приложение (до nginx)
PROBE_URL="${PROBE_URL:-https://taxirent.kz/api/health}"
PROBE_RESOLVE="${PROBE_RESOLVE:-taxirent.kz:443:127.0.0.1}"   # идём на локальный nginx, не через DNS и внешнюю сеть
PROBE_TRIES="${PROBE_TRIES:-10}"
PROBE_SLEEP="${PROBE_SLEEP:-1}"           # пауза между попытками, секунд
PROBE_TIMEOUT="${PROBE_TIMEOUT:-5}"       # потолок одной попытки, секунд
PROBE_CURL_OPTS="${PROBE_CURL_OPTS:-}"    # только для тестов (например, -k для самоподписанного сертификата)
PROBE_REASON=""; PROBE_HEADERS=""
# Успех: HTTP 200 и в JSON ok=true и db=true. Печатает номер попытки и код. При неудаче в PROBE_REASON — точная причина последней попытки.
probe() {
  local i code body err hdr; PROBE_REASON=""
  local t; t="$(mktemp -d)"
  for ((i = 1; i <= PROBE_TRIES; i++)); do
    # shellcheck disable=SC2086
    code="$(curl -sS --noproxy '*' --max-time "$PROBE_TIMEOUT" --resolve "$PROBE_RESOLVE" $PROBE_CURL_OPTS -D "$t/h" -o "$t/b" -w '%{http_code}' "$PROBE_URL" 2>"$t/e")" || code="000"
    body="$(head -c 200 "$t/b" 2>/dev/null | tr -d '\r\n' | tr -c '[:print:]' '?')"
    if [ "$code" = 200 ] && printf '%s' "$body" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' && printf '%s' "$body" | grep -Eq '"db"[[:space:]]*:[[:space:]]*true'; then
      echo "  проверка $i/$PROBE_TRIES: HTTP $code, ok=true, db=true — подтверждено"; rm -rf "$t"; return 0
    fi
    if [ "$code" = 000 ]; then err="$(head -c 160 "$t/e" 2>/dev/null | tr -d '\r\n')"; PROBE_REASON="нет ответа за ${PROBE_TIMEOUT} с или ошибка соединения (${err:-без текста})"
    elif [ "$code" != 200 ]; then PROBE_REASON="HTTP $code вместо 200 (тело: ${body:-пусто})"
    else PROBE_REASON="HTTP 200, но тело не содержит ok=true и db=true (тело: ${body:-пусто})"; fi
    echo "  проверка $i/$PROBE_TRIES: HTTP $code — $PROBE_REASON"
    hdr="$(head -n 8 "$t/h" 2>/dev/null | tr -d '\r' | tr '\n' '|')"; PROBE_HEADERS="$hdr"
    [ "$i" -lt "$PROBE_TRIES" ] && sleep "$PROBE_SLEEP"
  done
  PROBE_REASON="за $PROBE_TRIES попыток (интервал ${PROBE_SLEEP} с) подтверждения нет; последняя попытка: $PROBE_REASON"
  rm -rf "$t"; return 1
}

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
