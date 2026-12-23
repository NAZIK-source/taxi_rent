# Выпуск раздела спецтехники (feat/special-equipment)

После ревью и слияния в main — одна команда на сервере (коммит main из отчёта):

    F=$(mktemp) && cd /opt/taxirent-work/repo && git fetch -q origin main && git show origin/main:deploy/work/deploy-special.sh > "$F" && sudo bash "$F" КОММИТ; rm -f "$F"

Скрипт: проверки → миграция 024 на копии базы → копия БД и фото → снимок образа → приложение → сайт → проверки.
После начала выкладки при сбое автоматически возвращаются код, образ и сайт. База назад не откатывается.

Только проверка миграции (рабочая база читается, не меняется) — тоже из main:

    D=$(mktemp -d) && cd /opt/taxirent-work/repo && git fetch -q origin && git archive origin/feat/special-equipment db deploy/work | tar -x -C "$D" && sudo ENV_DIR=/opt/taxirent-work/repo/deploy/work bash "$D/deploy/work/check-migration-024.sh"; rm -rf "$D"

## Наполнение при закрытом разделе
- арендодатель: войти и открыть https://taxirent.kz/special/place/ (нужен WEB_LISTINGS_ENABLED=1);
- администратор: админка → Арендодатели → «Добавить спецтехнику»;
- предпросмотр каталога https://taxirent.kz/special/ виден только администратору.

## Открытие и закрытие
    sudo bash deploy/work/special-switch.sh on     # меню, sitemap, индексация /special/
    sudo bash deploy/work/special-switch.sh off

## Откат приложения после наполнения
Старая версия не различает разделы и по номеру объявления отдаёт контакты и фото спецтехники, даже пока раздел закрыт. Поэтому
`rollback.sh app` (ручной и автоматический из deploy-special.sh) **блокируется** (код 3, ничего не меняется), если в БД есть
любая неархивная спецтехника (включая ожидающую модерации, черновики и заблокированную) или это нельзя проверить. При автооткате в этом случае приложение
останавливается (сайт отдаёт статику), кэш фото очищается; дальше — исправление вперёд. Варианты вручную: архивировать технику и повторить откат. Обход `ALLOW_OLD_APP_WITH_SPECIAL=1` в штатных процедурах не используется.
