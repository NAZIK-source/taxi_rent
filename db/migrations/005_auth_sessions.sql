-- Этап 1.1: сессии и refresh-токены. Только новые таблицы.
--
-- Алгоритм обновления (реализуется в 1.3), под который рассчитана схема:
--  * refresh-токен поколения N = HMAC(AUTH_REFRESH_KEY, refresh_salt || N). В БД лежит только SHA-256 токена.
--  * клиент присылает refresh + request_id (uuid операции). Строка поколения N под блокировкой FOR UPDATE:
--      - не использована: помечается used_at, rotation_request_id; создаётся поколение N+1;
--      - уже использована ТЕМ ЖЕ request_id в окне повтора: возвращается тот же токен N+1 (идемпотентно, ничего нового не выдаётся);
--      - использована другой операцией / вне окна: сессия отзывается (revoke_reason = 'refresh_reuse').
--  * параллельные запросы сериализуются блокировкой строки, поэтому разные токены одной ротации выдать невозможно.
CREATE TABLE IF NOT EXISTS auth_sessions (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       bigint      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  auth_method   text        NOT NULL CHECK (auth_method IN ('telegram_bot','telegram_widget','telegram_miniapp')),
  refresh_salt  bytea       NOT NULL CHECK (octet_length(refresh_salt) = 32),
  generation    integer     NOT NULL DEFAULT 0 CHECK (generation >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  auth_time     timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  revoke_reason text,
  device_label  text,
  ip_hash       text,
  user_agent    text,
  CONSTRAINT auth_sessions_expiry_chk  CHECK (expires_at > created_at),
  CONSTRAINT auth_sessions_revoked_pair CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS auth_sessions_user_active_idx ON auth_sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx     ON auth_sessions (expires_at);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id                  bigserial   PRIMARY KEY,
  session_id          uuid        NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  generation          integer     NOT NULL CHECK (generation >= 0),
  token_hash          text        NOT NULL UNIQUE,
  issued_at           timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  used_at             timestamptz,
  rotation_request_id uuid,
  CONSTRAINT refresh_tokens_session_generation_key UNIQUE (session_id, generation),
  CONSTRAINT refresh_tokens_used_pair CHECK ((used_at IS NULL) = (rotation_request_id IS NULL))
);
CREATE INDEX IF NOT EXISTS refresh_tokens_expires_idx ON refresh_tokens (expires_at);

-- Блокировка пользователя немедленно отзывает все его сессии (в дополнение к проверке is_blocked при каждом запросе).
CREATE OR REPLACE FUNCTION trg_users_block_revokes_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'user_blocked' WHERE user_id = NEW.id AND revoked_at IS NULL;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS users_block_revokes_sessions ON users;
CREATE TRIGGER users_block_revokes_sessions AFTER UPDATE OF is_blocked ON users FOR EACH ROW
  WHEN (NEW.is_blocked AND NOT OLD.is_blocked) EXECUTE FUNCTION trg_users_block_revokes_sessions();
