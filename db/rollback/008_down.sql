-- Откат 008.
DROP INDEX IF EXISTS auth_challenges_session_idx;
ALTER TABLE auth_challenges DROP COLUMN IF EXISTS session_id;
DELETE FROM schema_migrations WHERE name = '008_auth_challenge_session.sql';
