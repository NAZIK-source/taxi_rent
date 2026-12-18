-- Откат 014: пароли удаляются (входить можно по коду на почту/Telegram как раньше), пользователи и объявления не затрагиваются.
DELETE FROM auth_sessions WHERE auth_method = 'password';
DELETE FROM auth_email_attempts WHERE purpose = 'reset';
ALTER TABLE auth_email_attempts DROP CONSTRAINT IF EXISTS auth_email_attempts_purpose_check;
ALTER TABLE auth_email_attempts ADD CONSTRAINT auth_email_attempts_purpose_check CHECK (purpose IN ('login','link'));
ALTER TABLE auth_sessions DROP CONSTRAINT IF EXISTS auth_sessions_auth_method_check;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_auth_method_check CHECK (auth_method IN ('telegram_bot','telegram_widget','telegram_miniapp','email_code'));
DROP TABLE IF EXISTS auth_passwords;
DELETE FROM schema_migrations WHERE name = '014_password_login.sql';
