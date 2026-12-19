#!/usr/bin/env bash
# Проверка рабочего окружения. Токен бота и адрес чужого webhook не печатаются. На сервере:
#   STAGE=api bash deploy/work/smoke.sh   — этап A (без Telegram)      bash deploy/work/smoke.sh   — этап B (полная)
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
URL="${SITE:-https://taxirent.kz}"; FAIL=0
ok(){ echo "  [ok]   $1"; }; bad(){ echo "  [FAIL] $1"; FAIL=1; }
code(){ curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@"; }
js(){ python3 -c "import sys,json; d=json.load(sys.stdin); print($1)" 2>/dev/null; }

echo "== Контейнеры и память"
docker compose --env-file "$HERE/.env.work" -f "$HERE/docker-compose.work.yml" ps --format '{{.Service}} {{.Status}}' 2>/dev/null | sed 's/^/  /'
docker stats --no-stream --format '  {{.Name}}: {{.MemUsage}}' $(docker compose --env-file "$HERE/.env.work" -f "$HERE/docker-compose.work.yml" ps -q 2>/dev/null) 2>/dev/null
free -m | awk 'NR==2{print "  RAM: свободно/доступно " $4 "/" $7 " МБ"}'
[ "$(code http://127.0.0.1:3200/api/health)" = 200 ] && ok "API на 127.0.0.1:3200" || bad "API на 127.0.0.1:3200"
ss -tln | grep -qE '(0\.0\.0\.0|\*|\[::\]):3200\b' && bad "порт 3200 открыт наружу" || ok "порт 3200 только на loopback"
ss -tln | grep -qE '(0\.0\.0\.0|\*|\[::\]):5432\b' && bad "порт PostgreSQL открыт наружу" || ok "PostgreSQL наружу не открыт"

echo "== Сайт и API ($URL)"
[ "$(code "$URL/")" = 200 ] && ok "главная 200" || bad "главная"
[ "$(code "$URL/api/health")" = 200 ] && ok "/api/health" || bad "/api/health"
H="$(curl -s --max-time 15 "$URL/api/health")"; [ "$(printf '%s' "$H" | js 'd.get("db")')" = True ] && ok "БД отвечает" || bad "БД не отвечает"
[ "$(code "$URL/api/meta")" = 200 ] && ok "/api/meta" || bad "/api/meta"
L="$(curl -s --max-time 15 "$URL/api/listings?limit=1")"
TOTAL="$(printf '%s' "$L" | js 'd.get("total")')"; echo "  объявлений в каталоге: ${TOTAL:-?}"
PID="$(printf '%s' "$L" | js '(d["items"][0]["photo_ids"] or [""])[0] if d.get("items") else ""')"
if [ -n "${PID:-}" ]; then
  T="$(curl -s -o /dev/null -w '%{http_code} %{content_type}' --max-time 20 "$URL/api/photos/$PID")"
  [ "${T%% *}" = 200 ] && ok "фото $PID: $T" || bad "фото $PID: $T"
  C="$(curl -s -o /dev/null -D - --max-time 20 "$URL/api/photos/$PID" | tr -d '\r' | grep -i '^x-cache-status' || true)"; echo "  повторный запрос фото: ${C:-нет заголовка кэша}"
else echo "  (опубликованных объявлений с фото пока нет — проверка фото пропущена)"; fi
if [ "${STAGE:-full}" = api ]; then
  echo "== Webhook/Telegram: пропущено (этап A — приложение запущено без бота)"
else
echo "== Webhook Telegram"
G="$(code "$URL/telegram/webhook")"; [ "$G" = 403 ] && ok "GET закрыт (403)" || bad "GET /telegram/webhook вернул $G (ждали 403)"
P="$(code -X POST -H 'Content-Type: application/json' -d '{}' "$URL/telegram/webhook")"; { [ "$P" = 401 ] || [ "$P" = 403 ]; } && ok "POST без секрета отклонён ($P)" || bad "POST без секрета вернул $P (ждали 401/403; 404 = маршрут не проброшен)"
echo "== Telegram (без токена в выводе)"
bash "$HERE/check-bot.sh" | sed 's/^/  /'
fi
echo "== Файлы сайта (иконки)"
for f in favicon.svg favicon.ico favicon-48.png favicon-96.png favicon-192.png apple-touch-icon.png; do [ "$(code "$URL/$f")" = 200 ] && ok "/$f 200" || bad "/$f не отдаётся"; done
echo "== Индексация (INDEX=on — основной домен открыт, INDEX=off — закрыт; по умолчанию on)"
XR="$(curl -sI --max-time 10 "$URL/" | tr -d '\r' | grep -i '^x-robots-tag' || true)"; RB="$(curl -s --max-time 10 "$URL/robots.txt")"
if [ "${INDEX:-on}" = on ]; then
  [ -z "$XR" ] && ok "X-Robots-Tag нет" || bad "остался заголовок: $XR"
  printf '%s' "$RB" | grep -q '^Allow: /' && printf '%s' "$RB" | grep -q '^Disallow: /api/' && printf '%s' "$RB" | grep -q '^Sitemap: https://taxirent.kz/sitemap.xml' && ! printf '%s' "$RB" | grep -qx 'Disallow: /' && ok "robots.txt: Allow, закрыты /api/ и /telegram/, Sitemap" || bad "robots.txt не соответствует открытой политике"
  SM="$(curl -s --max-time 15 -D /tmp/.sm.h "$URL/sitemap.xml")"; grep -qi '^content-type: application/xml' /tmp/.sm.h && printf '%s' "$SM" | grep -q '<urlset' && ok "sitemap.xml: XML, $(printf '%s' "$SM" | grep -o '/car/?id=' | wc -l) объявлений" || bad "sitemap.xml не отдаётся как XML"; rm -f /tmp/.sm.h
  printf '%s' "$SM" | grep -q '/account/\|/place/\|/api/' && bad "в sitemap попали служебные адреса" || ok "в sitemap нет служебных адресов"
  [ "$(curl -s "$URL/account/" | grep -c 'name="robots" content="noindex')" -ge 1 ] && ok "/account/ — noindex" || bad "/account/ без noindex"
else
  [ -n "$XR" ] && ok "X-Robots-Tag: noindex (закрыто)" || bad "заголовка noindex нет, а домен должен быть закрыт"
  printf '%s' "$RB" | grep -qx 'Disallow: /' && ok "robots.txt: Disallow: /" || bad "robots.txt не закрывает сайт"
fi
echo; [ "$FAIL" = 0 ] && echo "ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ" || echo "ЕСТЬ ОШИБКИ"; exit "$FAIL"
