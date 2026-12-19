-- Редактирование объявления владельцем.
-- listing_edit_review: существенная правка занятой/приостановленной машины скрывает её (pending) до одобрения; здесь хранится прежний статус,
-- который возвращается после одобрения. Таблица отдельная: существующие таблицы listings и др. этой миграцией не меняются.
CREATE TABLE listing_edit_review (
  listing_id   bigint PRIMARY KEY REFERENCES listings(id) ON DELETE CASCADE,
  prev_status  listing_status NOT NULL CHECK (prev_status IN ('rented', 'paused')),
  requested_at timestamptz NOT NULL DEFAULT now()
);
-- channel_posts.photo_id: какое фото сейчас на посте в канале (NULL — неизвестно, при ближайшей правке фото поста будет обновлено один раз).
ALTER TABLE channel_posts ADD COLUMN photo_id bigint;
