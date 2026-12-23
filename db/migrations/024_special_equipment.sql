-- Аренда спецтехники: категории, характеристики, тарифы. Такси и спецтехника различаются колонкой listings.section,
-- которую база сама выводит из категории (расхождение невозможно). Откат: db/rollback/024_down.sql.
INSERT INTO categories (slug, name) VALUES ('special', 'Спецтехника');
INSERT INTO categories (slug, name, parent_id)
SELECT v.slug, v.name, p.id FROM categories p, (VALUES
  (1,'excavator','Экскаваторы'), (2,'truck-crane','Автокраны'), (3,'dump-truck','Самосвалы'), (4,'manipulator','Манипуляторы'),
  (5,'front-loader','Фронтальные погрузчики'), (6,'mini-loader','Мини-погрузчики'), (7,'aerial-platform','Автовышки'),
  (8,'bulldozer','Бульдозеры'), (9,'other-special','Другая спецтехника')) AS v(n, slug, name)
 WHERE p.slug = 'special' ORDER BY v.n;

ALTER TABLE listings
  ADD COLUMN section     text NOT NULL DEFAULT 'taxi' CHECK (section IN ('taxi', 'special')),
  ADD COLUMN price_hour  integer CHECK (price_hour > 0),
  ADD COLUMN price_shift integer CHECK (price_shift > 0),
  ADD COLUMN price_trip  integer CHECK (price_trip > 0);
ALTER TABLE price_history ADD COLUMN price_hour integer, ADD COLUMN price_shift integer, ADD COLUMN price_trip integer;

CREATE FUNCTION listings_set_section() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT CASE WHEN c.slug = 'cars' THEN 'taxi' ELSE 'special' END INTO NEW.section FROM categories c WHERE c.id = NEW.category_id;
  RETURN NEW;
END $$;
CREATE TRIGGER listings_section BEFORE INSERT OR UPDATE OF category_id, section ON listings FOR EACH ROW EXECUTE FUNCTION listings_set_section();

ALTER TABLE listings DROP CONSTRAINT listings_price_required;
ALTER TABLE listings ADD CONSTRAINT listings_price_required CHECK (
  (section = 'taxi' AND (price_day IS NOT NULL OR price_week IS NOT NULL OR price_month IS NOT NULL)
     AND price_hour IS NULL AND price_shift IS NULL AND price_trip IS NULL)
  OR (section = 'special' AND (price_hour IS NOT NULL OR price_shift IS NOT NULL OR price_day IS NOT NULL OR price_trip IS NOT NULL)
     AND price_week IS NULL AND price_month IS NULL));
CREATE INDEX listings_section_idx ON listings (section, status, category_id, city_id);

CREATE TABLE special_attrs (
  listing_id bigint PRIMARY KEY REFERENCES listings(id) ON DELETE CASCADE,
  make       text NOT NULL,
  model      text NOT NULL,
  year       smallint NOT NULL CHECK (year BETWEEN 1950 AND 2100),
  specs      jsonb NOT NULL DEFAULT '{}'          -- набор полей зависит от категории (SPECIAL_CATEGORIES)
);
CREATE INDEX special_attrs_make_model ON special_attrs (lower(make), lower(model));
