-- Редактирование объявления владельцем: существенная правка занятой/приостановленной машины не сбрасывает её статус,
-- а ставит пометку «изменения на проверке». Таблица отдельная: существующие таблицы этой миграцией не меняются.
CREATE TABLE listing_edit_review (
  listing_id   bigint PRIMARY KEY REFERENCES listings(id) ON DELETE CASCADE,
  requested_at timestamptz NOT NULL DEFAULT now()
);
