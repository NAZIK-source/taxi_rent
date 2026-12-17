#!/usr/bin/env bash
# Заменяет демо-конфиг taxirent.kz рабочим. Принципы:
#  • файл демо НЕ перезаписывается и не редактируется: симлинк снимается / файл переносится в бэкап, рабочий конфиг ставится под именем taxirent.kz.work;
#  • отказ, если конфиг демо общий с другими доменами (в т.ч. dev) или с default_server;
#  • любая ошибка (nginx -t, reload, проверка через nginx) → автоматический возврат прежнего состояния (rollback.sh demo);
#  • повторный запуск безопасен: если рабочий конфиг уже включён, обновляется только он.
#   sudo bash deploy/work/switch-to-work.sh            — автоопределение файла демо
#   sudo OLD_CONF=/etc/nginx/sites-enabled/xxx bash deploy/work/switch-to-work.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"
WWW="${WWW:-/var/www/taxirent}"
CERT="${CERT:-/etc/letsencrypt/live/taxirent.kz/fullchain.pem}"
[ "${SKIP_ROOT_CHECK:-}" = 1 ] || [ "$(id -u)" = 0 ] || { echo "Запустите через sudo"; exit 1; }

curl -fsS --noproxy '*' --max-time 5 "$APP_HEALTH_URL" >/dev/null || { echo "Рабочее API на 127.0.0.1:3200 не отвечает — сначала поднимите стек"; exit 1; }
[ -e "$WWW/current/index.html" ] || { echo "Нет $WWW/current — сначала publish-site.sh"; exit 1; }
[ -r "$CERT" ] || { echo "Нет сертификата $CERT"; exit 1; }
SAN="$(openssl x509 -in "$CERT" -noout -ext subjectAltName 2>/dev/null | tr -d ' ' || true)"
case "$SAN" in *DNS:www.taxirent.kz*) ;; *) echo "ПРЕДУПРЕЖДЕНИЕ: сертификат не покрывает www.taxirent.kz (https://www будет с предупреждением браузера).";; esac
"$NGINX_BIN" -t >/dev/null 2>&1 || { echo "nginx -t не проходит ДО наших изменений — сначала почините nginx. Ничего не менялось."; "$NGINX_BIN" -t; exit 1; }

fail_revert() { echo "ОШИБКА, возвращаю прежнее состояние. Причина: $1"; revert_nginx "$B" || true; exit 1; }

# ---- повторный запуск: рабочий конфиг уже включён → обновляем только его (и файл кэша), при ошибке возвращаем ОБА прежних файла ----
if [ -L "$NEW_EN" ] && [ "$(readlink "$NEW_EN")" = "$NEW_AV" ] && [ -f "$STATE/last" ]; then
  B="$(cat "$STATE/last")"; echo "Рабочий конфиг уже включён — обновляю только его и файл кэша (бэкап демо: $B)"
  cp -a "$NEW_AV" "$B/work.prev"
  if [ -e "$CACHE_CONF" ]; then echo present > "$B/cache.work.state"; cp -a "$CACHE_CONF" "$B/cache.work.prev"; else echo absent > "$B/cache.work.state"; fi
  install -m 644 "$HERE/nginx/taxirent.kz.conf" "$NEW_AV"; install -m 644 "$HERE/nginx/taxirent-cache.conf" "$CACHE_CONF"
  WHY=""
  "$NGINX_BIN" -t || WHY="nginx -t не прошёл"
  [ -n "$WHY" ] || "$SYSTEMCTL" reload nginx || WHY="systemctl reload nginx завершился с ошибкой"
  [ -n "$WHY" ] || probe || WHY="проверка через nginx не подтвердилась: $PROBE_REASON"
  if [ -n "$WHY" ]; then
    echo "Обновление не удалось (причина: $WHY) — возвращаю предыдущие рабочий конфиг и файл кэша"
    cp -a "$B/work.prev" "$NEW_AV"
    if [ "$(cat "$B/cache.work.state")" = present ]; then cp -a "$B/cache.work.prev" "$CACHE_CONF"; else rm -f "$CACHE_CONF"; fi
    { "$NGINX_BIN" -t && "$SYSTEMCTL" reload nginx; } || echo "ВНИМАНИЕ: после возврата проверьте nginx вручную (systemctl status nginx)"
    exit 1
  fi
  echo "Обновлено."; exit 0
fi

# ---- какой файл заменяем ----
if [ -n "${OLD_CONF:-}" ]; then OLD="$OLD_CONF"; else
  mapfile -t FOUND < <(grep -lE 'server_name[[:space:]]+([^;]*[[:space:]])?taxirent\.kz([[:space:];])' "$NGINX_DIR"/sites-enabled/* "$NGINX_DIR"/conf.d/*.conf 2>/dev/null | grep -v "taxirent.kz.work" || true)
  [ "${#FOUND[@]}" = 1 ] || { echo "Нужно ровно одно совпадение, найдено ${#FOUND[@]}:"; printf '  %s\n' "${FOUND[@]:-}"; echo "Укажите вручную: sudo OLD_CONF=путь bash $0"; exit 1; }
  OLD="${FOUND[0]}"
fi
[ -e "$OLD" ] || { echo "Не найден $OLD"; exit 1; }
[ "$(readlink -f "$OLD")" != "$(readlink -f "$NEW_AV" 2>/dev/null || echo /nonexistent)" ] || { echo "OLD указывает на наш рабочий конфиг — отказ"; exit 1; }

# ---- отказ при общем конфиге (другие домены, default_server) ----
NAMES="$(sed 's/#.*//' "$(readlink -f "$OLD")" | grep -oE 'server_name[^;]*;' | sed 's/server_name//; s/;//' | tr -s ' \t\n' '\n' | grep -v '^$' | sort -u || true)"
EXTRA="$(printf '%s\n' "$NAMES" | grep -vxE 'taxirent\.kz|www\.taxirent\.kz' || true)"
if [ -n "$EXTRA" ] || [ -z "$NAMES" ]; then
  echo "ОТКАЗ: конфиг $OLD (реально: $(readlink -f "$OLD")) не принадлежит только taxirent.kz."
  echo "Найденные server_name, кроме taxirent.kz/www: ${EXTRA:-(не найдено ни одного server_name)}"
  echo "Общий файл заменять нельзя: он затронул бы другие проекты. Разнесите по отдельным файлам вручную и повторите."; exit 1
fi
if sed 's/#.*//' "$(readlink -f "$OLD")" | grep -qE 'listen[^;]*default_server'; then
  echo "ОТКАЗ: в $OLD есть default_server — после замены он пропал бы у других доменов. Ничего не менялось."; exit 1
fi
echo "Заменяю: $OLD"
BASE="$(curl -s --noproxy '*' --max-time 5 -o /dev/null -w '%{http_code}' --resolve "$PROBE_RESOLVE" $PROBE_CURL_OPTS "$PROBE_URL" 2>/dev/null || true)"
echo "Ответ прежнего (демо) конфига на $PROBE_URL до переключения: HTTP ${BASE:-000}"

# ---- бэкап состояния ДО изменений ----
B="$STATE/$(date +%Y%m%d-%H%M%S)"; mkdir -p "$B"
echo "$OLD" > "$B/old.path"
if [ -L "$OLD" ]; then echo symlink > "$B/old.kind"; readlink "$OLD" > "$B/old.linkto"; cp -aL "$OLD" "$B/old.conf"; else echo file > "$B/old.kind"; cp -a "$OLD" "$B/old.conf"; fi
if [ -e "$CACHE_CONF" ]; then echo present > "$B/cache.state"; cp -a "$CACHE_CONF" "$B/cache.orig"; else echo absent > "$B/cache.state"; fi
echo "$B" > "$STATE/last"

mkdir -p "$(dirname "$CACHE_CONF")" "$NGINX_DIR/sites-available" "$NGINX_DIR/sites-enabled" "${CACHE_DIR:-/var/cache/nginx/taxirent_photos}" /var/www/letsencrypt 2>/dev/null || true
install -m 644 "$HERE/nginx/taxirent-cache.conf" "$CACHE_CONF"
install -m 644 "$HERE/nginx/taxirent.kz.conf" "$NEW_AV"
# выключаем демо: снимаем симлинк (целевой файл остаётся нетронутым) или переносим файл в бэкап
rm -f "$OLD"       # для симлинка исчезает только ссылка; содержимое прежнего конфига уже сохранено в $B/old.conf
ln -s "$NEW_AV" "$NEW_EN"

"$NGINX_BIN" -t || fail_revert "nginx -t не прошёл с новым конфигом (сообщение nginx выше)"
"$SYSTEMCTL" reload nginx || fail_revert "systemctl reload nginx завершился с ошибкой (код $?)"
echo "Reload выполнен. Проверяю $PROBE_URL через nginx (до $PROBE_TRIES попыток; старые воркеры могут отвечать ещё доли секунды):"
probe || fail_revert "после reload $PROBE_URL через nginx не подтвердился: $PROBE_REASON${PROBE_HEADERS:+ | заголовки последнего ответа: $PROBE_HEADERS}"
echo "Готово: nginx перезагружен, /api/health через nginx отвечает. Бэкап прежнего состояния: $B"
echo "Откат: sudo bash deploy/work/rollback.sh demo      Дальше: bash deploy/work/smoke.sh"
