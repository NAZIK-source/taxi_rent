-- Откат 022. ТОЛЬКО после отката кода. Решения бота (moderated_by) в объявлениях остаются; служебный пользователь удаляется, только если на него нет ссылок.
-- Служебный пользователь удаляется только если на него нет ссылок.
DROP TABLE IF EXISTS listing_automod;
DO $$ DECLARE uid bigint; BEGIN
  SELECT user_id INTO uid FROM automod_actor;
  DROP TABLE IF EXISTS automod_actor;
  IF uid IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM listings WHERE moderated_by = uid)
     AND NOT EXISTS (SELECT 1 FROM audit_log WHERE actor_id = uid) THEN
    DELETE FROM users WHERE id = uid;
  END IF;
END $$;
DELETE FROM schema_migrations WHERE name = '022_automod.sql';
