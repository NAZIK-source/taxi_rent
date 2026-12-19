-- Откат 018: убирает пометки правок и запоминание фото поста. Статусы, данные объявлений и посты канала не затрагиваются.
DROP TABLE IF EXISTS listing_edit_review;
ALTER TABLE channel_posts DROP COLUMN IF EXISTS photo_id;
DELETE FROM schema_migrations WHERE name = '018_listing_edit_review.sql';
