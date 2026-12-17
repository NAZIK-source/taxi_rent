-- Вход и регистрация по одноразовому коду на email + обязательный контактный телефон при новой регистрации.
-- Только ДОБАВЛЯЕТ объекты; существующие данные, привязки и объявления не меняются. Идемпотентна.
-- Номер 010 зарезервирован за отложенной миграцией авторизации 1.5 и здесь намеренно пропущен.

-- 1) Новый способ входа сессии. Привязки уже допускают provider='email' (миграция 004), поэтому auth_identities не трогаем.
ALTER TABLE auth_sessions DROP CONSTRAINT IF EXISTS auth_sessions_auth_method_check;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_auth_method_check CHECK (auth_method IN ('telegram_bot','telegram_widget','telegram_miniapp','email_code'));

-- 2) Попытка входа/привязки по email. В хранилище только HMAC-хэш кода (серверный секрет); сам код и секрет браузера не хранятся.
CREATE TABLE IF NOT EXISTS auth_email_attempts (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose         text        NOT NULL CHECK (purpose IN ('login','link')),
  email           text        NOT NULL,
  browser_hash    text        NOT NULL,                       -- sha256 секрета из HttpOnly-cookie браузера, начавшего попытку
  code_hash       text        NOT NULL,
  link_user_id    bigint      REFERENCES users(id) ON DELETE CASCADE,   -- только для привязки: пользователь
  link_session_id uuid,                                       -- только для привязки: конкретная сессия
  status          text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','consumed','cancelled','expired','failed')),
  checks          int         NOT NULL DEFAULT 0,             -- неверных проверок кода (после 5 попытка закрывается)
  sends           int         NOT NULL DEFAULT 1,
  last_sent_at    timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  verified_at     timestamptz,
  consumed_at     timestamptz,
  session_id      uuid,
  CONSTRAINT auth_email_attempts_link_ck CHECK ((purpose = 'link') = (link_user_id IS NOT NULL AND link_session_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS auth_email_attempts_created_idx ON auth_email_attempts (created_at);
CREATE INDEX IF NOT EXISTS auth_email_attempts_link_user_idx ON auth_email_attempts (link_user_id);

-- 3) Незавершённая регистрация на сайте: строка есть у каждого, кто создан входом на сайте; completed_at пуст, пока не введён контакт.
--    Существующие пользователи строк не получают и ничем не ограничиваются.
CREATE TABLE IF NOT EXISTS web_registrations (
  user_id      bigint      PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

-- 4) Контактный телефон, введённый вручную при регистрации. НЕ users.phone (его берёт бот для объявления, и он подтверждается собственным контактом
--    Telegram), НЕ auth_identities, без уникальности: введённый вручную номер не подтверждён и не должен блокировать чужой.
CREATE TABLE IF NOT EXISTS user_contacts (
  user_id    bigint      PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  phone      text        NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
  source     text        NOT NULL DEFAULT 'web_registration' CHECK (source = 'web_registration'),
  created_at timestamptz NOT NULL DEFAULT now()
);
