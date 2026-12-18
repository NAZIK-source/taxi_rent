// Генератор миграции 013 из db/seed/car_catalog.txt. Запуск: node scripts/gen-car-catalog.mjs [--check]
// Миграция после применения не редактируется: новые марки/модели добавляются отдельной миграцией или через модерацию заявок.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

export const norm = (s) => String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-яәіңғүұқөһ0-9]+/g, ' ').trim();
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const q = (s) => (s === null || s === undefined || s === '' ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`);

const lines = readFileSync('db/seed/car_catalog.txt', 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const makes = []; let cur = null;
for (const l of lines) {
  const parts = l.split('|').map((x) => x.trim());
  if (l.startsWith('@')) {
    const [slug, en, ru, country, pop, al] = parts; cur = { slug: slug.slice(1), en, ru, country, pop: Number(pop || 0), aliases: (al || '').split(',').map((x) => x.trim()).filter(Boolean), models: [] }; makes.push(cur);
  } else {
    const [en, ru, pop, al] = parts; if (!cur) throw new Error('модель вне марки: ' + l);
    cur.models.push({ en, ru: ru || null, pop: Number(pop || 0), aliases: (al || '').split(',').map((x) => x.trim()).filter(Boolean) });
  }
}
const seenMake = new Set(); const mk = [], md = [], tm = [], td = [];
const termsOf = (en, ru, aliases) => {
  const out = new Map();
  for (const t of [en, ru, ...aliases]) { if (!t) continue; const n = norm(t); if (!n) continue; out.set(n, t); if (n.includes(' ')) out.set(n.replace(/ /g, ''), t); }
  return out;
};
for (const m of makes) {
  if (seenMake.has(m.slug)) throw new Error('дубль марки ' + m.slug); seenMake.add(m.slug);
  mk.push(`(${q(m.slug)},${q(m.en)},${q(m.ru)},${q(m.country)},${m.pop})`);
  for (const [n, t] of termsOf(m.en, m.ru, m.aliases)) tm.push(`(${q(m.slug)},${q(t)},${q(n)})`);
  const seen = new Set();
  for (const d of m.models) {
    const slug = `${m.slug}-${slugify(d.en)}`; const key = norm(d.en);
    if (seen.has(slug) || seen.has(key)) throw new Error(`дубль модели ${m.slug}/${d.en}`); seen.add(slug); seen.add(key);
    md.push(`(${q(slug)},${q(m.slug)},${q(d.en)},${q(d.ru)},${d.pop})`);
    for (const [n, t] of termsOf(d.en, d.ru, d.aliases)) td.push(`(${q(slug)},${q(t)},${q(n)})`);
  }
}
const chunk = (a, n = 200) => { const r = []; for (let i = 0; i < a.length; i += n) r.push(a.slice(i, i + n)); return r; };
let sql = `-- 013: единый справочник марок и моделей автомобилей. СГЕНЕРИРОВАНО scripts/gen-car-catalog.mjs из db/seed/car_catalog.txt — не править вручную.
-- Старые объявления остаются как есть (make/model — текст); make_id/model_id необязательны и заполняются привязкой по точному совпадению.
-- Откат: db/rollback/013_down.sql.

CREATE TABLE car_makes (
  id         serial PRIMARY KEY,
  slug       text NOT NULL UNIQUE,           -- стабильный внешний идентификатор (не меняется), для API/Android/iOS
  name_en    text NOT NULL,
  name_ru    text,
  country    text,
  popular    smallint NOT NULL DEFAULT 0,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE car_models (
  id         serial PRIMARY KEY,
  slug       text NOT NULL UNIQUE,           -- <марка>-<модель>
  make_id    integer NOT NULL REFERENCES car_makes(id) ON DELETE RESTRICT,
  name_en    text NOT NULL,
  name_ru    text,
  popular    smallint NOT NULL DEFAULT 0,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX car_models_make_name ON car_models (make_id, lower(name_en));
-- Поисковые термины: английское и русское название, алиасы, слитное написание. term_norm — нижний регистр, ё→е, без знаков.
CREATE TABLE car_search_terms (
  id        serial PRIMARY KEY,
  kind      char(1) NOT NULL CHECK (kind IN ('m', 'd')),   -- m = марка, d = модель
  ref_id    integer NOT NULL,
  term      text NOT NULL,
  term_norm text NOT NULL,
  UNIQUE (kind, ref_id, term_norm)
);
CREATE INDEX car_search_terms_prefix ON car_search_terms (term_norm text_pattern_ops);
CREATE INDEX car_search_terms_trgm   ON car_search_terms USING gin (term_norm gin_trgm_ops);

ALTER TABLE car_attrs ADD COLUMN make_id  integer REFERENCES car_makes(id)  ON DELETE SET NULL;
ALTER TABLE car_attrs ADD COLUMN model_id integer REFERENCES car_models(id) ON DELETE SET NULL;
CREATE INDEX car_attrs_catalog ON car_attrs (make_id, model_id);
CREATE INDEX car_attrs_model_id ON car_attrs (model_id);

-- Заявки «моей модели нет»: попадают на модерацию, после одобрения модель появляется в справочнике.
CREATE TABLE car_catalog_requests (
  id               bigserial PRIMARY KEY,
  listing_id       bigint REFERENCES listings(id) ON DELETE SET NULL,
  user_id          bigint REFERENCES users(id) ON DELETE SET NULL,
  make_text        text NOT NULL,
  model_text       text NOT NULL,
  make_id          integer REFERENCES car_makes(id) ON DELETE SET NULL,   -- марка известна, не хватает модели
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  resolved_make_id  integer REFERENCES car_makes(id)  ON DELETE SET NULL,
  resolved_model_id integer REFERENCES car_models(id) ON DELETE SET NULL,
  note             text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz,
  resolved_by      bigint REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX car_catalog_requests_status ON car_catalog_requests (status, created_at);
CREATE INDEX car_catalog_requests_listing ON car_catalog_requests (listing_id);
CREATE INDEX car_catalog_requests_user ON car_catalog_requests (user_id);
CREATE INDEX car_catalog_requests_make ON car_catalog_requests (make_id);
CREATE INDEX car_catalog_requests_rmake ON car_catalog_requests (resolved_make_id);
CREATE INDEX car_catalog_requests_rmodel ON car_catalog_requests (resolved_model_id);
CREATE INDEX car_catalog_requests_by ON car_catalog_requests (resolved_by);
-- одна открытая заявка на одну пару «марка+модель» (текст в нормализованном виде проверяется приложением)
CREATE UNIQUE INDEX car_catalog_requests_open ON car_catalog_requests (lower(make_text), lower(model_text)) WHERE status = 'pending';

`;
for (const c of chunk(mk)) sql += `INSERT INTO car_makes (slug, name_en, name_ru, country, popular) VALUES\n${c.join(',\n')};\n`;
for (const c of chunk(md)) sql += `INSERT INTO car_models (slug, make_id, name_en, name_ru, popular)\nSELECT v.slug, m.id, v.en, v.ru, v.pop FROM (VALUES\n${c.join(',\n')}\n) AS v(slug, make_slug, en, ru, pop) JOIN car_makes m ON m.slug = v.make_slug;\n`;
for (const c of chunk(tm)) sql += `INSERT INTO car_search_terms (kind, ref_id, term, term_norm)\nSELECT 'm', m.id, v.term, v.norm FROM (VALUES\n${c.join(',\n')}\n) AS v(slug, term, norm) JOIN car_makes m ON m.slug = v.slug ON CONFLICT DO NOTHING;\n`;
for (const c of chunk(td)) sql += `INSERT INTO car_search_terms (kind, ref_id, term, term_norm)\nSELECT 'd', d.id, v.term, v.norm FROM (VALUES\n${c.join(',\n')}\n) AS v(slug, term, norm) JOIN car_models d ON d.slug = v.slug ON CONFLICT DO NOTHING;\n`;
sql += `
-- Привязка существующих объявлений по точному совпадению названия/алиаса (текст объявлений НЕ меняется). Несовпавшие остаются свободным текстом.
UPDATE car_attrs a SET make_id = t.ref_id
FROM car_search_terms t
WHERE t.kind = 'm' AND a.make_id IS NULL
  AND t.term_norm = btrim(regexp_replace(lower(translate(a.make, 'ёЁ', 'еЕ')), '[^a-zа-яәіңғүұқөһ0-9]+', ' ', 'g'));
UPDATE car_attrs a SET model_id = t.ref_id
FROM car_search_terms t JOIN car_models d ON d.id = t.ref_id
WHERE t.kind = 'd' AND a.model_id IS NULL AND a.make_id IS NOT NULL AND d.make_id = a.make_id
  AND t.term_norm = btrim(regexp_replace(lower(translate(a.model, 'ёЁ', 'еЕ')), '[^a-zа-яәіңғүұқөһ0-9]+', ' ', 'g'));
`;
const out = 'db/migrations/013_car_catalog.sql';
if (process.argv.includes('--check')) {
  if (!existsSync(out) || readFileSync(out, 'utf8') !== sql) { console.error('013_car_catalog.sql не соответствует db/seed/car_catalog.txt: запустите node scripts/gen-car-catalog.mjs'); process.exit(1); }
  console.log('013 актуальна');
} else { writeFileSync(out, sql); console.log(`марок ${makes.length}, моделей ${md.length}, терминов ${tm.length + td.length}`); }
