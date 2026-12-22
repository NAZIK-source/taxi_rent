-- Предварительные карточки арендодателей и черновики объявлений, подготовленные администратором.
-- Аддитивно: существующие данные и поведение не меняются. Черновики — те же строки listings (status='draft'), поэтому фото, условия
-- и валидация общие; «передача» карточки — один UPDATE owner_id, фото и условия не копируются и не теряются.
CREATE TABLE landlord_prospects (
  id             bigserial PRIMARY KEY,
  kind           text   NOT NULL CHECK (kind IN ('company', 'private')),
  name           text   NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  city_id        int    REFERENCES cities(id),
  phone          text   NOT NULL,                       -- нормализованный +7…; владение номером подтверждается при передаче
  phone_key      text   NOT NULL,                       -- последние 10 цифр: поиск и защита от дублей
  consent_note   text   NOT NULL CHECK (length(consent_note) BETWEEN 3 AND 300),   -- кто и как дал согласие (без персональных данных сверх необходимого)
  status         text   NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'linked', 'archived')),
  linked_user_id bigint REFERENCES users(id),
  linked_by      bigint REFERENCES users(id),
  linked_at      timestamptz,
  created_by     bigint NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'linked') = (linked_user_id IS NOT NULL))
);
-- одна живая карточка на номер и один аккаунт на карточку
CREATE UNIQUE INDEX landlord_prospects_phone_live ON landlord_prospects (phone_key) WHERE status <> 'archived';
CREATE INDEX landlord_prospects_city_idx ON landlord_prospects (city_id);
CREATE INDEX landlord_prospects_linked_by_idx ON landlord_prospects (linked_by) WHERE linked_by IS NOT NULL;
CREATE INDEX landlord_prospects_created_by_idx ON landlord_prospects (created_by);
CREATE UNIQUE INDEX landlord_prospects_linked_user ON landlord_prospects (linked_user_id) WHERE linked_user_id IS NOT NULL;

ALTER TABLE listings ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE listings
  ADD COLUMN prospect_id  bigint REFERENCES landlord_prospects(id),
  ADD COLUMN prepared_by  bigint REFERENCES users(id);
-- без владельца допустим только черновик предварительной карточки
ALTER TABLE listings ADD CONSTRAINT listings_owner_or_prospect CHECK (owner_id IS NOT NULL OR (prospect_id IS NOT NULL AND status = 'draft'));
CREATE UNIQUE INDEX listings_prospect_idem ON listings (prospect_id, idempotency_key) WHERE prospect_id IS NOT NULL AND idempotency_key IS NOT NULL;
CREATE INDEX listings_prepared_by_idx ON listings (prepared_by) WHERE prepared_by IS NOT NULL;
CREATE INDEX listings_prospect_idx ON listings (prospect_id) WHERE prospect_id IS NOT NULL;

ALTER TABLE listing_sources DROP CONSTRAINT listing_sources_kind_check;
ALTER TABLE listing_sources ADD CONSTRAINT listing_sources_kind_check CHECK (kind IN ('bot', 'web', 'link', 'channel', 'admin'));

-- Роль landlord выдаётся только за настоящее объявление владельца: не за черновик и не за карточку без владельца.
-- Выдача происходит при отправке черновика на модерацию (UPDATE status).
CREATE OR REPLACE FUNCTION trg_listings_grant_landlord() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_id IS NULL OR NEW.status = 'draft' THEN RETURN NULL; END IF;
  -- смена статуса обычного объявления роль не выдаёт (иначе снятая роль возвращалась бы при любой правке); только выход из черновика и смена владельца
  IF TG_OP = 'UPDATE' AND OLD.status <> 'draft' AND OLD.owner_id IS NOT DISTINCT FROM NEW.owner_id THEN RETURN NULL; END IF;
  INSERT INTO user_roles (user_id, role, granted_via) VALUES (NEW.owner_id, 'landlord', 'listing_trigger') ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS listings_grant_landlord ON listings;
CREATE TRIGGER listings_grant_landlord AFTER INSERT OR UPDATE OF owner_id, status ON listings
  FOR EACH ROW EXECUTE FUNCTION trg_listings_grant_landlord();
