-- Откат 025: убирает флаг тестового аккаунта. Поведение остальных пользователей не меняется.
DROP TRIGGER IF EXISTS users_is_test ON users;
DROP TRIGGER IF EXISTS listings_is_test ON listings;
DROP FUNCTION IF EXISTS trg_users_is_test();
DROP FUNCTION IF EXISTS trg_listings_is_test();
ALTER TABLE listings DROP COLUMN is_test;
ALTER TABLE users    DROP COLUMN is_test;
DELETE FROM schema_migrations WHERE name = '025_test_account.sql';
