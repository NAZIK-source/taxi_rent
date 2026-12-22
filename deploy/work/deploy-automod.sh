#!/usr/bin/env bash
exec </dev/null   # docker compose exec -T и дочерние скрипты не должны читать stdin
set -Eeuo pipefail
T=2ddc29e; R=/opt/taxirent-work/repo; W=$R/deploy/work; ENVF=$W/.env.work; BK=/opt/taxirent-work/backups
dc(){ docker compose --env-file "$ENVF" -f "$W/docker-compose.work.yml" "$@"; }
ST=pre; APP=0; SITE=0
fail(){ echo "[FAIL] $1"; false; }
trap 'rc=$?; echo "!!! ОШИБКА на этапе $ST (код $rc, строка $LINENO)"; if [ "$APP" = 1 ]; then bash "$W/rollback.sh" app || true; else echo "приложение ещё не обновлялось — откат app не нужен"; fi; if [ "$SITE" = 1 ]; then bash "$W/rollback.sh" site || true; else echo "сайт ещё не публиковался — откат site не нужен"; fi; echo "БД: миграция 022 только добавляет 2 таблицы, старый код с ними работает; копия БД: $BK/${SETDIR##*/}"; exit $rc' ERR
SETDIR="$BK/set-20261222-101847"
cd "$R"
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "В репозитории есть правки:"; git status --short --untracked-files=no; exit 1; }
curl -fsS --max-time 5 http://127.0.0.1:3200/api/health >/dev/null || fail "health до деплоя не отвечает"
PREV="$(git rev-parse HEAD)"; echo "SHA до обновления: ${PREV:0:7}"
git fetch -q origin
git merge-base --is-ancestor "$PREV" "$T" || fail "$T не потомок текущего коммита (fast-forward невозможен)"
CH="$(git diff --name-only "$PREV" "$T")"
if grep -q 'nginx' <<<"$CH"; then echo "В обновлении есть правки nginx — стоп:"; grep 'nginx' <<<"$CH"; exit 1; fi
echo "Файлов в обновлении: $(wc -l <<<"$CH"); миграции: $(grep -c '^db/migrations/' <<<"$CH" || true)"
grep -q '^WEB_LISTINGS_ENABLED=1' "$ENVF" || fail "в .env.work нет WEB_LISTINGS_ENABLED=1"

# --- резервная копия: создать и ПРОВЕРИТЬ до любых изменений ---
ST=backup
SETDIR="$BK/set-20261222-101847"
[ -d "$SETDIR" ] && [ -s "$SETDIR/db.sql.gz" ] || fail "комплект $SETDIR не найден"
echo "Комплект (уже создан): $SETDIR"
ST=backup-verify
bash "$W/verify-backup-set.sh" "$SETDIR" || fail "проверка резервной копии не пройдена — миграцию не запускаем"
echo "[ok] резервная копия проверена (хэши, восстановление БД во временную базу, фото)"

ST=env
cp -a "$ENVF" "$ENVF.bak-automod"
if grep -q '^AUTOMOD_MODE=' "$ENVF"; then sed -i 's/^AUTOMOD_MODE=.*/AUTOMOD_MODE=shadow/' "$ENVF"; else printf '\nAUTOMOD_MODE=shadow\n' >> "$ENVF"; fi
grep '^AUTOMOD_MODE=' "$ENVF"
ST=update
git checkout -q main && git merge --ff-only "$T"
[ "$(git rev-parse --short=7 HEAD)" = "$T" ] || fail "HEAD не $T"
ST=snapshot; bash "$W/rollback.sh" snapshot
ST=app; APP=1
dc up -d --build app
OK=0; for i in $(seq 1 45); do if curl -fsS --max-time 4 http://127.0.0.1:3200/api/health >/dev/null 2>&1; then OK=1; break; fi; sleep 2; done
[ "$OK" = 1 ] || { dc logs --tail 40 app; fail "health не поднялся за 90 с"; }
ST=verify-app
EV="$(dc exec -T app printenv AUTOMOD_MODE | tr -d '\r\n')"
[ "$EV" = shadow ] || fail "внутри контейнера app AUTOMOD_MODE='$EV', ожидалось shadow"; echo "[ok] в контейнере app: AUTOMOD_MODE=$EV"
M="$(dc exec -T db psql -U taxirent_work -d taxirent_work -tAc "select count(*) from schema_migrations where name='022_automod.sql'" | tr -d '\r\n ')"
[ "$M" = 1 ] || fail "миграция 022 не применена"; echo "[ok] миграция 022 применена"
TB="$(dc exec -T db psql -U taxirent_work -d taxirent_work -tAc "select count(*) from pg_tables where schemaname='public' and tablename in ('automod_actor','listing_automod')" | tr -d '\r\n ')"
[ "$TB" = 2 ] || fail "таблиц автомодерации не 2"; echo "[ok] таблицы автомодерации созданы"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3200/api/admin/automod)" = 401 ] || fail "новое приложение не отвечает 401 на /api/admin/automod"; echo "[ok] новое приложение отвечает (401 без токена)"

# --- публикация сайта: только после успешной проверки приложения и миграции ---
ST=site; SITE=1
bash "$W/publish-site.sh"
ST=verify-site
[ "$(curl -s -o /dev/null -w '%{http_code}' https://taxirent.kz/admin/moderation/)" = 200 ] || fail "/admin/moderation/ не 200"; echo "[ok] /admin/moderation/ 200"
[ "$(curl -s -o /dev/null -w '%{http_code}' https://taxirent.kz/api/web/admin/moderation)" = 401 ] || fail "очередь модерации без входа не 401"; echo "[ok] веб-API модерации без входа 401"
[ "$(curl -s -o /dev/null -w '%{http_code}' https://taxirent.kz/api/admin/automod)" = 401 ] || fail "журнал автомодерации без токена не 401"; echo "[ok] админ-API без токена 401"
[ "$(curl -s -o /dev/null -w '%{http_code}' https://taxirent.kz/assets/js/moderation.js)" = 200 ] || fail "moderation.js не отдаётся"; echo "[ok] moderation.js 200"
ST=smoke; APP=0; SITE=0     # дальше автооткат не нужен: при сбое smoke — остановка и подсказка
INDEX=on bash "$W/smoke.sh" || { echo "Откат при необходимости: sudo bash $W/rollback.sh app; sudo bash $W/rollback.sh site"; fail "smoke нашёл ошибки"; }
echo "ГОТОВО: $T развёрнут, AUTOMOD_MODE=shadow. Откат: sudo bash $W/rollback.sh app; sudo bash $W/rollback.sh site (режим выключить: AUTOMOD_MODE=off в .env.work и dc up -d app)"
