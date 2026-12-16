-- Откат 007 (сначала ничего откатывать не нужно: 007 применяется последней).
DROP TRIGGER IF EXISTS user_roles_no_blocked ON user_roles;
DROP FUNCTION IF EXISTS trg_user_roles_no_blocked();
DELETE FROM schema_migrations WHERE name = '007_auth_blocked_guard.sql';
