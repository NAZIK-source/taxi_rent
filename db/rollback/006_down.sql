-- Откат 006. Запуск: psql -v ON_ERROR_STOP=1 -1 -f db/rollback/006_down.sql   (старые таблицы не затрагиваются)
DROP TABLE IF EXISTS auth_throttle, telegram_auth_replay, auth_challenges;
DELETE FROM schema_migrations WHERE name = '006_auth_challenges.sql';
