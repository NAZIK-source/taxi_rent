-- ТОЛЬКО ЧТЕНИЕ. Запускать ПЕРЕД применением миграции 019 на рабочей базе:
--   docker compose ... exec -T db psql -U <user> -d <db> -v ON_ERROR_STOP=1 -f - < deploy/work/preflight-019.sql
-- Миграция 019 создаёт уникальный индекс «одна открытая жалоба от одного автора на одно объявление» (reports_open_once_listing). Если в базе уже есть
-- дубликаты открытых жалоб, CREATE UNIQUE INDEX упадёт и миграция откатится целиком (данные не пострадают, но релиз не запустится).
-- Результат: «0 строк» в обоих запросах — можно мигрировать. Иначе дубликаты разбирает человек (закрыть лишние жалобы вручную), скрипт ничего не меняет.
BEGIN READ ONLY;
SELECT 'дубликаты открытых жалоб (автор, объявление)' AS проверка, reporter_id, listing_id, count(*) AS штук, min(id) AS первая, max(id) AS последняя
  FROM reports WHERE status = 'open' AND reporter_id IS NOT NULL GROUP BY reporter_id, listing_id HAVING count(*) > 1 ORDER BY штук DESC;
SELECT 'открытые жалобы без автора (в индекс не входят — NULL различны)' AS проверка, count(*) AS штук FROM reports WHERE status = 'open' AND reporter_id IS NULL;
SELECT 'уже применена 019? (по наличию индекса)' AS проверка, EXISTS (SELECT 1 FROM pg_class WHERE relname = 'reports_open_once_listing') AS применена;
ROLLBACK;
