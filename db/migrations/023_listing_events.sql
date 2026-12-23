-- Своя статистика объявлений (независимо от GA4). Единственный источник для отчётов по статистике.
-- listings.views, listing_views и contact_events не меняются (их пишут прежние пути), в отчётах с этой таблицей не складываются.
-- Откат: db/rollback/023_down.sql.
CREATE TABLE listing_events (
  id           bigserial PRIMARY KEY,
  listing_id   bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  owner_id     bigint REFERENCES users(id) ON DELETE SET NULL,   -- владелец на момент события
  section      text NOT NULL DEFAULT 'taxi' CHECK (section IN ('taxi', 'special')),
  type         text NOT NULL CHECK (type IN ('impression', 'click', 'view', 'contact')),
  channel      text CHECK (channel IN ('whatsapp', 'call', 'telegram')),
  source       text CHECK (source IN ('site', 'android', 'telegram')),  -- NULL: перенесённая история
  visitor_hash text,                                              -- обезличенный; NULL: перенесённые клики
  is_unique    boolean,                                           -- только для contact; NULL: история без посетителя
  day          date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Almaty')::date),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((type = 'contact') = (channel IS NOT NULL))
);
CREATE INDEX listing_events_listing_idx ON listing_events (listing_id, day);
CREATE INDEX listing_events_owner_idx   ON listing_events (owner_id, day);
CREATE INDEX listing_events_day_idx     ON listing_events (day);
CREATE INDEX listing_events_dedup_idx   ON listing_events (visitor_hash, listing_id, type, created_at);

-- Разовый перенос истории. День просмотра берётся из listing_views (там он в часовом поясе сервера БД).
INSERT INTO listing_events (listing_id, owner_id, type, visitor_hash, day, created_at)
SELECT v.listing_id, l.owner_id, 'view', v.viewer_hash, v.day, v.day + time '12:00'
  FROM listing_views v JOIN listings l ON l.id = v.listing_id;
INSERT INTO listing_events (listing_id, owner_id, type, channel, day, created_at)
SELECT c.listing_id, l.owner_id, 'contact', c.kind, (c.created_at AT TIME ZONE 'Asia/Almaty')::date, c.created_at
  FROM contact_events c JOIN listings l ON l.id = c.listing_id;
