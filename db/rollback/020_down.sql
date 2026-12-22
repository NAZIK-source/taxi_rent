DROP TABLE IF EXISTS whatsapp_messages;
DROP TABLE IF EXISTS whatsapp_webhook_events;
DELETE FROM schema_migrations WHERE name = '020_whatsapp_webhook.sql';
