-- Этап 1.1 (единая авторизация): роли и способы входа. Миграция только ДОБАВЛЯЕТ объекты, старые таблицы/колонки не меняются.
-- Идемпотентна: повторное выполнение файла безопасно (IF NOT EXISTS / OR REPLACE / ON CONFLICT DO NOTHING).
--
-- Старая роль users.role (renter/owner/company/admin) остаётся как «зеркало» для старого кода. Источник истины — user_roles.
-- Соответствие при переносе:
--   все пользователи                                  -> user
--   владелец любого объявления, а также company       -> landlord
--   admin                                             -> admin (+ user)
--   renter, owner без объявлений                      -> только user  (право landlord НЕ выдаётся автоматически)
--   moderator                                         -> никому (выдаётся вручную админом)

-- Короткая блокировка записи в связанные таблицы, чтобы перенос не потерял параллельные вставки старого бота.
LOCK TABLE users, listings, telegram_accounts IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE IF NOT EXISTS user_roles (
  user_id     bigint      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text        NOT NULL CHECK (role IN ('user','landlord','moderator','admin')),
  granted_by  bigint      REFERENCES users(id) ON DELETE SET NULL,
  granted_via text        NOT NULL DEFAULT 'api',
  granted_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role)
);
CREATE INDEX IF NOT EXISTS user_roles_role_idx       ON user_roles (role);
CREATE INDEX IF NOT EXISTS user_roles_granted_by_idx ON user_roles (granted_by) WHERE granted_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS auth_identities (
  id           bigserial   PRIMARY KEY,
  user_id      bigint      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider     text        NOT NULL CHECK (provider IN ('telegram','phone','email')),
  provider_uid text        NOT NULL,
  verified_at  timestamptz,
  verified_via text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  CONSTRAINT auth_identities_uid_format CHECK (
    CASE provider
      WHEN 'telegram' THEN provider_uid ~ '^[1-9][0-9]{0,18}$'
      WHEN 'phone'    THEN provider_uid ~ '^\+[1-9][0-9]{7,14}$'
      WHEN 'email'    THEN provider_uid = lower(provider_uid) AND provider_uid ~ '^[^@\s]+@[^@\s]+$' AND length(provider_uid) <= 320
    END),
  CONSTRAINT auth_identities_verified_pair CHECK ((verified_at IS NULL) = (verified_via IS NULL)),
  CONSTRAINT auth_identities_provider_uid_key UNIQUE (provider, provider_uid),   -- один внешний идентификатор = один аккаунт
  CONSTRAINT auth_identities_user_provider_key UNIQUE (user_id, provider)        -- у аккаунта не больше одного способа каждого типа
);

-- ---------------------------------------------------------------- перенос данных
INSERT INTO user_roles (user_id, role, granted_via)
  SELECT id, 'user', 'migration_004' FROM users
  ON CONFLICT DO NOTHING;
INSERT INTO user_roles (user_id, role, granted_via)
  SELECT u.id, 'landlord', 'migration_004' FROM users u
  WHERE u.role = 'company' OR EXISTS (SELECT 1 FROM listings l WHERE l.owner_id = u.id)
  ON CONFLICT DO NOTHING;
INSERT INTO user_roles (user_id, role, granted_via)
  SELECT id, 'admin', 'migration_004' FROM users WHERE role = 'admin'
  ON CONFLICT DO NOTHING;

INSERT INTO auth_identities (user_id, provider, provider_uid, verified_at, verified_via)
  SELECT user_id, 'telegram', tg_id::text, created_at, 'legacy_telegram' FROM telegram_accounts
  ON CONFLICT DO NOTHING;

-- Контроль переноса: при любом расхождении вся миграция откатывается (данные остаются нетронутыми).
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM users u WHERE NOT EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role='user');
  IF n > 0 THEN RAISE EXCEPTION 'миграция 004: % пользователей без роли user', n; END IF;
  SELECT count(*) INTO n FROM users u WHERE u.role='admin' AND NOT EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role='admin');
  IF n > 0 THEN RAISE EXCEPTION 'миграция 004: % администраторов не перенесено', n; END IF;
  SELECT count(*) INTO n FROM users u WHERE (u.role='company' OR EXISTS (SELECT 1 FROM listings l WHERE l.owner_id=u.id))
    AND NOT EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role='landlord');
  IF n > 0 THEN RAISE EXCEPTION 'миграция 004: % арендодателей не перенесено', n; END IF;
  SELECT count(*) INTO n FROM user_roles r JOIN users u ON u.id=r.user_id
    WHERE r.role='landlord' AND r.granted_via='migration_004' AND u.role<>'company' AND NOT EXISTS (SELECT 1 FROM listings l WHERE l.owner_id=u.id);
  IF n > 0 THEN RAISE EXCEPTION 'миграция 004: % лишних прав landlord', n; END IF;
  SELECT count(*) INTO n FROM telegram_accounts t
    WHERE NOT EXISTS (SELECT 1 FROM auth_identities i WHERE i.provider='telegram' AND i.provider_uid=t.tg_id::text AND i.user_id=t.user_id);
  IF n > 0 THEN RAISE EXCEPTION 'миграция 004: % Telegram-аккаунтов не перенесено (дубли у одного пользователя?)', n; END IF;
END $$;

-- ---------------------------------------------------------------- триггеры совместимости со старым ботом/кодом
-- Новый пользователь: роль user (НИКОГДА не landlord, несмотря на users.role DEFAULT 'owner').
CREATE OR REPLACE FUNCTION trg_users_after_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO user_roles (user_id, role, granted_via) VALUES (NEW.id, 'user', 'new_user') ON CONFLICT DO NOTHING;
  IF NEW.role = 'admin' THEN
    INSERT INTO user_roles (user_id, role, granted_via) VALUES (NEW.id, 'admin', 'legacy_sync') ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS users_after_insert ON users;
CREATE TRIGGER users_after_insert AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION trg_users_after_insert();

-- Старый код повышает до admin через users.role -> появляется строка в user_roles.
CREATE OR REPLACE FUNCTION trg_users_role_promoted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO user_roles (user_id, role, granted_via) VALUES (NEW.id, 'admin', 'legacy_sync') ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS users_role_promoted ON users;
CREATE TRIGGER users_role_promoted AFTER UPDATE OF role ON users FOR EACH ROW
  WHEN (NEW.role = 'admin' AND OLD.role IS DISTINCT FROM 'admin') EXECUTE FUNCTION trg_users_role_promoted();

-- Понижение через старую колонку запрещено, пока есть строка admin в user_roles (иначе источники истины разойдутся
-- и защита последнего администратора обходилась бы). Снимать роль нужно удалением из user_roles.
CREATE OR REPLACE FUNCTION trg_users_role_demote_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('taxirent.role_sync', true) IS DISTINCT FROM 'on'
     AND EXISTS (SELECT 1 FROM user_roles WHERE user_id = NEW.id AND role = 'admin') THEN
    RAISE EXCEPTION 'роль admin снимается только через user_roles' USING ERRCODE = 'XT003';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS users_role_demote_guard ON users;
CREATE TRIGGER users_role_demote_guard BEFORE UPDATE OF role ON users FOR EACH ROW
  WHEN (OLD.role = 'admin' AND NEW.role <> 'admin') EXECUTE FUNCTION trg_users_role_demote_guard();

-- Первое объявление делает владельца landlord (старый бот создаёт объявления напрямую).
CREATE OR REPLACE FUNCTION trg_listings_grant_landlord() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO user_roles (user_id, role, granted_via) VALUES (NEW.owner_id, 'landlord', 'listing_trigger') ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS listings_grant_landlord ON listings;
CREATE TRIGGER listings_grant_landlord AFTER INSERT OR UPDATE OF owner_id ON listings
  FOR EACH ROW EXECUTE FUNCTION trg_listings_grant_landlord();

-- Telegram-аккаунт, созданный старым ботом, становится подтверждённым способом входа (апдейты бота подписаны Telegram).
CREATE OR REPLACE FUNCTION trg_telegram_accounts_mirror() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO auth_identities (user_id, provider, provider_uid, verified_at, verified_via)
    VALUES (NEW.user_id, 'telegram', NEW.tg_id::text, now(), 'telegram_bot') ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS telegram_accounts_mirror ON telegram_accounts;
CREATE TRIGGER telegram_accounts_mirror AFTER INSERT ON telegram_accounts FOR EACH ROW EXECUTE FUNCTION trg_telegram_accounts_mirror();

-- Выдача admin через user_roles отражается в старой колонке (старый adminAuth читает users.role).
CREATE OR REPLACE FUNCTION trg_user_roles_admin_granted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE users SET role = 'admin' WHERE id = NEW.user_id AND role <> 'admin';
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS user_roles_admin_granted ON user_roles;
CREATE TRIGGER user_roles_admin_granted AFTER INSERT ON user_roles FOR EACH ROW
  WHEN (NEW.role = 'admin') EXECUTE FUNCTION trg_user_roles_admin_granted();

-- Защита последнего администратора НА УРОВНЕ БД: срабатывает при любом пути (API, SQL, каскад удаления пользователя).
-- Транзакционная advisory-блокировка сериализует параллельные снятия: второй увидит результат первого и получит отказ.
CREATE OR REPLACE FUNCTION trg_user_roles_protect_last_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.role <> 'admin' THEN RETURN OLD; END IF;
  PERFORM pg_advisory_xact_lock(727276);
  IF NOT EXISTS (SELECT 1 FROM user_roles WHERE role = 'admin' AND user_id <> OLD.user_id) THEN
    RAISE EXCEPTION 'нельзя снять роль admin у последнего администратора' USING ERRCODE = 'XT001';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS user_roles_protect_last_admin ON user_roles;
CREATE TRIGGER user_roles_protect_last_admin BEFORE DELETE ON user_roles FOR EACH ROW EXECUTE FUNCTION trg_user_roles_protect_last_admin();

CREATE OR REPLACE FUNCTION trg_user_roles_admin_revoked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('taxirent.role_sync', 'on', true);
  UPDATE users SET role = 'owner' WHERE id = OLD.user_id AND role = 'admin';
  PERFORM set_config('taxirent.role_sync', 'off', true);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS user_roles_admin_revoked ON user_roles;
CREATE TRIGGER user_roles_admin_revoked AFTER DELETE ON user_roles FOR EACH ROW
  WHEN (OLD.role = 'admin') EXECUTE FUNCTION trg_user_roles_admin_revoked();

-- Роль и владелец записи неизменяемы: «переименование» admin->user обошло бы защиту последнего администратора.
CREATE OR REPLACE FUNCTION trg_user_roles_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'user_roles: изменять user_id/role нельзя, удалите и выдайте заново' USING ERRCODE = 'XT004';
END $$;
DROP TRIGGER IF EXISTS user_roles_immutable ON user_roles;
CREATE TRIGGER user_roles_immutable BEFORE UPDATE OF user_id, role ON user_roles FOR EACH ROW EXECUTE FUNCTION trg_user_roles_immutable();

-- Нельзя отвязать последний ПОДТВЕРЖДЁННЫЙ способ входа (при каскадном удалении самого пользователя — можно).
-- Блокировка по пользователю сериализует параллельные отвязки двух последних способов.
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
DROP TRIGGER IF EXISTS auth_identities_protect_last ON auth_identities;
CREATE TRIGGER auth_identities_protect_last BEFORE DELETE ON auth_identities FOR EACH ROW EXECUTE FUNCTION trg_auth_identities_protect_last();

-- Привязку нельзя «переписать» на другого пользователя или снять подтверждение обновлением: только удалить и создать заново.
CREATE OR REPLACE FUNCTION trg_auth_identities_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.user_id <> OLD.user_id OR NEW.provider <> OLD.provider OR NEW.provider_uid <> OLD.provider_uid
     OR (OLD.verified_at IS NOT NULL AND NEW.verified_at IS NULL) THEN
    RAISE EXCEPTION 'auth_identities: user_id/provider/provider_uid и подтверждение изменять нельзя' USING ERRCODE = 'XT005';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS auth_identities_immutable ON auth_identities;
CREATE TRIGGER auth_identities_immutable BEFORE UPDATE ON auth_identities FOR EACH ROW EXECUTE FUNCTION trg_auth_identities_immutable();
