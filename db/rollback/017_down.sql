-- Откат 017: удаляет таблицу защиты от слепой повторной публикации. Посты (channel_posts) не затрагиваются.
DROP TABLE IF EXISTS channel_send_guard;
DELETE FROM schema_migrations WHERE name = '017_channel_send_guard.sql';
