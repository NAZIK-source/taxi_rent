-- Откат 013. Объявления НЕ затрагиваются: текст make/model остаётся, удаляются только необязательные ссылки и таблицы справочника.
-- Данные заявок (car_catalog_requests) удаляются — при необходимости сначала pg_dump.
ALTER TABLE car_attrs DROP COLUMN IF EXISTS model_id;
ALTER TABLE car_attrs DROP COLUMN IF EXISTS make_id;
DROP TABLE IF EXISTS car_catalog_requests;
DROP TABLE IF EXISTS car_search_terms;
DROP TABLE IF EXISTS car_models;
DROP TABLE IF EXISTS car_makes;
DELETE FROM schema_migrations WHERE name = '013_car_catalog.sql';
