-- Откат 004 (сначала откатите 006 и 005). Колонка users.role и все старые данные остаются как были.
DROP TRIGGER IF EXISTS users_after_insert ON users;
DROP TRIGGER IF EXISTS users_role_promoted ON users;
DROP TRIGGER IF EXISTS users_role_demote_guard ON users;
DROP TRIGGER IF EXISTS listings_grant_landlord ON listings;
DROP TRIGGER IF EXISTS telegram_accounts_mirror ON telegram_accounts;
DROP TABLE IF EXISTS auth_identities, user_roles;
DROP FUNCTION IF EXISTS trg_users_after_insert(), trg_users_role_promoted(), trg_users_role_demote_guard(),
  trg_listings_grant_landlord(), trg_telegram_accounts_mirror(), trg_user_roles_admin_granted(),
  trg_user_roles_protect_last_admin(), trg_user_roles_admin_revoked(), trg_user_roles_immutable(),
  trg_auth_identities_protect_last(), trg_auth_identities_immutable();
DELETE FROM schema_migrations WHERE name = '004_auth_roles_identities.sql';
