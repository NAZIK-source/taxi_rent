#!/usr/bin/env bash
# Откат рабочего окружения. Не трогает dev и чужие проекты.
#   sudo bash deploy/work/rollback.sh demo   — вернуть прежний (демо) конфиг nginx из бэкапа switch-to-work.sh
#   sudo bash deploy/work/rollback.sh site   — вернуть предыдущий релиз файлов сайта
#   sudo bash deploy/work/rollback.sh stop   — остановить приложение и БД рабочего стека (том с данными сохраняется)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT=/var/www/taxirent; STATE=/opt/taxirent-work/nginx-backup
dc() { docker compose --env-file "$HERE/.env.work" -f "$HERE/docker-compose.work.yml" "$@"; }
case "${1:-}" in
  demo)
    B="$(cat "$STATE/last")"; OLD="$(cat "$B/old.path")"
    rm -f /etc/nginx/sites-enabled/taxirent.kz
    if [ -f "$B/old.target" ]; then ln -sfn "$(cat "$B/old.target")" "$OLD"; else cp -a "$B/old.conf" "$OLD"; fi
    rm -f /etc/nginx/conf.d/taxirent-cache.conf
    nginx -t && systemctl reload nginx && echo "Демо-конфиг возвращён ($OLD)";;
  site)
    [ -e "$ROOT/previous" ] || { echo "Нет предыдущего релиза"; exit 1; }
    cur="$(readlink -f "$ROOT/current")"; ln -sfn "$(readlink -f "$ROOT/previous")" "$ROOT/current.new" && mv -T "$ROOT/current.new" "$ROOT/current"
    ln -sfn "$cur" "$ROOT/previous"; echo "current -> $(readlink -f "$ROOT/current")";;
  stop) dc stop; echo "Рабочий стек остановлен (данные в томе сохранены). Если бот был в режиме webhook, он перестанет отвечать, пока стек не запущен.";;
  *) echo "Использование: rollback.sh demo|site|stop"; exit 2;;
esac
