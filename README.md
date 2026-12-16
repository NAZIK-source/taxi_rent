# RentHub
Единая платформа аренды (старт: авто, Алматы). API + Telegram-бот на одной PostgreSQL.

## Запуск
1. `docker compose up -d` (или свой PostgreSQL) → `cp .env.example .env`
2. В `.env`: `BOT_TOKEN` от @BotFather, `CHANNEL_ID` (@username публичного канала; бот — админ канала с правом публикации).
3. `npm install && npm start` — миграции применятся сами.
4. `npm test` — проверки API и сервисов (нужна БД из `.env`).

## API
`GET /api/listings?city=almaty&priceMax=20000&gearbox=auto&sort=price_asc` · `GET /api/listings/:id` · `GET /api/meta` · `GET /api/photos/:id` · `GET /api/health`

## Структура
`db/migrations` — схема · `src/services` — вся бизнес-логика (общая для бота и сайта) · `src/api` — HTTP · `src/bot` — Telegram · `src/services/channel.ts` — синхронизация с каналом.
