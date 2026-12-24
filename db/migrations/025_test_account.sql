-- Тестовый аккаунт для проверки приложения (Google Play): users.is_test.
-- Объявления такого пользователя проходят весь обычный сценарий (создание, модерация, одобрение), но не попадают в публичный каталог,
-- sitemap, Telegram-канал, бот и коммерческую статистику; его собственные действия в статистику не пишутся.
-- listings.is_test — копия флага владельца (поддерживается триггерами), чтобы фильтры были простыми и не зависели от соединений.
-- Аддитивно: у всех существующих строк false, поведение прежнее. Откат: db/rollback/025_down.sql.
ALTER TABLE users    ADD COLUMN is_test boolean NOT NULL DEFAULT false;
ALTER TABLE listings ADD COLUMN is_test boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION trg_listings_is_test() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.is_test := COALESCE((SELECT u.is_test FROM users u WHERE u.id = NEW.owner_id), false);
  RETURN NEW;
END $$;
CREATE TRIGGER listings_is_test BEFORE INSERT OR UPDATE OF owner_id ON listings FOR EACH ROW EXECUTE FUNCTION trg_listings_is_test();

CREATE OR REPLACE FUNCTION trg_users_is_test() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE listings SET is_test = NEW.is_test WHERE owner_id = NEW.id AND is_test IS DISTINCT FROM NEW.is_test;
  RETURN NULL;
END $$;
CREATE TRIGGER users_is_test AFTER UPDATE OF is_test ON users FOR EACH ROW WHEN (OLD.is_test IS DISTINCT FROM NEW.is_test) EXECUTE FUNCTION trg_users_is_test();
