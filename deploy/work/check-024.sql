-- Проверка миграции 024 на КОПИИ базы. На рабочей БД не запускать (запускает check-migration-024.sh).
-- Запуск из корня репозитория: psql -v ON_ERROR_STOP=1 -f deploy/work/check-024.sql
\set ON_ERROR_STOP on
\pset footer off
DO $$ BEGIN
  IF to_regclass('special_attrs') IS NOT NULL THEN RAISE EXCEPTION 'special_attrs уже есть: копия не в состоянии до 024'; END IF;
END $$;

-- слепок всех таблиц по прежним колонкам: число строк и контрольная сумма. Новые колонки и новые категории не учитываются.
CREATE OR REPLACE FUNCTION pg_temp.snap() RETURNS TABLE(tbl text, n bigint, sum text) LANGUAGE plpgsql AS $$
DECLARE t record; flt text;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('special_attrs','schema_migrations') ORDER BY 1 LOOP
    flt := CASE WHEN t.tablename='categories' THEN $f$ WHERE x.slug NOT IN ('special','excavator','truck-crane','dump-truck','manipulator','front-loader','mini-loader','aerial-platform','bulldozer','other-special')$f$ ELSE '' END;
    RETURN QUERY EXECUTE format($f$SELECT %L::text, count(*), md5(coalesce(string_agg(h, '' ORDER BY h), ''))
      FROM (SELECT md5((to_jsonb(x) - ARRAY['section','price_hour','price_shift','price_trip'])::text) AS h FROM %I x%s) s$f$, t.tablename, t.tablename, flt);
  END LOOP;
END $$;
CREATE TEMP TABLE before_snap AS SELECT * FROM pg_temp.snap();

\timing on
BEGIN;
\i db/migrations/024_special_equipment.sql
INSERT INTO schema_migrations (name) VALUES ('024_special_equipment.sql');
COMMIT;
\timing off

CREATE TEMP TABLE checks AS
SELECT 'прежние данные не изменились' AS check, NOT EXISTS ((TABLE before_snap EXCEPT SELECT * FROM pg_temp.snap()) UNION ALL (SELECT * FROM pg_temp.snap() EXCEPT TABLE before_snap)) AS ok
UNION ALL SELECT 'все прежние объявления остались такси, новые тарифы пустые', NOT EXISTS (SELECT 1 FROM listings WHERE section<>'taxi' OR price_hour IS NOT NULL OR price_shift IS NOT NULL OR price_trip IS NOT NULL)
UNION ALL SELECT '9 категорий спецтехники', (SELECT count(*) FROM categories c JOIN categories p ON p.id=c.parent_id WHERE p.slug='special') = 9
UNION ALL SELECT 'характеристики спецтехники пусты', NOT EXISTS (SELECT 1 FROM special_attrs);

BEGIN;
-- раздел по-прежнему вычисляется из категории при изменении объявления
UPDATE listings SET category_id=category_id WHERE id IN (SELECT id FROM listings ORDER BY id LIMIT 100);
INSERT INTO checks SELECT 'триггер раздела не меняет такси', NOT EXISTS (SELECT 1 FROM listings WHERE section<>'taxi');
ROLLBACK;

BEGIN;
\i db/rollback/024_down.sql
COMMIT;
CREATE TEMP TABLE after_down AS SELECT * FROM pg_temp.snap();
INSERT INTO checks SELECT 'откат возвращает исходное состояние', to_regclass('special_attrs') IS NULL
  AND NOT EXISTS ((TABLE before_snap EXCEPT TABLE after_down) UNION ALL (TABLE after_down EXCEPT TABLE before_snap));

SELECT * FROM checks;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM checks WHERE NOT ok) THEN RAISE EXCEPTION 'ПРОВЕРКА 024 НЕ ПРОЙДЕНА'; END IF; END $$;
\echo ПРОВЕРКА 024 ПРОЙДЕНА
