-- Откат 012: удаляет попытки входа по email, статусы регистрации и введённые контакты. Привязки email в auth_identities, пользователи,
-- объявления и сессии НЕ удаляются. Ограничение auth_sessions.auth_method остаётся расширенным (безвредно; сужать его нельзя, пока живы сессии email_code).
-- ВАЖНО: аккаунты, созданные только по email (без Telegram), после отката кода не смогут войти, пока не вернётся версия с email-входом.
DROP TABLE IF EXISTS auth_email_attempts;
DROP TABLE IF EXISTS web_registrations;
DROP TABLE IF EXISTS user_contacts;
DELETE FROM schema_migrations WHERE name = '012_email_login.sql';
