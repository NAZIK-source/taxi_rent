#!/usr/bin/env bash
# Проверка рабочего окружения. По умолчанию INDEX=off (безопасный режим: ждём, что домен ЗАКРЫТ от индексации). После осознанного открытия индексации запускать с INDEX=on. Токен бота и адрес чужого webhook не печатаются. На сервере:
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
echo "== SEO-файлы, юридические страницы, карточка"
CT(){ curl -s -o /dev/null -w '%{content_type}' --max-time 15 "$1"; }
for f in icon-512.png assets/img/og-default.jpg; do [ "$(code "$URL/$f")" = 200 ] && ok "/$f 200" || bad "/$f не отдаётся"; done
[ "$(code "$URL/manifest.webmanifest")" = 200 ] && [[ "$(CT "$URL/manifest.webmanifest")" == application/manifest+json* ]] && ok "manifest.webmanifest 200, application/manifest+json" || bad "manifest.webmanifest: код/Content-Type ($(CT "$URL/manifest.webmanifest"))"
for pg in privacy terms delete-account cars; do [ "$(code "$URL/$pg/")" = 200 ] && ok "/$pg/ 200" || bad "/$pg/ не отдаётся"; done
# Страница сначала в переменную: `curl | grep -q` под pipefail даёт ложный код (grep выходит по первому совпадению, curl получает SIGPIPE, код 23)
PRIV="$(curl -s --max-time 15 "$URL/privacy/")"
grep -q 'id="analytics"' <<<"$PRIV" && ok "политика: раздел про аналитику" || bad "в политике нет раздела про аналитику (id=analytics)"
HOMEP="$(curl -s --max-time 15 "$URL/")"
grep -qi 'googletagmanager.com' <<<"$HOMEP" && bad "Google-скрипт вшит в HTML (должен грузиться только после согласия)" || ok "в HTML нет прямой загрузки Google (только после согласия, analytics.js)"
# Альтернативный адрес шаблона не должен отдавать пустую заготовку 200: только редирект на канонический /car/?id=…
ALT="$(curl -s -o /dev/null -D - --max-time 10 "$URL/car/index.html?id=999" | tr -d '\r')"; AC="$(printf '%s' "$ALT" | head -1 | awk '{print $2}')"
{ [ "$AC" = 301 ] && printf '%s' "$ALT" | grep -qi '^location: .*/car/?id=999'; } && ok "/car/index.html?id=999 → 301 на /car/?id=999" || bad "/car/index.html?id=999 → $AC (ждали 301 на каноническую карточку)"
for bad_id in 999999999 abc ""; do
  H="$(curl -s -o /tmp/.car404.b -D - --max-time 15 "$URL/car/?id=$bad_id" | tr -d '\r')"; C="$(printf '%s' "$H" | head -1 | awk '{print $2}')"
  { [ "$C" = 404 ] && grep -qi 'name="robots" content="noindex' /tmp/.car404.b; } && ok "/car/?id=$bad_id → настоящий 404 + noindex" || bad "/car/?id=$bad_id → $C (ждали 404 и noindex; при 200 это soft-404, при 503 приложение недоступно)"
done
CID="$(printf '%s' "$L" | js 'd["items"][0]["id"] if d.get("items") else ""')"
if [ -n "${CID:-}" ]; then
  B="$(curl -s -o /tmp/.car.b -w '%{http_code}' --max-time 15 "$URL/car/?id=$CID")"
  { [ "$B" = 200 ] && grep -q 'rel="canonical"' /tmp/.car.b && grep -q 'application/ld+json' /tmp/.car.b && grep -q "property=\"og:title\"" /tmp/.car.b; } && ok "/car/?id=$CID: 200, canonical, JSON-LD, og:title на сервере" || bad "/car/?id=$CID: нет серверной разметки (код $B)"
else echo "  (публичных объявлений нет — проверка живой карточки пропущена)"; fi
echo "== Индексация (INDEX=on — основной домен открыт, INDEX=off — закрыт; по умолчанию off)"
XR="$(curl -sI --max-time 10 "$URL/" | tr -d '\r' | grep -i '^x-robots-tag' || true)"; RB="$(curl -s --max-time 10 "$URL/robots.txt")"
if [ "${INDEX:-off}" = on ]; then
  [ -z "$XR" ] && ok "X-Robots-Tag нет" || bad "остался заголовок: $XR"
  printf '%s' "$RB" | grep -q '^Allow: /' && printf '%s' "$RB" | grep -q '^Disallow: /api/' && printf '%s' "$RB" | grep -q '^Sitemap: https://taxirent.kz/sitemap.xml' && ! printf '%s' "$RB" | grep -qx 'Disallow: /' && ok "robots.txt: Allow, закрыты /api/ и /telegram/, Sitemap" || bad "robots.txt не соответствует открытой политике"
  SM="$(curl -s --max-time 15 -D /tmp/.sm.h "$URL/sitemap.xml")"; grep -qi '^content-type: application/xml' /tmp/.sm.h && printf '%s' "$SM" | grep -q '<urlset' && ok "sitemap.xml: XML, $(printf '%s' "$SM" | grep -o '/car/?id=' | wc -l) объявлений" || bad "sitemap.xml не отдаётся как XML"; rm -f /tmp/.sm.h
  printf '%s' "$SM" | grep -q '/account/\|/place/\|/api/' && bad "в sitemap попали служебные адреса" || ok "в sitemap нет служебных адресов"
  [ "$(curl -s "$URL/account/" | grep -c 'name="robots" content="noindex')" -ge 1 ] && ok "/account/ — noindex" || bad "/account/ без noindex"
else
  printf '%s' "$XR" | tr -d ' ' | grep -qi '^x-robots-tag:noindex' && ok "X-Robots-Tag: $(printf '%s' "$XR" | cut -d: -f2- | tr -d ' ') (закрыто)" || bad "точного заголовка noindex нет (получено: ${XR:-пусто}), а домен должен быть закрыт"
  SMC="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$URL/sitemap.xml")"; [ "$SMC" = 404 ] && ok "sitemap.xml в закрытом режиме → 404" || bad "sitemap.xml в закрытом режиме отдаёт $SMC (ждали 404)"
  printf '%s' "$RB" | grep -qx 'Disallow: /' && ok "robots.txt: Disallow: /" || bad "robots.txt не закрывает сайт"
fi
echo; [ "$FAIL" = 0 ] && echo "ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ" || echo "ЕСТЬ ОШИБКИ"; exit "$FAIL"
