-- Откат 021. ТОЛЬКО после отката кода. Отказывается работать, пока есть карточки или черновики без владельца.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM listings WHERE owner_id IS NULL) THEN RAISE EXCEPTION 'есть черновики без владельца: передайте или удалите их'; END IF;
END $$;
DROP INDEX IF EXISTS listings_prepared_by_idx;
DROP INDEX IF EXISTS listings_prospect_idx;
DROP INDEX IF EXISTS listings_prospect_idem;
ALTER TABLE listings DROP CONSTRAINT IF EXISTS listings_owner_or_prospect;
ALTER TABLE listings DROP COLUMN IF EXISTS prospect_id, DROP COLUMN IF EXISTS prepared_by;
ALTER TABLE listings ALTER COLUMN owner_id SET NOT NULL;
DROP TABLE IF EXISTS landlord_prospects;
DELETE FROM listing_sources WHERE kind = 'admin';
ALTER TABLE listing_sources DROP CONSTRAINT listing_sources_kind_check;
ALTER TABLE listing_sources ADD CONSTRAINT listing_sources_kind_check CHECK (kind IN ('bot', 'web', 'link', 'channel'));
CREATE OR REPLACE FUNCTION trg_listings_grant_landlord() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO user_roles (user_id, role, granted_via) VALUES (NEW.owner_id, 'landlord', 'listing_trigger') ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS listings_grant_landlord ON listings;
CREATE TRIGGER listings_grant_landlord AFTER INSERT OR UPDATE OF owner_id ON listings
  FOR EACH ROW EXECUTE FUNCTION trg_listings_grant_landlord();
DELETE FROM schema_migrations WHERE name = '021_landlord_prospects.sql';
