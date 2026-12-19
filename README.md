# TaxiRent
Аренда авто под такси (Казахстан, старт — Алматы). Backend API + Telegram-бот + канал на одной PostgreSQL.

## Запуск
1. `docker compose up -d` (или свой PostgreSQL) → `cp .env.example .env`
2. В `.env`: `BOT_TOKEN` от @BotFather, `CHANNEL_ID` (@username публичного канала; бот — админ канала с правом публикации), `ADMIN_TG_IDS` (ваш Telegram id — получаете новые объявления с кнопками «Одобрить/Отклонить»), `ADMIN_TOKEN` (длинная случайная строка для админ-API).
3. `npm install && npm start` — миграции применятся сами.
4. `npm test` — проверки API и сервисов (нужна БД из `.env`).

## API
`GET /api/listings?city=almaty&priceMax=20000&gearbox=auto&sort=price_asc` · `GET /api/listings/:id` · `GET /api/meta` · `GET /api/photos/:id` · `GET /api/health`

## Структура
`db/migrations` — схема · `src/services` — вся бизнес-логика (общая для бота и сайта) · `src/api` — HTTP · `src/bot` — Telegram · `src/services/channel.ts` — синхронизация с каналом.

## Модерация
Новое объявление → `pending` → админ в Telegram жмёт «Одобрить» → `active`, пост уходит в канал, владельцу приходит уведомление. Админ-API: `GET /api/admin/pending|stats`, `POST /api/admin/listings/:id/approve|reject|block` (заголовок `Authorization: Bearer <ADMIN_TOKEN>`).

## Аналитика
`POST /api/visits` (UTM) → `id`; `POST /api/events/contact {listingId, kind, visitId}`; сводка — `GET /api/admin/stats`.


## Эксплуатация (этап A)

**Администраторы.** Первых задайте `ADMIN_TG_IDS` (числовые Telegram id) или командой:
`npm run admin -- create --tg-id 123456789 --label ноутбук` — токен показывается один раз, в БД только хэш.
`npm run admin -- list` / `npm run admin -- revoke --id N`. API: `Authorization: Bearer trx_...`. Все действия пишутся в `audit_log` с ID админа.

**Тесты** идут только на отдельной БД `*_test` (`TEST_DATABASE_URL`), `npm test`. `config.ts` не даст запустить тесты на боевой БД и наоборот.

**Production.** `cp .env.production.example .env.production`, заполнить, затем
`docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build`. Порт БД наружу не публикуется;
приложение слушает только 127.0.0.1:3000 — выставлять через nginx/Caddy с HTTPS. Бот: `BOT_MODE=webhook` + `WEBHOOK_URL` + `WEBHOOK_SECRET`.

**Резервные копии.** `DATABASE_URL=... bash scripts/backup.sh` (pg_dump, ротация `KEEP=14`), затем
`DATABASE_URL=... bash scripts/verify-restore.sh backups/<файл>.dump` — разворачивает во временную БД, сравнивает число строк
по всем таблицам, удаляет её; код выхода ≠ 0 при расхождении. Запускайте по cron ежедневно и храните копии вне сервера.

**Очередь публикаций в канал.** `GET /api/admin/channel-jobs?status=failed`, повтор: `POST /api/admin/channel-jobs/:listingId/retry`.

## Хранилище фото (этап A, миграция 015)
Фото объявлений могут лежать на локальном диске (`PHOTO_STORAGE_DIR`, в work-compose — том `/opt/taxirent-work/media`). Формат: WebP без метаданных, «полный» вариант ≤1600 px и миниатюра ≤480 px; ключ `ph/<объявление>/<фото>-<sha8>-full|thumb.webp` строит только сервер. Чтение: диск (размер и sha256 каждого файла сверяются с записью в БД) → при отсутствии/повреждении файла запасной путь через Telegram (`tg_file_id` не удаляется). Без `PHOTO_STORAGE_DIR` поведение прежнее.
Перенос существующих фото: `node dist/scripts/photo-migrate.js` — по умолчанию dry-run (только подсчёт); `--apply [--limit N≥1] [--listing ID]` переносит; `--verify` проверяет целостность перенесённых файлов, `--verify --apply` переносит повреждённые/пропавшие заново. Повторный запуск безопасен; одновременно работает один перенос (блокировка в БД, второй завершается с кодом 3); неизвестные параметры и `--limit 0` отклоняются (код 2). Обработка — по одному фото за раз.
Каталог на хосте нужно создать заранее и отдать uid 1000 (команды — в комментарии `deploy/work/docker-compose.work.yml`). Резервное копирование каталога — этап B.
**Отключить хранилище:** в `deploy/work/.env.work` добавить строку `PHOTO_STORAGE_DIR=` (пустое значение) и перезапустить app; файл compose править не нужно. Фото снова отдаются только из Telegram, файлы на диске остаются нетронутыми.
**Откат.** Предпочтительный production-откат — ТОЛЬКО КОД (вернуть предыдущий образ): схема 015 аддитивна, старый код новые колонки не читает, перенесённые фото продолжают отдаваться из Telegram; схему и файлы не трогать. `db/rollback/015_down.sql` — крайний случай и только ПОСЛЕ отката кода (новый код на откатанной схеме работать не будет): он отказывается работать при наличии фото только на диске (без `tg_file_id`), обнуляет `storage_key` (после повторного накатывания фото переносятся заново с теми же именами файлов), удаляет лишь добавленные колонки; файлы на диске не удаляет.

## Создание объявления через сайт (этап B1, миграция 016)
Серверная часть без веб-интерфейса; **по умолчанию выключена** (`WEB_LISTINGS_ENABLED` не задан). Нужны также `PHOTO_STORAGE_DIR` и сессия сайта.
- `POST /api/web/me/staged-photos?draft=<uuid>` — тело = байты JPEG/PNG/WebP (`Content-Type: image/jpeg|png|webp`, ≤10 МБ). Фото обрабатывается как фото из Telegram (WebP, без метаданных, миниатюра) и хранится 24 часа (`photo_staging`). Не более 3 на черновик, 9 неиспользованных и 30 попыток в час на пользователя; повтор той же фотографии идемпотентен.
  `GET /api/web/me/staged-photos?draft=…` — список, `GET /api/web/me/staged-photos/:id` — миниатюра, `DELETE /api/web/me/staged-photos/:id?draft=<uuid>` — удаление (только владелец; `draft` обязателен и сверяется).
  Загрузка отклоняется ДО чтения тела: выключенная функция → 503, второй параллельный запрос того же пользователя → 429 `upload_in_progress`, более 3 одновременных на сервер → 429 `busy` (слот освобождается при завершении/обрыве). Повтор уже принятых байт отдаёт прежнюю загрузку даже в заполненном черновике.
  Создание: если исход COMMIT неизвестен (обрыв связи), окончательные файлы не удаляются; ответ 503 `unknown` — повторите отправку с тем же `draft_id` (дубль не создастся).
- `POST /api/web/me/listings` — тело: поля объявления (snake_case) + `draft_id` + `photo_ids` (1–3). Создаётся через тот же `createCarListingEx`, статус `pending`, источник `web`, владелец только из сессии, контакт — телефон аккаунта (Telegram не нужен). Идемпотентно по `draft_id`. Лимиты: 10 объявлений в час и 10 в ожидании модерации. Модераторы получают уведомление в боте.
- Очистка просроченных/потраченных загрузок — в `runMaintenance` (файлы удаляются раньше строк).
- **Перед включением:** (1) `bash deploy/work/backup-set.sh` (согласованный комплект: дамп БД, затем медиа, в одном каталоге `set-…`) и `bash deploy/work/verify-backup-set.sh` (восстанавливает дамп во временную БД и сверяет фото с медиа ТОГО ЖЕ комплекта); отдельные `backup-media.sh`/`verify-media-restore.sh` остаются для одного медиа; (2) независимая копия вне сервера (`MEDIA_BACKUP_RSYNC` или scp); (3) блок из `deploy/work/nginx/staged-photos.location.example` в nginx (иначе 413); (4) `WEB_LISTINGS_ENABLED=1` в `.env.work` + `docker compose … up -d --no-deps app`.
- **Ограничения этапа:** публикация в Telegram-канал фото, загруженных через сайт, не реализована (пост одобренного объявления уйдёт без фото) — этап B2; после появления объявлений с фото только на диске `PHOTO_STORAGE_DIR` отключать нельзя (фото перестанут открываться).
- Откат: выключить `WEB_LISTINGS_ENABLED`; схема — `db/rollback/016_down.sql` (удаляет только `photo_staging`).

## Миграции авторизации (этап 1.1)
`004_auth_roles_identities`, `005_auth_sessions`, `006_auth_challenges` — только добавляют таблицы/триггеры; `users`, `telegram_accounts`, `api_tokens` не меняются.
Откат (на копии БД, затем при необходимости на боевой после бэкапа): `for n in 006 005 004; do psql -v ON_ERROR_STOP=1 -1 -f db/rollback/${n}_down.sql "$DATABASE_URL"; done`.
Перед миграцией на боевой БД: `bash scripts/backup.sh`, затем `bash scripts/verify-restore.sh <дамп>`.


## Сессии и токены (этап 1.3)

- **Access Token** — JWT HS256, 15 минут, claims `sub`, `sid`, `iat`, `exp`, `kid` (+ `iss`/`aud`). Роли в токене нет: на каждом запросе из БД читаются сессия (не отозвана, не истекла, `sub` и `sid` согласованы), `is_blocked` и роли `user_roles`.
- **Refresh Token** — 256 бит (`rt_…`), в БД только SHA-256. Бездействие 30 дней, абсолютный срок сессии 90 дней (не продлевается). Ротация при каждом обновлении, `request_id` (uuid) обязателен: повтор той же операции в течение 5 минут возвращает тот же токен (потеря ответа), любое другое повторное использование отзывает сессию.
- **Ключи** — только окружение: `AUTH_JWT_KEYS=kid2:секрет,kid1:секрет` (первый подписывает, остальные только проверяют; секрет ≥ 32 символов) и `AUTH_REFRESH_KEY` (≥ 32 символов; смена отзывает все refresh-токены). Ротация JWT-ключа: добавить новый первым → через 15 минут убрать старый. В production ключи обязательны.
- **API**: `POST /api/auth/refresh`, `POST /api/auth/logout`, `POST /api/auth/logout-all`, `GET /api/auth/sessions`, `DELETE /api/auth/sessions/:id`, `GET /api/me`. Админ-API принимает JWT-сессии и прежние `trx_`-токены; права: moderator — очередь, одобрить/отклонить, блокировка объявлений, фото; admin — всё.

## Вход через Telegram (этап 1.4)
Три способа входа создают одну и ту же сессию (этап 1.3, `auth_sessions`), аккаунт один: `resolveTelegramUser` находит или создаёт его по Telegram ID.
Требуются `BOT_TOKEN` и `BOT_USERNAME` (имя бота без `@`). Без них Widget/Mini App отвечают 503.

| Способ | Эндпоинты | Проверки |
|---|---|---|
| Deep-link через бота | `POST /api/auth/telegram/challenge` → ссылка `t.me/<bot>?start=…`, `match_number`, `poll_secret`; `POST …/challenge/:id/poll` | в БД только хэши; в боте 6 кнопок с числами (верное — на экране клиента) и «Это не я»; ОДНА ошибка или «Это не я» → отказ навсегда; бот показывает серверный контекст (клиент по User-Agent, маска IP, возраст запроса) и предупреждение; после входа владельцу уходит уведомление с кнопкой «Завершить все сессии»; TTL 5 мин; итог выдаётся один раз; потерянный ответ опроса можно повторить 5 мин, пока нет первой ротации |
| Login Widget | `POST /api/auth/telegram/widget` (поля виджета как есть) | HMAC с ключом SHA256(токен бота); `auth_date` ≤ 5 мин; одноразовость (`telegram_auth_replay`) |
| Mini App | `POST /api/auth/telegram/miniapp` `{init_data}` | до 32 полей, initData ≤ 8192 байт; HMAC с ключом HMAC("WebAppData", токен); `auth_date` ≤ 15 мин; одноразовость |

Привязка Telegram к существующему аккаунту — только из действующей JWT-сессии, вход в которой не старше 15 минут (иначе `403 step_up_required`; нужен новый вход):
`POST /api/auth/telegram/link/challenge` + `…/link/challenge/:id/complete`, `…/link/widget`, `…/link/miniapp`. Отвязка: `DELETE /api/auth/identities/telegram` (последний способ входа не отвязывается).
Telegram ID другого аккаунта → `409 identity_conflict`; автоматического объединения по имени/телефону нет.
Любая неудача входа — `401 {"error":"auth_failed"}`: причина и существование аккаунта не раскрываются. Счётчики неудач — в БД (`auth_throttle`).
Для Widget используйте режим JS-callback + POST (не `data-auth-url`): подписанные данные не должны попадать в URL и журналы.

Ограничение: число-сверка и контекст — это снижение риска, а НЕ полная защита от фишинга-ретрансляции (жертва может подтвердить вход злоумышленника, если не сверит число и клиент). Метка устройства от клиента не принимается; приложения должны слать User-Agent `TaxiRent-Android/<версия>` / `TaxiRent-iOS/<версия>`.
