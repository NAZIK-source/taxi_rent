-- Этап A «независимое хранение фотографий»: метаданные файлов на локальном диске. Миграция только аддитивная:
-- новые колонки nullable (или с DEFAULT), старый код их не читает, tg_file_id остаётся и служит запасным источником.
-- Колонка storage_key уже есть с 001_init; здесь — формат её значения и то, что нужно рядом (миниатюра, размеры, хэш, учёт переноса).
ALTER TABLE photos
  ADD COLUMN IF NOT EXISTS thumb_key          text,
  ADD COLUMN IF NOT EXISTS content_type       text,
  ADD COLUMN IF NOT EXISTS bytes              integer,         -- размер полного файла
  ADD COLUMN IF NOT EXISTS width              smallint,
  ADD COLUMN IF NOT EXISTS height             smallint,
  ADD COLUMN IF NOT EXISTS sha256             text,            -- sha256 полного файла
  ADD COLUMN IF NOT EXISTS thumb_sha256      text,            -- sha256 миниатюры
  ADD COLUMN IF NOT EXISTS thumb_bytes       integer,
  ADD COLUMN IF NOT EXISTS stored_at          timestamptz,
  ADD COLUMN IF NOT EXISTS mirror_attempts    smallint    NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mirror_failed_at   timestamptz,
  ADD COLUMN IF NOT EXISTS mirror_fail_reason text;

-- NOT VALID: проверяются только новые и изменяемые строки (существующие данные не сканируются и миграцию не ломают).
ALTER TABLE photos ADD CONSTRAINT photos_storage_key_fmt
  CHECK (storage_key IS NULL OR storage_key ~ '^ph/[0-9]{1,12}/[0-9]{1,12}-[0-9a-f]{8}-full\.webp$') NOT VALID;
ALTER TABLE photos ADD CONSTRAINT photos_thumb_key_fmt
  CHECK (thumb_key IS NULL OR thumb_key ~ '^ph/[0-9]{1,12}/[0-9]{1,12}-[0-9a-f]{8}-thumb\.webp$') NOT VALID;
ALTER TABLE photos ADD CONSTRAINT photos_content_type_ck CHECK (content_type IS NULL OR content_type = 'image/webp') NOT VALID;
ALTER TABLE photos ADD CONSTRAINT photos_sha256_fmt CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$') NOT VALID;
ALTER TABLE photos ADD CONSTRAINT photos_thumb_sha256_fmt CHECK (thumb_sha256 IS NULL OR thumb_sha256 ~ '^[0-9a-f]{64}$') NOT VALID;

-- Очередь переноса: только фото, которые ещё лежат лишь в Telegram.
CREATE INDEX IF NOT EXISTS photos_unmirrored ON photos (id) WHERE storage_key IS NULL AND tg_file_id IS NOT NULL;

-- ОТКАТ ПОСЛЕ ФАКТИЧЕСКОГО ПЕРЕНОСА: предпочтителен откат ТОЛЬКО КОДА (схема остаётся: старый код новые колонки не читает).
-- db/rollback/015_down.sql нужен лишь в крайнем случае и защищён от потери данных (см. комментарий в нём).
