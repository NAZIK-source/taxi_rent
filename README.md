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
