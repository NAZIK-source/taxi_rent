-- Откат 015: удаляются только добавленные колонки/ограничения/индекс. Строки photos, tg_file_id и storage_key не меняются,
-- файлы на диске не трогаются (после отката кода они просто не используются). Старый код работает без них.
DROP INDEX IF EXISTS photos_unmirrored;
ALTER TABLE photos
  DROP CONSTRAINT IF EXISTS photos_storage_key_fmt,
  DROP CONSTRAINT IF EXISTS photos_thumb_key_fmt,
  DROP CONSTRAINT IF EXISTS photos_content_type_ck,
  DROP CONSTRAINT IF EXISTS photos_sha256_fmt;
ALTER TABLE photos
  DROP COLUMN IF EXISTS thumb_key, DROP COLUMN IF EXISTS content_type, DROP COLUMN IF EXISTS bytes,
  DROP COLUMN IF EXISTS width, DROP COLUMN IF EXISTS height, DROP COLUMN IF EXISTS sha256, DROP COLUMN IF EXISTS stored_at,
  DROP COLUMN IF EXISTS mirror_attempts, DROP COLUMN IF EXISTS mirror_failed_at, DROP COLUMN IF EXISTS mirror_fail_reason;
DELETE FROM schema_migrations WHERE name = '015_photo_storage.sql';
