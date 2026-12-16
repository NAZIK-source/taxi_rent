-- Этап 1.1: одноразовые вызовы входа через Telegram-бота, защита от повторов Telegram-payload, лимиты попыток в БД.
CREATE TABLE IF NOT EXISTS auth_challenges (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose          text        NOT NULL CHECK (purpose IN ('login','link')),
  start_token_hash text        NOT NULL UNIQUE,   -- токен из deep-link t.me/bot?start=...; в БД только хэш
  poll_secret_hash text        NOT NULL,          -- секрет клиента для опроса результата; в БД только хэш
  status           text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','consumed','denied','expired')),
  link_user_id     bigint      REFERENCES users(id) ON DELETE CASCADE,
  tg_id            bigint,
  match_number     smallint    NOT NULL CHECK (match_number BETWEEN 10 AND 99),  -- число-сверка против фишинга «подтверди вход»
  device_label     text,
  ip_hash          text,
  attempts         smallint    NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 20),
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  confirmed_at     timestamptz,
  consumed_at      timestamptz,
  CONSTRAINT auth_challenges_link_user_chk CHECK ((purpose = 'link') = (link_user_id IS NOT NULL)),
  CONSTRAINT auth_challenges_confirmed_chk CHECK (status NOT IN ('confirmed','consumed') OR (tg_id IS NOT NULL AND confirmed_at IS NOT NULL)),
  CONSTRAINT auth_challenges_consumed_chk  CHECK ((status = 'consumed') = (consumed_at IS NOT NULL)),
  CONSTRAINT auth_challenges_expiry_chk    CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS auth_challenges_link_user_idx ON auth_challenges (link_user_id) WHERE link_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS auth_challenges_expires_idx   ON auth_challenges (expires_at);

-- Каждый подписанный Telegram payload (Login Widget / Mini App) принимается один раз.
CREATE TABLE IF NOT EXISTS telegram_auth_replay (
  payload_hash text        PRIMARY KEY,
  tg_id        bigint      NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('widget','miniapp')),
  used_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_auth_replay_used_idx ON telegram_auth_replay (used_at);

-- Счётчики попыток авторизации (общие для всех экземпляров сервиса, в отличие от лимитов в памяти).
CREATE TABLE IF NOT EXISTS auth_throttle (
  key          text        NOT NULL,
  window_start timestamptz NOT NULL,
  count        integer     NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (key, window_start)
);
CREATE INDEX IF NOT EXISTS auth_throttle_window_idx ON auth_throttle (window_start);
