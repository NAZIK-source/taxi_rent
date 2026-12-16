-- RentHub: начальная схема. Одна база для сайта, бота и админки.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TYPE user_role      AS ENUM ('renter', 'owner', 'company', 'admin');
CREATE TYPE listing_status AS ENUM ('draft', 'pending', 'active', 'paused', 'rented', 'archived', 'blocked');
CREATE TYPE gearbox_type   AS ENUM ('auto', 'manual');
CREATE TYPE report_status  AS ENUM ('open', 'resolved', 'rejected');
CREATE TYPE dup_status     AS ENUM ('suggested', 'review', 'merged', 'rejected');

CREATE TABLE users (
  id          bigserial PRIMARY KEY,
  role        user_role NOT NULL DEFAULT 'owner',
  name        text,
  phone       text,
  is_blocked  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE telegram_accounts (
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tg_id       bigint PRIMARY KEY,
  username    text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON telegram_accounts(user_id);

-- Состояние диалога бота (переживает перезапуск).
CREATE TABLE bot_state (
  tg_id       bigint PRIMARY KEY,
  step        text NOT NULL,
  data        jsonb NOT NULL DEFAULT '{}',
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Категории: сегодня только cars, завтра real-estate, equipment и т.д.
CREATE TABLE categories (
  id         serial PRIMARY KEY,
  slug       text UNIQUE NOT NULL,
  name       text NOT NULL,
  parent_id  int REFERENCES categories(id)
);

CREATE TABLE cities (
  id    serial PRIMARY KEY,
  slug  text UNIQUE NOT NULL,
  name  text NOT NULL
);

CREATE TABLE listings (
  id               bigserial PRIMARY KEY,
  owner_id         bigint NOT NULL REFERENCES users(id),
  category_id      int NOT NULL REFERENCES categories(id),
  city_id          int NOT NULL REFERENCES cities(id),
  title            text NOT NULL,
  description      text,
  price_day        integer CHECK (price_day > 0),
  price_month      integer CHECK (price_month > 0),
  deposit          integer NOT NULL DEFAULT 0 CHECK (deposit >= 0),
  mileage_limit_km integer,              -- NULL = без ограничений
  delivery         boolean NOT NULL DEFAULT false,
  with_driver      boolean NOT NULL DEFAULT false,
  contact_phone    text,
  contact_whatsapp text,
  contact_telegram text,
  status           listing_status NOT NULL DEFAULT 'active',
  attrs            jsonb NOT NULL DEFAULT '{}',   -- атрибуты будущих категорий
  views            integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (price_day IS NOT NULL OR price_month IS NOT NULL)
);
CREATE INDEX listings_catalog_idx ON listings (status, city_id, category_id, price_day);
CREATE INDEX listings_owner_idx   ON listings (owner_id);
CREATE INDEX listings_title_trgm  ON listings USING gin (title gin_trgm_ops);

-- Атрибуты автомобиля (категория cars).
CREATE TABLE car_attrs (
  listing_id  bigint PRIMARY KEY REFERENCES listings(id) ON DELETE CASCADE,
  make        text NOT NULL,          -- нормализованная марка
  model       text NOT NULL,
  year        smallint CHECK (year BETWEEN 1980 AND 2100),
  gearbox     gearbox_type,
  fuel        text,                   -- petrol / diesel / hybrid / electric / gas
  car_class   text                    -- economy / comfort / business / suv / minivan / premium
);
CREATE INDEX car_attrs_make_model ON car_attrs (make, model);

CREATE TABLE photos (
  id          bigserial PRIMARY KEY,
  listing_id  bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  tg_file_id  text,                   -- фото, загруженное через бота
  storage_key text,                   -- ключ в S3/R2 (появится позже)
  phash       bigint,                 -- перцептивный хэш для поиска дубликатов
  position    smallint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (tg_file_id IS NOT NULL OR storage_key IS NOT NULL)
);
CREATE INDEX ON photos (listing_id, position);

CREATE TABLE price_history (
  id          bigserial PRIMARY KEY,
  listing_id  bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  price_day   integer,
  price_month integer,
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON price_history (listing_id, changed_at);

-- Публикации объявления в Telegram-канале RentHub (для синхронизации правок).
CREATE TABLE channel_posts (
  listing_id  bigint PRIMARY KEY REFERENCES listings(id) ON DELETE CASCADE,
  chat_id     bigint NOT NULL,
  message_id  bigint NOT NULL,
  has_photo   boolean NOT NULL,
  posted_at   timestamptz NOT NULL DEFAULT now()
);

-- Источники (бот, сайт, импорт по ссылке) — основа истории при объединении дубликатов.
CREATE TABLE listing_sources (
  id          bigserial PRIMARY KEY,
  listing_id  bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('bot', 'web', 'link', 'channel')),
  external_url text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE duplicate_candidates (
  id          bigserial PRIMARY KEY,
  listing_a   bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  listing_b   bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  score       real NOT NULL,
  signals     jsonb NOT NULL DEFAULT '{}',
  status      dup_status NOT NULL DEFAULT 'review',
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (listing_a < listing_b),
  UNIQUE (listing_a, listing_b)
);

CREATE TABLE reports (
  id          bigserial PRIMARY KEY,
  listing_id  bigint NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  reporter_id bigint REFERENCES users(id),
  reason      text NOT NULL,
  status      report_status NOT NULL DEFAULT 'open',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  actor_id    bigint REFERENCES users(id),
  action      text NOT NULL,
  entity      text NOT NULL,
  entity_id   bigint,
  details     jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Начальные справочники.
INSERT INTO categories (slug, name) VALUES ('cars', 'Автомобили');
INSERT INTO cities (slug, name) VALUES
  ('almaty', 'Алматы'), ('astana', 'Астана'), ('shymkent', 'Шымкент');
