#!/usr/bin/env bash
# Деплой миграции 025 (тестовый аккаунт для проверки Google Play: users.is_test): проверки → копия БД → резервная копия → снимок образа → выкладка → проверки; при сбое — автооткат.
#   sudo bash deploy-test-account.sh <commit>      (запускать копию из временного файла, см. docs/deploy-test-account.md)
# БД не откатывается: миграция 025 только добавляет колонки is_test (false у всех) и триггеры; предыдущий код с ней работает, пока тестовых объявлений нет.
# Сайт (статика) публикуется заново — на случай изменений site/ с прошлой выкладки; SPECIAL_PUBLIC и прочие настройки не трогаются.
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
grep -qE '^CHANNEL_TRACKED_LINKS=true' "$HERE/.env.work" && die "CHANNEL_TRACKED_LINKS=true, а должен быть выключен"
SP_OPEN=404; grep -qE '^SPECIAL_PUBLIC=true' "$HERE/.env.work" && SP_OPEN=200   # ожидаемый ответ каталога техники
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

step "2. Проверка миграции 025 на копии базы"
if [ "$(sql "SELECT count(*) FROM schema_migrations WHERE name='025_test_account.sql'")" = 0 ]; then
  T="$(mktemp -d)"; chmod 755 "$T"
  G archive "$TARGET" db deploy/work | tar -x -C "$T"
  ENV_DIR="$HERE" bash "$T/deploy/work/check-migration-025.sh" || die "проверка миграции не пройдена, ничего не изменено"
  rm -rf "$T"
else echo "025 уже применена — пропуск"; fi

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
  # Копия НОВОГО rollback.sh кладётся рядом (там же lib.sh и .env.work): после git reset на диске останется старый, без проверки is_test.
  # GUARD_SCOPE=test: предыдущая версия уже умеет спецтехнику, поэтому проверяются только объявления тестового аккаунта.
  RB="$HERE/.rollback-new-$$.sh"; cp "$HERE/rollback.sh" "$RB"
  grc=0; [ "$APP_TOUCHED" = 1 ] && { GUARD_SCOPE=test bash "$RB" guard; grc=$?; }
  G reset --keep -q "$PREV" && echo "код: $(G rev-parse --short HEAD)"
  ln -sfn "$OLDSITE" "$WWW/current.new" && mv -T "$WWW/current.new" "$WWW/current" && echo "сайт: $OLDSITE"
  if [ "$APP_TOUCHED" = 0 ]; then echo "!! Приложение не затрагивалось — только возврат кода и сайта."
  elif [ "$grc" = 0 ]; then
    GUARD_SCOPE=test bash "$RB" app; rc=$?
    if [ "$rc" = 0 ]; then echo "!! Откат выполнен, работает прежняя версия. БД не менялась назад."
    else echo "!! ОТКАТ ПРИЛОЖЕНИЯ НЕ УДАЛСЯ — проверьте вручную: docker compose … logs app"; fi
  else
    # в БД есть объявления тестового аккаунта (или проверить нельзя): прежний код показал бы их публично — не запускаем его, останавливаем приложение
    dc stop app; bash "$RB" cache
    echo "!! ПРИЛОЖЕНИЕ ОСТАНОВЛЕНО (откат на старую версию запрещён). Сайт отдаёт только статику. Нужно исправление вперёд."
  fi
  rm -f "$RB"; exit 1
}
trap rollback EXIT
trap 'exit 1' INT TERM HUP

step "5. Выкладка приложения (миграция применяется при старте)"
G merge --ff-only -q "$TARGET"; APP_TOUCHED=1
dc up -d --build --no-deps app
for i in $(seq 1 "${TRIES:-30}"); do [ "$(code "$APP/api/health")" = 200 ] && break; sleep 2; done
[ "$(code "$APP/api/health")" = 200 ] || die "приложение не отвечает"
[ "$(sql "SELECT count(*) FROM schema_migrations WHERE name='025_test_account.sql'")" = 1 ] || die "миграция 025 не применена"
[ "$(sql "SELECT count(*) FROM users WHERE is_test")" = 0 ] || echo "ВНИМАНИЕ: в БД уже есть тестовые пользователи"
step "6. Публикация сайта"
bash "$HERE/publish-site.sh"

step "7. Проверки"
check() { local want="$1" name="$2"; shift 2; local got; got="$(code "$@")"; echo "  $name: $got"; [ "$got" = "$want" ] || die "$name: ожидался $want"; }
check 200 "главная" "$SITE/"
check 200 "health" "$SITE/api/health"
check 200 "каталог API" "$SITE/api/listings?limit=1"
check 200 "кабинет" "$SITE/account/"
check 200 "раздел спецтехники" "$SITE/special/"
check 200 "форма размещения техники" "$SITE/special/place/"
check "$SP_OPEN" "каталог техники (по SPECIAL_PUBLIC)" "$SITE/api/special/listings"
check 401 "кабинет техники без входа" "$SITE/api/web/me/special"
check 401 "кабинет без входа" "$SITE/api/web/me/listings"
check 401 "админ-черновики без входа" "$SITE/api/web/admin/special-drafts/1"
[ "$(sql "SELECT count(*) FROM information_schema.columns WHERE column_name='is_test' AND table_name IN ('users','listings')")" = 2 ] || die "колонки is_test не созданы"
[ "$(sql "SELECT count(*) FROM listings WHERE is_test")" = 0 ] || die "тестовых объявлений быть не должно до включения флага"
sleep "${SETTLE:-20}"
check 200 "health через паузу" "$APP/api/health"

OK=1
rm -f "$HERE"/.rollback-new-*.sh
echo; echo "ДЕПЛОЙ УСПЕШЕН: $(G rev-parse --short HEAD). Миграция 025 применена. Флаг is_test пока ни у кого не включён."
echo "Ручной откат: sudo GUARD_SCOPE=test bash $HERE/rollback.sh app && sudo bash $HERE/rollback.sh site   (заблокируется, если есть тестовые объявления)"
