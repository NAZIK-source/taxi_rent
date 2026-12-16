-- Этап 1.2: заблокированный пользователь не может получить новые права (кроме базовой user) — защита на уровне БД.
-- SELECT ... FOR SHARE сериализует выдачу роли с блокировкой: либо блокировка ждёт коммита выдачи, либо выдача видит блокировку.
CREATE OR REPLACE FUNCTION trg_user_roles_no_blocked() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b boolean;
BEGIN
  IF NEW.role = 'user' THEN RETURN NEW; END IF;
  SELECT is_blocked INTO b FROM users WHERE id = NEW.user_id FOR SHARE;
  IF b THEN
    RAISE EXCEPTION 'заблокированному пользователю нельзя выдавать роль %', NEW.role USING ERRCODE = 'XT006';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS user_roles_no_blocked ON user_roles;
CREATE TRIGGER user_roles_no_blocked BEFORE INSERT ON user_roles FOR EACH ROW EXECUTE FUNCTION trg_user_roles_no_blocked();
