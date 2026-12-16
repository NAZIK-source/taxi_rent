-- Откат 009.
ALTER TABLE auth_challenges DROP COLUMN IF EXISTS ip_hint, DROP COLUMN IF EXISTS client_summary, DROP COLUMN IF EXISTS user_agent, DROP COLUMN IF EXISTS client_kind;
DELETE FROM schema_migrations WHERE name = '009_auth_challenge_context.sql';
