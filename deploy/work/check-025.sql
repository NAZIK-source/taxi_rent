-- Проверка миграции 025 на КОПИИ базы. На рабочей БД не запускать (запускает check-migration-025.sh).
-- Запуск из корня репозитория: psql -v ON_ERROR_STOP=1 -f deploy/work/check-025.sql
\set ON_ERROR_STOP on
\pset footer off
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='is_test') THEN RAISE EXCEPTION 'users.is_test уже есть: копия не в состоянии до 025'; END IF;
END $$;

-- слепок всех таблиц по прежним колонкам (новая колонка is_test не учитывается)
CREATE OR REPLACE FUNCTION pg_temp.snap() RETURNS TABLE(tbl text, n bigint, sum text) LANGUAGE plpgsql AS $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('schema_migrations') ORDER BY 1 LOOP
    RETURN QUERY EXECUTE format($f$SELECT %L::text, count(*), md5(coalesce(string_agg(h, '' ORDER BY h), ''))
      FROM (SELECT md5((to_jsonb(x) - 'is_test')::text) AS h FROM %I x) s$f$, t.tablename, t.tablename);
  END LOOP;
END $$;
CREATE TEMP TABLE before_snap AS SELECT * FROM pg_temp.snap();

\timing on
BEGIN;
\i db/migrations/025_test_account.sql
INSERT INTO schema_migrations (name) VALUES ('025_test_account.sql');
COMMIT;
\timing off

CREATE TEMP TABLE checks AS
SELECT 'прежние данные не изменились' AS check, NOT EXISTS ((TABLE before_snap EXCEPT SELECT * FROM pg_temp.snap()) UNION ALL (SELECT * FROM pg_temp.snap() EXCEPT TABLE before_snap)) AS ok
UNION ALL SELECT 'у всех пользователей и объявлений is_test = false', NOT EXISTS (SELECT 1 FROM users WHERE is_test) AND NOT EXISTS (SELECT 1 FROM listings WHERE is_test);

BEGIN;
-- флаг владельца переносится на его объявления и снимается обратно (в транзакции, затем откат)
UPDATE users SET is_test = true WHERE id = (SELECT owner_id FROM listings ORDER BY id LIMIT 1);
DO $$ BEGIN IF EXISTS (SELECT 1 FROM listings l JOIN users u ON u.id=l.owner_id WHERE l.is_test IS DISTINCT FROM u.is_test) THEN RAISE EXCEPTION 'флаг не перенёсся на объявления владельца'; END IF; END $$;
ROLLBACK;

BEGIN;
\i db/rollback/025_down.sql
COMMIT;
CREATE TEMP TABLE after_down AS SELECT * FROM pg_temp.snap();
INSERT INTO checks SELECT 'откат возвращает исходное состояние', NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE column_name='is_test' AND table_name IN ('users','listings'))
  AND NOT EXISTS ((TABLE before_snap EXCEPT TABLE after_down) UNION ALL (TABLE after_down EXCEPT TABLE before_snap));

SELECT * FROM checks;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM checks WHERE NOT ok) THEN RAISE EXCEPTION 'ПРОВЕРКА 025 НЕ ПРОЙДЕНА'; END IF; END $$;
\echo ПРОВЕРКА 025 ПРОЙДЕНА
