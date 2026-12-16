#!/usr/bin/env bash
# Откат тестового стенда. Трогает ТОЛЬКО dev: проект compose taxirent-dev, файлы dev.taxirent.kz, /var/www/taxirent-dev.
#   sudo bash deploy/dev/rollback.sh site    — вернуть предыдущий релиз сайта (симлинк current <- previous)
#   sudo bash deploy/dev/rollback.sh stop    — отключить dev в nginx и остановить контейнеры (данные сохраняются)
#   sudo bash deploy/dev/rollback.sh purge   — stop + удалить БД dev, релизы, конфиг, сертификат (спросит подтверждение)
set -euo pipefail
ROOT="${DEV_WWW:-/var/www/taxirent-dev}"
HERE="$(cd "$(dirname "$0")" && pwd)"
dc() { docker compose --env-file "$HERE/.env.dev" -f "$HERE/docker-compose.dev.yml" "$@"; }
nginx_off() {
  rm -f /etc/nginx/sites-enabled/dev.taxirent.kz
  nginx -t && systemctl reload nginx && echo "nginx: dev.taxirent.kz отключён, прод не затронут"
}
case "${1:-}" in
  site)
    [ -e "$ROOT/previous" ] || { echo "Нет предыдущего релиза"; exit 1; }
    cur="$(readlink -f "$ROOT/current")"; ln -sfn "$(readlink -f "$ROOT/previous")" "$ROOT/current.new" && mv -T "$ROOT/current.new" "$ROOT/current"
    ln -sfn "$cur" "$ROOT/previous"; echo "current -> $(readlink -f "$ROOT/current")";;
  stop) nginx_off; dc down; echo "Контейнеры dev остановлены (том БД сохранён)";;
  purge)
    read -rp "Удалить ВСЁ тестовое окружение dev (БД, релизы, конфиг, сертификат)? Введите YES: " a; [ "$a" = YES ] || { echo "Отмена"; exit 1; }
    nginx_off; dc down -v; rm -rf "$ROOT"; rm -f /etc/nginx/sites-available/dev.taxirent.kz
    command -v certbot >/dev/null && certbot delete --cert-name dev.taxirent.kz --non-interactive || true
    echo "Тестовое окружение удалено. Не забудьте при желании удалить A-запись dev у регистратора.";;
  *) echo "Использование: rollback.sh site|stop|purge"; exit 2;;
esac
