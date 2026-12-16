-- TaxiRent: поля для аренды под такси, модерация, избранное, UTM и события.
ALTER TYPE listing_status ADD VALUE IF NOT EXISTS 'rejected';

ALTER TABLE listings
  ADD COLUMN price_week      integer CHECK (price_week > 0),
  ADD COLUMN taxi_apps       text[]  NOT NULL DEFAULT '{}',   -- yandex_go, indrive, other
  ADD COLUMN no_downpayment  boolean NOT NULL DEFAULT false,  -- аренда без первоначального взноса
  ADD COLUMN buyout          boolean NOT NULL DEFAULT false,  -- возможен выкуп
  ADD COLUMN fleet_terms     text,                            -- условия автопарка
  ADD COLUMN slug            text,                            -- toyota-camry-2021 (для SEO-URL)
  ADD COLUMN reject_reason   text,
  ADD COLUMN moderated_by    bigint REFERENCES users(id),
  ADD COLUMN moderated_at    timestamptz,
  ADD COLUMN published_at    timestamptz,
  ALTER COLUMN status SET DEFAULT 'pending';                  -- новые объявления проходят модерацию

ALTER TABLE listings DROP CONSTRAINT listings_check;
ALTER TABLE listings ADD CONSTRAINT listings_price_required
  CHECK (price_day IS NOT NULL OR price_week IS NOT NULL OR price_month IS NOT NULL);

ALTER TABLE price_history ADD COLUMN price_week integer;
ALTER TABLE users ADD COLUMN fleet_name text;                 -- название автопарка (для company)

CREATE INDEX listings_taxi_apps_idx ON listings USING gin (taxi_apps);
CREATE INDEX listings_pending_idx   ON listings (created_at) WHERE status = 'pending';

CREATE TABLE favorites (
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  listing_id  bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, listing_id)
);

CREATE TABLE saved_filters (
  id          bigserial PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        text NOT NULL,
  params      jsonb NOT NULL,
  notify      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notifications (
  id          bigserial PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}',
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON notifications (user_id, created_at DESC);

CREATE TABLE push_tokens (
  token       text PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform    text NOT NULL CHECK (platform IN ('android', 'ios')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Источники трафика: клиент создаёт визит при заходе с UTM, потом прикладывает id к событиям.
CREATE TABLE visits (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      bigint REFERENCES users(id),
  utm_source   text, utm_medium text, utm_campaign text, utm_content text, utm_term text,
  referrer     text,
  landing_path text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON visits (created_at);

CREATE TABLE contact_events (
  id          bigserial PRIMARY KEY,
  listing_id  bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('whatsapp', 'telegram', 'call')),
  visit_id    uuid REFERENCES visits(id),
  user_id     bigint REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON contact_events (listing_id, created_at);
