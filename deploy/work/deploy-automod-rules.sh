#!/usr/bin/env bash
exec </dev/null
set -Eeuo pipefail
T=8c04dd0; R=/opt/taxirent-work/repo; W=$R/deploy/work; ENVF=$W/.env.work
dc(){ docker compose --env-file "$ENVF" -f "$W/docker-compose.work.yml" "$@"; }
ST=pre; APP=0; SITE=0
fail(){ echo "[FAIL] $1"; false; }
trap 'rc=$?; echo "!!! ОШИБКА на этапе $ST (код $rc, строка $LINENO)"; if [ "$APP" = 1 ]; then bash "$W/rollback.sh" app || true; else echo "приложение ещё не обновлялось — откат app не нужен"; fi; if [ "$SITE" = 1 ]; then bash "$W/rollback.sh" site || true; else echo "сайт ещё не публиковался — откат site не нужен"; fi; exit $rc' ERR
cd "$R"
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "В репозитории есть правки:"; git status --short --untracked-files=no; exit 1; }
curl -fsS --max-time 5 http://127.0.0.1:3200/api/health >/dev/null || fail "health до деплоя не отвечает"
PREV="$(git rev-parse HEAD)"; echo "SHA до обновления: ${PREV:0:7}"
git fetch -q origin
git merge-base --is-ancestor "$PREV" "$T" || fail "$T не потомок текущего коммита (fast-forward невозможен)"
CH="$(git diff --name-only "$PREV" "$T")"
if grep -Eq 'db/migrations|nginx' <<<"$CH"; then echo "В обновлении есть миграции/nginx — стоп:"; grep -E 'db/migrations|nginx' <<<"$CH"; exit 1; fi
echo "Файлов в обновлении: $(wc -l <<<"$CH") (БД и nginx не затрагиваются)"
grep -q '^AUTOMOD_MODE=shadow' "$ENVF" || fail "в .env.work нет AUTOMOD_MODE=shadow — включение on этим скриптом не делаем"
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
ST=site; SITE=1
bash "$W/publish-site.sh"
ST=verify-site
[ "$(curl -s -o /dev/null -w '%{http_code}' https://taxirent.kz/admin/moderation/)" = 200 ] || fail "/admin/moderation/ не 200"; echo "[ok] /admin/moderation/ 200"
[ "$(curl -s -o /dev/null -w '%{http_code}' https://taxirent.kz/api/web/admin/moderation)" = 401 ] || fail "очередь модерации без входа не 401"; echo "[ok] веб-API без входа 401"
ST=smoke; APP=0; SITE=0
INDEX=on bash "$W/smoke.sh" || { echo "Откат при необходимости: sudo bash $W/rollback.sh app; sudo bash $W/rollback.sh site"; fail "smoke нашёл ошибки"; }
echo "ГОТОВО: $T развёрнут, AUTOMOD_MODE=shadow. Откат: sudo bash $W/rollback.sh app; sudo bash $W/rollback.sh site"
