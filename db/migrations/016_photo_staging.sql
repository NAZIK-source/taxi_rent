-- Этап B1: временное хранение фото, загруженных через сайт, до создания объявления. Аддитивно: существующие таблицы не меняются.
-- Строка живёт 24 часа (expires_at); после создания объявления помечается claimed_at и удаляется обслуживанием вместе с файлами.
CREATE TABLE photo_staging (
  id            bigserial PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  draft_id      text   NOT NULL CHECK (draft_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  storage_key   text   NOT NULL CHECK (storage_key ~ '^st/[0-9]{1,12}/[0-9]{1,12}-[0-9a-f]{8}-full\.webp$'),
  thumb_key     text   NOT NULL CHECK (thumb_key   ~ '^st/[0-9]{1,12}/[0-9]{1,12}-[0-9a-f]{8}-thumb\.webp$'),
  sha256        text   NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),          -- хэш обработанного (WebP) фото
  src_sha256    text   NOT NULL CHECK (src_sha256 ~ '^[0-9a-f]{64}$'),      -- хэш присланных байт: повтор той же загрузки узнаётся до обработки
  thumb_sha256  text   NOT NULL CHECK (thumb_sha256 ~ '^[0-9a-f]{64}$'),
  bytes         integer NOT NULL CHECK (bytes > 0),
  thumb_bytes   integer NOT NULL CHECK (thumb_bytes > 0),
  width         integer NOT NULL,
  height        integer NOT NULL,
  position      smallint NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  claimed_at    timestamptz,
  claimed_listing_id bigint REFERENCES listings(id) ON DELETE SET NULL
);
-- одна и та же фотография в одном черновике не дублируется (повторная загрузка идемпотентна)
CREATE UNIQUE INDEX photo_staging_dedup ON photo_staging (user_id, draft_id, sha256) WHERE claimed_at IS NULL;
CREATE UNIQUE INDEX photo_staging_dedup_src ON photo_staging (user_id, draft_id, src_sha256) WHERE claimed_at IS NULL;
CREATE INDEX photo_staging_user ON photo_staging (user_id, draft_id) WHERE claimed_at IS NULL;
CREATE INDEX photo_staging_gc ON photo_staging (expires_at);
CREATE INDEX photo_staging_claimed ON photo_staging (claimed_at) WHERE claimed_at IS NOT NULL;
CREATE INDEX photo_staging_listing ON photo_staging (claimed_listing_id) WHERE claimed_listing_id IS NOT NULL;   -- FK индексируется (проверяется тестом схемы)
