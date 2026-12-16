-- Откат 005 (сначала откатите 006, если применена).
DROP TRIGGER IF EXISTS users_block_revokes_sessions ON users;
DROP FUNCTION IF EXISTS trg_users_block_revokes_sessions();
DROP TABLE IF EXISTS refresh_tokens, auth_sessions;
DELETE FROM schema_migrations WHERE name = '005_auth_sessions.sql';
