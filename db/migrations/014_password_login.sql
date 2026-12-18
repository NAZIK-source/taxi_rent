-- Вход по паролю (email + пароль), восстановление пароля одноразовым кодом.
-- Пароли только в виде scrypt-хэша (соль и параметры внутри строки). Существующие аккаунты пароля не имеют и входят как раньше.
CREATE TABLE IF NOT EXISTS auth_passwords (
  user_id    bigint      PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  hash       text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE auth_sessions DROP CONSTRAINT IF EXISTS auth_sessions_auth_method_check;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_auth_method_check CHECK (auth_method IN ('telegram_bot','telegram_widget','telegram_miniapp','email_code','password'));

ALTER TABLE auth_email_attempts DROP CONSTRAINT IF EXISTS auth_email_attempts_purpose_check;
ALTER TABLE auth_email_attempts ADD CONSTRAINT auth_email_attempts_purpose_check CHECK (purpose IN ('login','link','reset'));
