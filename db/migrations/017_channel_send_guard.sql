-- Исправление ревью B2: защита от слепой повторной публикации в канал.
-- Строка появляется ПЕРЕД отправкой нового поста и удаляется после записи channel_posts либо после ОДНОЗНАЧНОГО отказа Telegram (4xx).
-- Если строка осталась (обрыв сети, таймаут, 5xx, падение процесса между отправкой и записью), исход неизвестен: автоматические повторы запрещены до ручной сверки.
CREATE TABLE channel_send_guard (
  listing_id  bigint PRIMARY KEY REFERENCES listings(id) ON DELETE CASCADE,
  state       text   NOT NULL DEFAULT 'sending' CHECK (state IN ('sending', 'uncertain')),
  started_at  timestamptz NOT NULL DEFAULT now(),
  note        text,
  chat_id     bigint,       -- если ответ Telegram получен, но запись поста не удалась: помогает сверке
  message_id  bigint
);
