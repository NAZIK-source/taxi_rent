-- ВНИМАНИЕ: стирает переписку. Для отката приложения НЕ запускать: старый код с этими таблицами совместим.
DROP TABLE IF EXISTS whatsapp_messages;
DROP TABLE IF EXISTS whatsapp_webhook_events;
DELETE FROM schema_migrations WHERE name = '020_whatsapp_webhook.sql';
