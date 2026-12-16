#!/usr/bin/env bash
# Проверка тестового стенда. Пароль basic-auth запрашивается в терминале и никуда не сохраняется.
#   bash deploy/dev/check.sh            (логин по умолчанию: demo; другой:  DEV_USER=имя bash …)
set -uo pipefail
H=dev.taxirent.kz; U="${DEV_USER:-demo}"
read -rsp "Пароль для $U: " PW; echo
fail=0
ok()  { echo "OK   $1"; }
bad() { echo "FAIL $1 ${2:-}"; fail=1; }
code() { curl -s -o /dev/null -m 15 -w '%{http_code}' "$@"; }
chk() { local name="$1" want="$2"; shift 2; local got; got=$(code "$@"); [ "$got" = "$want" ] && ok "$name ($got)" || bad "$name" "ждали $want, получили $got"; }

getent hosts "$H" | grep -q 83.141.110.25 && ok "DNS $H -> 83.141.110.25" || bad "DNS $H"
chk "HTTP редиректит на HTTPS" 301 "http://$H/"
chk "без пароля закрыто (401)" 401 "https://$H/"
chk "robots.txt открыт" 200 "https://$H/robots.txt"
curl -s -m 15 "https://$H/robots.txt" | grep -q "Disallow: /" && ok "robots: Disallow: /" || bad "robots.txt"
curl -sI -m 15 -u "$U:$PW" "https://$H/" | grep -qi '^x-robots-tag: noindex' && ok "X-Robots-Tag: noindex" || bad "X-Robots-Tag"
chk "главная" 200 -u "$U:$PW" "https://$H/"
chk "каталог /cars/" 200 -u "$U:$PW" "https://$H/cars/"
chk "карточка /car/" 200 -u "$U:$PW" "https://$H/car/?id=1"
chk "hero WebP" 200 -u "$U:$PW" "https://$H/assets/img/hero-camry.webp"
curl -sI -m 15 -u "$U:$PW" "https://$H/assets/img/hero-camry.webp" | grep -qi 'content-type: image/webp' && ok "hero: image/webp" || bad "hero content-type"
chk "API /health" 200 -u "$U:$PW" "https://$H/api/health"
chk "API /meta" 200 -u "$U:$PW" "https://$H/api/meta"
total=$(curl -s -m 15 -u "$U:$PW" "https://$H/api/listings?limit=1" | sed -n 's/.*"total":\([0-9]*\).*/\1/p')
[ "${total:-0}" -ge 5 ] && ok "демо-объявлений: $total" || bad "демо-объявлений" "total=${total:-?}"
curl -s -m 15 -u "$U:$PW" "https://$H/api/listings?limit=1" | grep -q 'ТЕСТОВЫЕ ДАННЫЕ' && ok "объявления помечены как тестовые" || bad "пометка ТЕСТОВЫЕ ДАННЫЕ"
curl -sI -m 15 -u "$U:$PW" "https://$H/api/photos/1" | grep -qi 'content-type: image/jpeg' && ok "демо-фото /api/photos/1" || bad "демо-фото"
# Изоляция
ss -tln 2>/dev/null | grep -E '[:.]3100\s' | grep -q '127.0.0.1' && ok "порт 3100 только на 127.0.0.1" || bad "порт 3100 не на loopback"
ss -tln 2>/dev/null | grep -E '[:.](5432|5433)\s' | grep -vq '127.0.0.1' && bad "порт PostgreSQL открыт наружу" || ok "порт PostgreSQL наружу не открыт"
code=$(code "https://taxirent.kz/"); [ "$code" = 200 ] && ok "production taxirent.kz отвечает как раньше ($code)" || bad "production taxirent.kz" "$code"
echo; [ $fail = 0 ] && echo "ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ" || { echo "ЕСТЬ ОШИБКИ"; exit 1; }
