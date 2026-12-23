-- Откат 024. Отказывается работать, если уже есть объявления спецтехники: их данные не удаляются молча.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM listings WHERE section = 'special') THEN RAISE EXCEPTION 'Есть объявления спецтехники — откат 024 остановлен'; END IF;
END $$;
DROP TABLE special_attrs;
ALTER TABLE listings DROP CONSTRAINT listings_price_required;
DROP TRIGGER listings_section ON listings;
DROP FUNCTION listings_set_section();
ALTER TABLE listings DROP COLUMN section, DROP COLUMN price_hour, DROP COLUMN price_shift, DROP COLUMN price_trip;
ALTER TABLE listings ADD CONSTRAINT listings_price_required CHECK (price_day IS NOT NULL OR price_week IS NOT NULL OR price_month IS NOT NULL);
ALTER TABLE price_history DROP COLUMN price_hour, DROP COLUMN price_shift, DROP COLUMN price_trip;
DELETE FROM categories WHERE parent_id = (SELECT id FROM categories WHERE slug = 'special');
DELETE FROM categories WHERE slug = 'special';
DELETE FROM schema_migrations WHERE name = '024_special_equipment.sql';
