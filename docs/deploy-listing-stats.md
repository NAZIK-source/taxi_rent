# Деплой статистики объявлений (ветка feat/listing-stats)

Ветка слита в main. Одна команда на сервере (подставить коммит main из отчёта):

    F=$(mktemp) && cd /opt/taxirent-work/repo && git fetch -q origin main && git show origin/main:deploy/work/deploy-listing-stats.sh > "$F" && sudo bash "$F" КОММИТ; rm -f "$F"

Скрипт: проверки → миграция на копии базы → резервная копия БД и фото с проверкой → снимок образа → приложение → сайт → проверки.
До выкладки при ошибке ничего не меняется; после — автооткат кода, образа и сайта. База назад не откатывается
(`023_down.sql` стирает статистику, старый код с новой таблицей работает). CHANNEL_TRACKED_LINKS должен быть выключен.

## 4. Проверка на телефоне и включение учёта кнопок канала
Отправить себе в «Избранное» Telegram ссылки `https://taxirent.kz/api/go/НОМЕР/whatsapp` и `.../telegram`
(НОМЕР — любое активное объявление) и открыть на Android и iPhone: чат должен открываться не хуже, чем по прямой ссылке
`https://wa.me/...`. Если появился лишний шаг — не включать и сообщить.

    grep -q '^CHANNEL_TRACKED_LINKS=' deploy/work/.env.work || echo 'CHANNEL_TRACKED_LINKS=true' >> deploy/work/.env.work
    docker compose --env-file deploy/work/.env.work -f deploy/work/docker-compose.work.yml up -d --no-deps app

Новые ссылки получают новые посты и посты, которые бот редактирует. Остальные старые посты не меняются и не учитываются.

## Ручной откат после успешного деплоя
    sudo bash deploy/work/rollback.sh app
    sudo bash deploy/work/rollback.sh site

**После включения пункта 4** откат приложения сломает кнопки постов, созданных с `/api/go/` (пока бот их не отредактирует).
Поэтому при проблеме только с кнопками не откатывать приложение, а поставить `CHANNEL_TRACKED_LINKS=false` и перезапустить app.
