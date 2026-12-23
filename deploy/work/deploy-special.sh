#!/usr/bin/env bash
# Деплой раздела спецтехники (закрытого, SPECIAL_PUBLIC выключен): проверки → резервная копия → снимок образа → выкладка → проверки; при сбое — автооткат.
#   sudo bash deploy-special.sh <commit>      (запускать копию из временного файла, см. docs/deploy-special.md)
# БД не откатывается: миграция 024 только добавляет категории, колонки и таблицу; старый код с ней работает, пока нет объявлений спецтехники.
set -Eeuo pipefail
TARGET="${1:?укажите коммит main, который выкладываем}"
REPO="${REPO:-/opt/taxirent-work/repo}"; WWW="${WWW:-/var/www/taxirent}"
SITE="${SITE:-https://taxirent.kz}"; APP="${APP_URL:-http://127.0.0.1:3200}"
HERE="$REPO/deploy/work"; OWNER="$(stat -c %U "$REPO")"
G() { if [ "$(id -un)" = "$OWNER" ]; then git -C "$REPO" "$@"; else sudo -u "$OWNER" git -C "$REPO" "$@"; fi; }
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$REPO"   # publish-site.sh зовёт git из-под root
dc() { docker compose --env-file "$HERE/.env.work" -f "$HERE/docker-compose.work.yml" "$@"; }
sql() { dc exec -T db psql -U taxirent_work -d taxirent_work -Atc "$1"; }
step() { echo; echo "== $*"; }
die() { echo "ОСТАНОВЛЕНО: $*" >&2; exit 1; }
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@" || true; }

step "1. Предварительные проверки"
[ -f "$HERE/.env.work" ] || die "нет $HERE/.env.work"
grep -qE '^SPECIAL_PUBLIC=true' "$HERE/.env.work" && die "SPECIAL_PUBLIC=true, а раздел должен оставаться закрытым"
grep -qE '^WEB_LISTINGS_ENABLED=1' "$HERE/.env.work" || echo "ВНИМАНИЕ: WEB_LISTINGS_ENABLED не 1 — арендодатели не смогут сами размещать технику (админка работает)"
[ "$(G rev-parse --abbrev-ref HEAD)" = main ] || die "репозиторий не на ветке main"
[ -z "$(G status --porcelain --untracked-files=no)" ] || die "есть незакоммиченные правки (git status)"
G fetch -q origin main
TARGET="$(G rev-parse --verify "$TARGET^{commit}")" || die "коммит не найден"
[ "$TARGET" = "$(G rev-parse origin/main)" ] || die "origin/main изменился после согласования: $(G rev-parse --short origin/main)"
PREV="$(G rev-parse HEAD)"
G merge-base --is-ancestor "$PREV" "$TARGET" || die "на сервере коммиты, которых нет в main"
[ "$(code "$APP/api/health")" = 200 ] || die "приложение нездорово ещё до деплоя"
OLDSITE="$(readlink -f "$WWW/current" || true)"; [ -d "$OLDSITE" ] || die "нет текущего релиза сайта"
echo "было $(G rev-parse --short "$PREV"), будет $(G rev-parse --short "$TARGET")"

step "2. Проверка миграции 024 на копии базы"
if [ "$(sql "SELECT count(*) FROM schema_migrations WHERE name='024_special_equipment.sql'")" = 0 ]; then
  T="$(mktemp -d)"; chmod 755 "$T"
  G archive "$TARGET" db deploy/work | tar -x -C "$T"
  ENV_DIR="$HERE" bash "$T/deploy/work/check-migration-024.sh" || die "проверка миграции не пройдена, ничего не изменено"
  rm -rf "$T"
else echo "024 уже применена — пропуск"; fi

step "3. Резервная копия (БД и фото) и её проверка"
bash "$HERE/backup-set.sh" || die "копия не создана, ничего не изменено"
bash "$HERE/verify-backup-set.sh" || die "копия не прошла проверку, ничего не изменено"
step "4. Снимок рабочего образа"
bash "$HERE/rollback.sh" snapshot || die "снимок не сделан, ничего не изменено"

OK=0; APP_TOUCHED=0   # 1 — после слияния кода (с этого момента в $HERE лежит новый rollback.sh с командой guard)
rollback() {
  [ "$OK" = 1 ] && return
  trap - EXIT; set +e
  echo; echo "!! СБОЙ — АВТООТКАТ"
  # ЗАЩИТА ДО возврата кода: после git reset на диске окажется старый rollback.sh без защиты
  grc=0; [ "$APP_TOUCHED" = 1 ] && { bash "$HERE/rollback.sh" guard; grc=$?; }
  G reset --keep -q "$PREV" && echo "код: $(G rev-parse --short HEAD)"
  ln -sfn "$OLDSITE" "$WWW/current.new" && mv -T "$WWW/current.new" "$WWW/current" && echo "сайт: $OLDSITE"
  if [ "$APP_TOUCHED" = 0 ]; then echo "!! Приложение не затрагивалось — только возврат кода и сайта."
  elif [ "$grc" = 0 ]; then
    bash "$HERE/rollback.sh" app; rc=$?
    if [ "$rc" = 0 ]; then echo "!! Откат выполнен, работает прежняя версия. БД не менялась назад."
    else echo "!! ОТКАТ ПРИЛОЖЕНИЯ НЕ УДАЛСЯ — проверьте вручную: docker compose … logs app"; fi
  else
    # в БД есть спецтехника (или проверить нельзя): прежний код раскрыл бы её контакты и фото — не запускаем его, останавливаем приложение
    dc stop app; bash "$HERE/rollback.sh" cache
    echo "!! ПРИЛОЖЕНИЕ ОСТАНОВЛЕНО (откат на старую версию запрещён). Сайт отдаёт только статику. Нужно исправление вперёд."
  fi
  exit 1
}
trap rollback EXIT
trap 'exit 1' INT TERM HUP

step "5. Выкладка приложения (миграция применяется при старте)"
G merge --ff-only -q "$TARGET"; APP_TOUCHED=1
dc up -d --build --no-deps app
for i in $(seq 1 "${TRIES:-30}"); do [ "$(code "$APP/api/health")" = 200 ] && break; sleep 2; done
[ "$(code "$APP/api/health")" = 200 ] || die "приложение не отвечает"
[ "$(sql "SELECT count(*) FROM schema_migrations WHERE name='024_special_equipment.sql'")" = 1 ] || die "миграция 024 не применена"
step "6. Публикация сайта"
bash "$HERE/publish-site.sh"

step "7. Проверки"
check() { local want="$1" name="$2"; shift 2; local got; got="$(code "$@")"; echo "  $name: $got"; [ "$got" = "$want" ] || die "$name: ожидался $want"; }
check 200 "главная" "$SITE/"
check 200 "health" "$SITE/api/health"
check 200 "каталог API" "$SITE/api/listings?limit=1"
check 200 "кабинет" "$SITE/account/"
check 200 "раздел спецтехники (заглушка)" "$SITE/special/"
check 200 "форма размещения техники" "$SITE/special/place/"
check 200 "скрипт раздела" "$SITE/assets/js/special.js"
check 404 "закрытый каталог техники" "$SITE/api/special/listings"
check 401 "кабинет техники без входа" "$SITE/api/web/me/special"
check 401 "админ-черновики без входа" "$SITE/api/web/admin/special-drafts/1"
# тело страницы — в переменную, без конвейера (curl | grep -q при pipefail даёт ложные срабатывания из-за SIGPIPE); сбой загрузки = остановка
fetch() { local b; b="$(curl -fsS --max-time 15 "$1")" || return 1; printf '%s' "$b"; }
META="$(fetch "$SITE/api/special/meta")" || die "не загрузился /api/special/meta"
[[ "$META" == *'"open":false'* ]] || die "раздел не закрыт"
SPG="$(fetch "$SITE/special/")" || die "не загрузился /special/"
[[ "$SPG" == *'content="noindex'* ]] || die "на /special/ нет noindex"
HOME_PG="$(fetch "$SITE/")" || die "не загрузилась главная"
[[ "$HOME_PG" != *'href="/special/"'* ]] || die "на главной есть пункт меню закрытого раздела"
sleep "${SETTLE:-20}"
check 200 "health через паузу" "$APP/api/health"

OK=1
echo; echo "ДЕПЛОЙ УСПЕШЕН: $(G rev-parse --short HEAD). Раздел спецтехники закрыт."
echo "Ручной откат: sudo bash $HERE/rollback.sh app && sudo bash $HERE/rollback.sh site"
