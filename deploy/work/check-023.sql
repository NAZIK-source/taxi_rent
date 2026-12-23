-- Проверка миграции 023 на КОПИИ базы. На рабочей БД не запускать (запускает check-migration-023.sh).
-- Запуск из корня репозитория: psql -v ON_ERROR_STOP=1 -f deploy/work/check-023.sql
\set ON_ERROR_STOP on
\pset footer off
DO $$ BEGIN
  IF to_regclass('listing_events') IS NOT NULL THEN RAISE EXCEPTION 'listing_events уже есть: копия не в состоянии до 023'; END IF;
END $$;

-- слепок всех таблиц: число строк и контрольная сумма содержимого
CREATE OR REPLACE FUNCTION pg_temp.snap() RETURNS TABLE(tbl text, n bigint, sum text) LANGUAGE plpgsql AS $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('listing_events','schema_migrations') ORDER BY 1 LOOP
    RETURN QUERY EXECUTE format('SELECT %L::text, count(*), md5(coalesce(string_agg(md5(x::text), '''' ORDER BY md5(x::text)), '''')) FROM %I x', t.tablename, t.tablename);
  END LOOP;
END $$;
CREATE TEMP TABLE before_snap AS SELECT * FROM pg_temp.snap();

\timing on
BEGIN;
\i db/migrations/023_listing_events.sql
INSERT INTO schema_migrations (name) VALUES ('023_listing_events.sql');
COMMIT;
\timing off

CREATE TEMP TABLE checks AS
SELECT 'прежние таблицы не изменились' AS check, NOT EXISTS ((TABLE before_snap EXCEPT SELECT * FROM pg_temp.snap()) UNION ALL (SELECT * FROM pg_temp.snap() EXCEPT TABLE before_snap)) AS ok
UNION ALL SELECT 'просмотры перенесены по объявлениям и дням', NOT EXISTS (
  (SELECT listing_id, day, count(*) FROM listing_views GROUP BY 1,2 EXCEPT SELECT listing_id, day, count(*) FROM listing_events WHERE type='view' GROUP BY 1,2)
  UNION ALL (SELECT listing_id, day, count(*) FROM listing_events WHERE type='view' GROUP BY 1,2 EXCEPT SELECT listing_id, day, count(*) FROM listing_views GROUP BY 1,2))
UNION ALL SELECT 'клики перенесены по объявлениям, каналам и дням (Алматы)', NOT EXISTS (
  (SELECT listing_id, kind, (created_at AT TIME ZONE 'Asia/Almaty')::date, count(*) FROM contact_events GROUP BY 1,2,3 EXCEPT SELECT listing_id, channel, day, count(*) FROM listing_events WHERE type='contact' GROUP BY 1,2,3)
  UNION ALL (SELECT listing_id, channel, day, count(*) FROM listing_events WHERE type='contact' GROUP BY 1,2,3 EXCEPT SELECT listing_id, kind, (created_at AT TIME ZONE 'Asia/Almaty')::date, count(*) FROM contact_events GROUP BY 1,2,3))
UNION ALL SELECT 'ничего лишнего не добавлено', (SELECT count(*) FROM listing_events) = (SELECT count(*) FROM listing_views) + (SELECT count(*) FROM contact_events)
UNION ALL SELECT 'неизвестное не выдумано (source, is_unique пустые)', NOT EXISTS (SELECT 1 FROM listing_events WHERE source IS NOT NULL OR is_unique IS NOT NULL);

SELECT type, count(*) AS rows, min(day) AS first_day, max(day) AS last_day FROM listing_events GROUP BY 1 ORDER BY 1;

BEGIN;
\i db/rollback/023_down.sql
COMMIT;
INSERT INTO checks SELECT 'откат возвращает исходное состояние', to_regclass('listing_events') IS NULL
  AND NOT EXISTS ((TABLE before_snap EXCEPT SELECT * FROM pg_temp.snap()) UNION ALL (SELECT * FROM pg_temp.snap() EXCEPT TABLE before_snap));

SELECT * FROM checks;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM checks WHERE NOT ok) THEN RAISE EXCEPTION 'ПРОВЕРКА 023 НЕ ПРОЙДЕНА'; END IF; END $$;
\echo ПРОВЕРКА 023 ПРОЙДЕНА
