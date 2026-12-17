#!/usr/bin/env bash
# Заменяет демо-сайт на taxirent.kz рабочим конфигом nginx. Старый конфиг сохраняется целиком (откат: rollback.sh demo).
# Не трогает dev.taxirent.kz и конфиги других проектов. При ошибке nginx -t автоматически возвращает старый конфиг.
#   sudo bash deploy/work/switch-to-work.sh            — автоопределение файла демо
#   sudo OLD_CONF=/etc/nginx/sites-enabled/xxx bash deploy/work/switch-to-work.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
STATE=/opt/taxirent-work/nginx-backup
NEW_AV=/etc/nginx/sites-available/taxirent.kz
NEW_EN=/etc/nginx/sites-enabled/taxirent.kz
[ "$(id -u)" = 0 ] || { echo "Запустите через sudo"; exit 1; }

curl -fsS --max-time 5 http://127.0.0.1:3200/api/health >/dev/null || { echo "Рабочее API на 127.0.0.1:3200 не отвечает — сначала поднимите стек"; exit 1; }
[ -e /var/www/taxirent/current/index.html ] || { echo "Нет /var/www/taxirent/current — сначала publish-site.sh"; exit 1; }
CERT=/etc/letsencrypt/live/taxirent.kz/fullchain.pem
[ -r "$CERT" ] || { echo "Нет сертификата $CERT"; exit 1; }
SAN="$(openssl x509 -in "$CERT" -noout -ext subjectAltName 2>/dev/null | tr -d ' ' || true)"
case "$SAN" in *DNS:www.taxirent.kz*) ;; *) echo "ПРЕДУПРЕЖДЕНИЕ: сертификат не покрывает www.taxirent.kz (https://www будет с предупреждением браузера — как и раньше).";; esac

if [ -n "${OLD_CONF:-}" ]; then OLD="$OLD_CONF"; else
  mapfile -t FOUND < <(grep -lE 'server_name[[:space:]]+([^;]*[[:space:]])?taxirent\.kz([[:space:];])' /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf 2>/dev/null | grep -v "dev.taxirent.kz" || true)
  [ "${#FOUND[@]}" = 1 ] || { echo "Нужно ровно одно совпадение, найдено ${#FOUND[@]}:"; printf '  %s\n' "${FOUND[@]:-}"; echo "Укажите вручную: OLD_CONF=путь sudo -E bash $0"; exit 1; }
  OLD="${FOUND[0]}"
fi
case "$OLD" in *dev.taxirent*) echo "OLD_CONF указывает на dev — отказ"; exit 1;; esac
echo "Заменяю конфиг: $OLD"

TS="$(date +%Y%m%d-%H%M%S)"; B="$STATE/$TS"; mkdir -p "$B"
cp -aL "$OLD" "$B/old.conf"
echo "$OLD" > "$B/old.path"; [ -L "$OLD" ] && echo symlink > "$B/old.kind" || echo file > "$B/old.kind"
echo "$B" > "$STATE/last"
# Кэш фото (контекст http) и нужные каталоги
mkdir -p /var/cache/nginx/taxirent_photos /var/www/letsencrypt
install -m 644 "$HERE/nginx/taxirent-cache.conf" /etc/nginx/conf.d/taxirent-cache.conf
install -m 644 "$HERE/nginx/taxirent.kz.conf" "$NEW_AV"

# Включаем новый, выключаем старый
if [ -L "$OLD" ]; then readlink -f "$OLD" > "$B/old.target"; rm -f "$OLD"; else mv "$OLD" "$B/old.moved"; fi
ln -sfn "$NEW_AV" "$NEW_EN"
if ! nginx -t; then
  echo "nginx -t не прошёл"; rm -f "$NEW_EN"
  if [ -f "$B/old.target" ]; then ln -sfn "$(cat "$B/old.target")" "$OLD"; else cp -a "$B/old.conf" "$OLD"; fi
  rm -f /etc/nginx/conf.d/taxirent-cache.conf
  nginx -t && echo "Старый конфиг возвращён, nginx не перезагружался" ; exit 1
fi
systemctl reload nginx
echo "nginx перезагружен. Бэкап прежнего конфига: $B"
echo "Проверьте: bash deploy/work/smoke.sh"
