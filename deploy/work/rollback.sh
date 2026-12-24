#!/usr/bin/env bash
# Откат рабочего окружения. Не трогает dev и чужие проекты.
#   sudo bash deploy/work/rollback.sh demo   — вернуть прежний (демо) конфиг nginx из бэкапа switch-to-work.sh
#   sudo bash deploy/work/rollback.sh cache  — очистить кэш фото nginx
#   sudo bash deploy/work/rollback.sh site   — вернуть предыдущий релиз файлов сайта
#   sudo bash deploy/work/rollback.sh snapshot — ПЕРЕД обновлением: сохранить текущий образ приложения как taxirent-work-app:prev (+ метка с временем)
#   sudo bash deploy/work/rollback.sh app    — (код 3 = заблокировано: в БД есть неархивная спецтехника) вернуть приложение на образ :prev (БД не трогает; текущий образ сохраняется как :failed-<время>)
#   Перед миграцией 019: прочитать deploy/work/preflight-019.sql (только чтение: дубликаты открытых жалоб ломают уникальный индекс) и сделать backup.sh + проверку восстановления. 019_down.sql НЕ запускать (стирает данные).
#   sudo bash deploy/work/rollback.sh stop   — остановить приложение и БД рабочего стека (том с данными сохраняется)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"
ROOT="${WWW:-/var/www/taxirent}"
dc() { docker compose --env-file "$HERE/.env.work" -f "$HERE/docker-compose.work.yml" "$@"; }
special_guard() {  # код 3 = откат на старое приложение запрещён: старый код раскрыл бы контакты и фото спецтехники (024) и объявления тестового аккаунта (025)
  # GUARD_SCOPE=test — проверять только тестовые объявления (откат на версию, которая уже умеет спецтехнику, но не знает про is_test)
  [ "${ALLOW_OLD_APP_WITH_SPECIAL:-}" = 1 ] && return 0
  local P=(dc exec -T db psql -U "${PGUSER_WORK:-taxirent_work}" -d "${PGDB_WORK:-taxirent_work}" -Atc) HS HT N
  # отдельные запросы: CASE не защищает от обращения к несуществующей колонке — наличие колонок проверяется заранее
  HS="$("${P[@]}" "SELECT count(*) FROM information_schema.columns WHERE table_name='listings' AND column_name='section'" 2>/dev/null)" || HS=""
  HT="$("${P[@]}" "SELECT count(*) FROM information_schema.columns WHERE table_name='listings' AND column_name='is_test'" 2>/dev/null)" || HT=""
  case "$HS$HT" in
    [01][01]) ;;
    *) echo "ОТКАТ ПРИЛОЖЕНИЯ ЗАБЛОКОВАН: не удалось проверить схему БД (БД недоступна?). Ничего не изменено."; return 3;;
  esac
  local W="false"
  [ "$HS" = 1 ] && [ "${GUARD_SCOPE:-all}" != test ] && W="$W OR section='special'"
  [ "$HT" = 1 ] && W="$W OR is_test"
  [ "$W" = false ] && return 0   # нет колонок (миграции не применены) — защищать нечего
  N="$("${P[@]}" "SELECT count(*) FROM listings WHERE ($W) AND status <> 'archived'" 2>/dev/null)" || N=""
  case "$N" in
    0) return 0;;
    ''|*[!0-9]*) echo "ОТКАТ ПРИЛОЖЕНИЯ ЗАБЛОКОВАН: не удалось посчитать защищаемые объявления. Ничего не изменено."; return 3;;
    *) echo "ОТКАТ ПРИЛОЖЕНИЯ ЗАБЛОКОВАН: в БД неархивных объявлений, которые прежняя версия показала бы публично (спецтехника и/или тестовый аккаунт, включая на модерации): $N. Ничего не изменено."
       echo "Варианты: исправить вперёд / архивировать эти объявления и повторить / осознанно: ALLOW_OLD_APP_WITH_SPECIAL=1 rollback.sh app"; return 3;;
  esac
}
case "${1:-}" in
  guard) special_guard || exit 3;;   # только проверка (её зовёт deploy-special.sh ДО возврата кода)
  demo)   # вернуть конфиг демо ровно в прежнем виде (симлинк/файл, файл кэша); повторный запуск безопасен
    [ -f "$STATE/last" ] || { echo "Нет бэкапа ($STATE/last) — возвращать нечего"; exit 1; }
    revert_nginx "$(cat "$STATE/last")";;
  cache)  # срочно очистить кэш фото nginx (после снятия/блокировки объявления)
    find "${CACHE_DIR:-/var/cache/nginx/taxirent_photos}" -type f -delete 2>/dev/null; echo "Кэш фото очищен";;
  site)
    [ -e "$ROOT/previous" ] || { echo "Нет предыдущего релиза"; exit 1; }
    cur="$(readlink -f "$ROOT/current")"; ln -sfn "$(readlink -f "$ROOT/previous")" "$ROOT/current.new" && mv -T "$ROOT/current.new" "$ROOT/current"
    ln -sfn "$cur" "$ROOT/previous"; echo "current -> $(readlink -f "$ROOT/current")";;
  snapshot)  # перед `up -d --build app`: запоминаем рабочий образ, чтобы можно было вернуться без пересборки
    IMG="${APP_IMAGE:-taxirent-work-app}"
    docker image inspect "$IMG:local" >/dev/null 2>&1 || { echo "Нет образа $IMG:local — запоминать нечего"; exit 1; }
    # :prev должен быть ИМЕННО тем образом, из которого сейчас работает контейнер. Если :local уже пересобран (контейнер ещё на старом) — берём образ контейнера по его ID.
    CID="$(dc ps -q app 2>/dev/null | head -1 || true)"; RUN_ID=""; [ -n "$CID" ] && RUN_ID="$(docker inspect -f '{{.Image}}' "$CID" 2>/dev/null || true)"
    LOC_ID="$(docker image inspect -f '{{.Id}}' "$IMG:local")"
    if [ -n "$RUN_ID" ] && [ "$RUN_ID" != "$LOC_ID" ]; then echo "ВНИМАНИЕ: $IMG:local ($LOC_ID) уже не тот образ, что работает в контейнере ($RUN_ID) — сохраняю образ контейнера"; SRC="$RUN_ID"; else SRC="$LOC_ID"; fi
    docker image inspect "$SRC" >/dev/null 2>&1 || { echo "Образ $SRC недоступен — снимок не сделан, обновлять приложение нельзя"; exit 1; }
    TS="$(date +%Y%m%d-%H%M%S)"; docker tag "$SRC" "$IMG:prev" && docker tag "$SRC" "$IMG:prev-$TS"
    [ -n "$RUN_ID" ] || echo "Контейнер app сейчас не запущен — сохранён образ $IMG:local"
    echo "ID сохранённого образа: $SRC"
    echo "Сохранён образ: $IMG:prev (и $IMG:prev-$TS). Дальше можно обновлять; откат: rollback.sh app";;
  app)  # откат приложения на сохранённый образ. Базу данных НЕ откатываем (миграция 019 совместима со старым кодом; 019_down.sql стирает данные — не запускать)
    special_guard || exit 3
    IMG="${APP_IMAGE:-taxirent-work-app}"
    docker image inspect "$IMG:prev" >/dev/null 2>&1 || { echo "Нет образа $IMG:prev — перед обновлением не выполнялся «rollback.sh snapshot». Ничего не изменено"; exit 1; }
    TS="$(date +%Y%m%d-%H%M%S)"
    docker image inspect "$IMG:local" >/dev/null 2>&1 && docker tag "$IMG:local" "$IMG:failed-$TS"
    docker tag "$IMG:prev" "$IMG:local"
    dc up -d --no-build --force-recreate app
    NEW_CID="$(dc ps -q app | head -1)"; [ "$(docker inspect -f '{{.Image}}' "$NEW_CID" 2>/dev/null)" = "$(docker image inspect -f '{{.Id}}' "$IMG:prev")" ] && echo "Контейнер app работает на образе $IMG:prev" || echo "ВНИМАНИЕ: контейнер app работает НЕ на образе $IMG:prev"
    OKH=0; for i in $(seq 1 20); do sleep 2; [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "${HEALTH_URL:-http://127.0.0.1:3200/api/health}")" = 200 ] && { OKH=1; break; }; done
    [ "$OKH" = 1 ] && echo "Приложение откатено на $IMG:prev, /api/health отвечает 200. Проблемный образ сохранён: $IMG:failed-$TS" || { echo "ВНИМАНИЕ: после отката /api/health не ответил 200 за 40 с — смотрите логи: docker compose … logs app"; exit 1; };;
  stop) dc stop; echo "Рабочий стек остановлен (данные в томе сохранены). Если бот был в режиме webhook, он перестанет отвечать, пока стек не запущен.";;
  *) echo "Использование: rollback.sh demo|cache|site|snapshot|app|guard|stop"; exit 2;;
esac
