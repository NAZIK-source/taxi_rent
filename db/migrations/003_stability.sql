-- Этап A: идемпотентность, очередь публикаций, токены админов, дедупликация апдейтов и просмотров, индексы FK.

-- 1) Идемпотентность создания объявлений: повторный запрос с тем же ключом возвращает то же объявление.
ALTER TABLE listings ADD COLUMN idempotency_key text;
CREATE UNIQUE INDEX listings_idem_idx ON listings (owner_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 2) Очередь публикаций в канал: одна строка на объявление = «привести пост к текущему состоянию».
CREATE TYPE job_status AS ENUM ('pending', 'processing', 'done', 'failed');
CREATE TABLE channel_jobs (
  listing_id      bigint PRIMARY KEY REFERENCES listings(id) ON DELETE CASCADE,
  status          job_status NOT NULL DEFAULT 'pending',
  version         bigint NOT NULL DEFAULT 1,           -- растёт при каждом запросе; воркер закрывает задачу, только если версия не изменилась
  requested_at    timestamptz NOT NULL DEFAULT now(),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at       timestamptz,
  last_error      text,
  last_success_at timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX channel_jobs_due_idx ON channel_jobs (next_attempt_at) WHERE status IN ('pending', 'processing');
CREATE INDEX channel_jobs_failed_idx ON channel_jobs (updated_at) WHERE status = 'failed';

-- 3) Токены администраторов: хранится только SHA-256 хэш; у каждого действия есть конкретный админ.
CREATE TABLE api_tokens (
  id           bigserial PRIMARY KEY,
  user_id      bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,
  label        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX ON api_tokens (user_id);

-- 4) Повторная доставка апдейтов Telegram не должна обрабатываться дважды.
CREATE TABLE processed_updates (
  update_id   bigint PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON processed_updates (received_at);

-- 5) Уникальные просмотры: один зритель считается раз в сутки на объявление.
CREATE TABLE listing_views (
  listing_id  bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  viewer_hash text NOT NULL,
  day         date NOT NULL DEFAULT current_date,
  PRIMARY KEY (listing_id, viewer_hash, day)
);
CREATE INDEX ON listing_views (day);

CREATE INDEX ON bot_state (updated_at);
CREATE INDEX ON audit_log (created_at DESC);
CREATE INDEX ON audit_log (entity, entity_id);

-- 6) Индексы для внешних ключей (ускоряют каскадные удаления и связи).
CREATE INDEX ON audit_log (actor_id);
CREATE INDEX ON categories (parent_id);
CREATE INDEX ON contact_events (user_id);
CREATE INDEX ON contact_events (visit_id);
CREATE INDEX ON duplicate_candidates (listing_b);
CREATE INDEX ON favorites (listing_id);
CREATE INDEX ON listing_sources (listing_id);
CREATE INDEX ON listings (category_id);
CREATE INDEX ON listings (city_id);
CREATE INDEX ON listings (moderated_by);
CREATE INDEX ON push_tokens (user_id);
CREATE INDEX ON reports (listing_id);
CREATE INDEX ON reports (reporter_id);
CREATE INDEX ON saved_filters (user_id);
CREATE INDEX ON visits (user_id);
