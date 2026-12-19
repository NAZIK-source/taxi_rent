-- Этап 2: профили компаний (таксопарков), филиалы и точки выдачи автомобилей.
-- Частные арендодатели адресов и координат не хранят: филиалы бывают только у компании.
CREATE TABLE companies (
  id          bigserial   PRIMARY KEY,
  owner_id    bigint      NOT NULL UNIQUE REFERENCES users(id),     -- одна компания на владельца
  slug        text        NOT NULL UNIQUE,
  name        text        NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  description text        CHECK (char_length(description) <= 1000),
  bin         text        CHECK (bin ~ '^[0-9]{12}$'),               -- вводит владелец; без отметки «проверено» (статуса проверки нет)
  phone       text,
  telegram    text,
  site_url    text        CHECK (char_length(site_url) <= 200),
  hours       jsonb,
  logo_key    text,                                                 -- ключ в хранилище фото (загрузка — следующая фаза)
  status      text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'hidden')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX companies_status_idx ON companies (status);

CREATE TABLE company_branches (
  id           bigserial        PRIMARY KEY,
  company_id   bigint           NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  city_id      int              NOT NULL REFERENCES cities(id),
  title        text             NOT NULL CHECK (char_length(title) BETWEEN 2 AND 80),
  address_text text             NOT NULL CHECK (char_length(address_text) BETWEEN 3 AND 200),
  lat          double precision NOT NULL CHECK (lat BETWEEN 40.5 AND 55.6),     -- границы Казахстана (грубо)
  lng          double precision NOT NULL CHECK (lng BETWEEN 46.4 AND 87.4),
  phone        text,
  hours        jsonb,
  is_main      boolean          NOT NULL DEFAULT false,
  status       text             NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'hidden')),
  created_at   timestamptz      NOT NULL DEFAULT now()
);
CREATE INDEX company_branches_company_idx ON company_branches (company_id);
CREATE INDEX company_branches_city_idx ON company_branches (city_id);
CREATE UNIQUE INDEX company_branches_main_uq ON company_branches (company_id) WHERE is_main;

ALTER TABLE listings ADD COLUMN branch_id bigint REFERENCES company_branches(id) ON DELETE SET NULL;
CREATE INDEX listings_branch_idx ON listings (branch_id) WHERE branch_id IS NOT NULL;
