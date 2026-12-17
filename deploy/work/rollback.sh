#!/usr/bin/env bash
# Откат рабочего окружения. Не трогает dev и чужие проекты.
#   sudo bash deploy/work/rollback.sh demo   — вернуть прежний (демо) конфиг nginx из бэкапа switch-to-work.sh
#   sudo bash deploy/work/rollback.sh cache  — очистить кэш фото nginx
#   sudo bash deploy/work/rollback.sh site   — вернуть предыдущий релиз файлов сайта
#   sudo bash deploy/work/rollback.sh stop   — остановить приложение и БД рабочего стека (том с данными сохраняется)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"
ROOT="${WWW:-/var/www/taxirent}"
dc() { docker compose --env-file "$HERE/.env.work" -f "$HERE/docker-compose.work.yml" "$@"; }
case "${1:-}" in
  demo)   # вернуть конфиг демо ровно в прежнем виде (симлинк/файл, файл кэша); повторный запуск безопасен
    [ -f "$STATE/last" ] || { echo "Нет бэкапа ($STATE/last) — возвращать нечего"; exit 1; }
    revert_nginx "$(cat "$STATE/last")";;
  cache)  # срочно очистить кэш фото nginx (после снятия/блокировки объявления)
    find "${CACHE_DIR:-/var/cache/nginx/taxirent_photos}" -type f -delete 2>/dev/null; echo "Кэш фото очищен";;
  site)
    [ -e "$ROOT/previous" ] || { echo "Нет предыдущего релиза"; exit 1; }
    cur="$(readlink -f "$ROOT/current")"; ln -sfn "$(readlink -f "$ROOT/previous")" "$ROOT/current.new" && mv -T "$ROOT/current.new" "$ROOT/current"
    ln -sfn "$cur" "$ROOT/previous"; echo "current -> $(readlink -f "$ROOT/current")";;
  stop) dc stop; echo "Рабочий стек остановлен (данные в томе сохранены). Если бот был в режиме webhook, он перестанет отвечать, пока стек не запущен.";;
  *) echo "Использование: rollback.sh demo|cache|site|stop"; exit 2;;
esac
