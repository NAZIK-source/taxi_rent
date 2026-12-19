-- Откат 016: удаляет таблицу временных загрузок. Объявления и фото (photos) не затрагиваются. Файлы st/… на диске НЕ удаляются (при необходимости — вручную).
DROP TABLE IF EXISTS photo_staging;
DELETE FROM schema_migrations WHERE name = '016_photo_staging.sql';
