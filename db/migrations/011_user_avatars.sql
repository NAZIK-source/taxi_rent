-- Необязательный аватар владельца: одна небольшая квадратная миниатюра на аккаунт (WebP 256×256, исходник не хранится).
-- Постоянного тома у app в production нет, поэтому хранение — в PostgreSQL. Таблица новая и независимая: старый код её не читает,
-- откат кода без отката схемы безопасен. Номер 010 зарезервирован за отложенной миграцией авторизации 1.5 и здесь намеренно пропущен.
CREATE TABLE IF NOT EXISTS user_avatars (
  user_id      bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  content_type text        NOT NULL DEFAULT 'image/webp' CHECK (content_type = 'image/webp'),
  data         bytea       NOT NULL CHECK (octet_length(data) BETWEEN 1 AND 65536),
  version      text        NOT NULL CHECK (version ~ '^[0-9a-f]{16}$'),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
