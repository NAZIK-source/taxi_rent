-- Откат 015 (КРАЙНИЙ СЛУЧАЙ). В production предпочтителен откат ТОЛЬКО КОДА на предыдущий образ: новые колонки nullable/с DEFAULT,
-- старый код их не читает, tg_file_id не менялся, фото продолжают отдаваться из Telegram. Схему удаляют, только если это действительно нужно.
-- Что делает этот скрипт:
--  1) отказывается работать, если есть фото ТОЛЬКО на диске (tg_file_id IS NULL) — они были бы потеряны (появляются с этапа B);
--  2) обнуляет storage_key у перенесённых фото: после повторного накатывания 015 они переносятся заново идемпотентно (те же имена файлов),
--     и не остаётся ссылок на файлы без метаданных (хэшей) для проверки целостности;
--  3) удаляет только добавленные колонки, ограничения и индекс. Файлы на диске НЕ удаляются (после отката они просто не используются).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM photos WHERE tg_file_id IS NULL AND storage_key IS NOT NULL) THEN
    RAISE EXCEPTION 'откат 015 невозможен: есть фото, лежащие только на диске (без tg_file_id)';
  END IF;
END $$;
UPDATE photos SET storage_key = NULL WHERE storage_key IS NOT NULL;
DROP INDEX IF EXISTS photos_unmirrored;
ALTER TABLE photos
  DROP CONSTRAINT IF EXISTS photos_storage_key_fmt,
  DROP CONSTRAINT IF EXISTS photos_thumb_key_fmt,
  DROP CONSTRAINT IF EXISTS photos_content_type_ck,
  DROP CONSTRAINT IF EXISTS photos_sha256_fmt,
  DROP CONSTRAINT IF EXISTS photos_thumb_sha256_fmt;
ALTER TABLE photos
  DROP COLUMN IF EXISTS thumb_key, DROP COLUMN IF EXISTS content_type, DROP COLUMN IF EXISTS bytes,
  DROP COLUMN IF EXISTS width, DROP COLUMN IF EXISTS height, DROP COLUMN IF EXISTS sha256,
  DROP COLUMN IF EXISTS thumb_sha256, DROP COLUMN IF EXISTS thumb_bytes, DROP COLUMN IF EXISTS stored_at,
  DROP COLUMN IF EXISTS mirror_attempts, DROP COLUMN IF EXISTS mirror_failed_at, DROP COLUMN IF EXISTS mirror_fail_reason;
DELETE FROM schema_migrations WHERE name = '015_photo_storage.sql';
