-- Откат 018: убирает пометки «изменения на проверке». Статусы и данные объявлений не затрагиваются.
DROP TABLE IF EXISTS listing_edit_review;
DELETE FROM schema_migrations WHERE name = '018_listing_edit_review.sql';
