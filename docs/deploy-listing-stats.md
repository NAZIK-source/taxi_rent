# Деплой статистики объявлений (ветка feat/listing-stats)

Выполнять только после согласования и слияния ветки в main. Все команды — из `/opt/taxirent-work/repo`.
При любой ошибке остановиться.

## 1. Проверка миграции на копии базы (рабочая только читается)
    D=$(mktemp -d) && git clone -q --depth 1 -b feat/listing-stats https://github.com/NAZIK-source/taxi_rent.git "$D" && ENV_DIR=/opt/taxirent-work/repo/deploy/work bash "$D/deploy/work/check-migration-023.sh"; rm -rf "$D"
Ждём «VIEW_SALT: задан» и «ПРОВЕРКА 023 ПРОЙДЕНА».

## 2. Резервная копия и снимок образа
    cd /opt/taxirent-work/repo && git status --short && git rev-parse --short HEAD
    bash deploy/work/backup-set.sh && bash deploy/work/verify-backup-set.sh
    sudo bash deploy/work/rollback.sh snapshot

## 3. Выкладка (метка в кнопках канала пока выключена)
    git pull --ff-only
    docker compose --env-file deploy/work/.env.work -f deploy/work/docker-compose.work.yml up -d --build app
    curl -fsS http://127.0.0.1:3200/api/health
    sudo bash deploy/work/publish-site.sh
    INDEX=on bash deploy/work/smoke.sh        # INDEX=on — если индексация открыта
Миграция 023 применяется при старте приложения.

## 4. Проверка на телефоне и включение учёта кнопок канала
Отправить себе в «Избранное» Telegram ссылки `https://taxirent.kz/api/go/НОМЕР/whatsapp` и `.../telegram`
(НОМЕР — любое активное объявление) и открыть на Android и iPhone: чат должен открываться не хуже, чем по прямой ссылке
`https://wa.me/...`. Если появился лишний шаг — не включать и сообщить.

    grep -q '^CHANNEL_TRACKED_LINKS=' deploy/work/.env.work || echo 'CHANNEL_TRACKED_LINKS=true' >> deploy/work/.env.work
    docker compose --env-file deploy/work/.env.work -f deploy/work/docker-compose.work.yml up -d --no-deps app

Новые ссылки получают новые посты и посты, которые бот редактирует. Остальные старые посты не меняются и не учитываются.

## Откат
    sudo bash deploy/work/rollback.sh app
    sudo bash deploy/work/rollback.sh site
Базу не откатывать: `023_down.sql` стирает статистику, старый код с новыми таблицами работает.

**После включения пункта 4** откат приложения сломает кнопки постов, созданных с `/api/go/` (пока бот их не отредактирует).
Поэтому при проблеме только с кнопками не откатывать приложение, а поставить `CHANNEL_TRACKED_LINKS=false` и перезапустить app.
