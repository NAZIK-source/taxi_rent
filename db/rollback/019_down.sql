-- Откат 019: убирает согласия, расширение жалоб и запросы удаления. Жалобы на пользователей (без объявления) удаляются.
-- прежняя защита последнего способа входа (как в 004)
CREATE OR REPLACE FUNCTION trg_auth_identities_protect_last() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.verified_at IS NULL THEN RETURN OLD; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('auth_identity:' || OLD.user_id::text, 0));
  IF EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id)
     AND NOT EXISTS (SELECT 1 FROM auth_identities WHERE user_id = OLD.user_id AND id <> OLD.id AND verified_at IS NOT NULL) THEN
    RAISE EXCEPTION 'нельзя отвязать последний подтверждённый способ входа' USING ERRCODE = 'XT002';
  END IF;
  RETURN OLD;
END $$;
DROP TABLE IF EXISTS account_deletion_requests;
DROP TABLE IF EXISTS user_blocks;
DROP INDEX IF EXISTS reports_open_once_user;
DROP INDEX IF EXISTS reports_open_once_listing;
DROP INDEX IF EXISTS reports_open_idx;
ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_has_target;
DELETE FROM reports WHERE listing_id IS NULL;
ALTER TABLE reports DROP COLUMN IF EXISTS resolved_at, DROP COLUMN IF EXISTS resolved_by, DROP COLUMN IF EXISTS details, DROP COLUMN IF EXISTS target_user_id;
ALTER TABLE reports ALTER COLUMN listing_id SET NOT NULL;
DROP TABLE IF EXISTS user_consents;
DELETE FROM schema_migrations WHERE name = '019_play_compliance.sql';
