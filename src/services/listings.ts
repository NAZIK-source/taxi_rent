import { z } from 'zod';
import { pool, q } from '../db.js';

export const TAXI_APPS = ['yandex_go', 'indrive', 'other'] as const;
export const TAXI_APP_LABEL: Record<(typeof TAXI_APPS)[number], string> = {
  yandex_go: 'Yandex Go', indrive: 'inDrive', other: 'Другие',
};
/** Статусы, при которых карточка открыта по ссылке. В каталог попадает только active. */
export const PUBLIC_STATUSES = ['active', 'rented', 'paused'];

// ---------- Пользователи ----------

export async function upsertTelegramUser(tg: { id: number; username?: string; name?: string }) {
  const found = await q<{ user_id: number }>('SELECT user_id FROM telegram_accounts WHERE tg_id=$1', [tg.id]);
  if (found[0]) {
    await q('UPDATE telegram_accounts SET username=$2 WHERE tg_id=$1', [tg.id, tg.username ?? null]);
    return (await q('SELECT * FROM users WHERE id=$1', [found[0].user_id]))[0];
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const u = (await client.query(`INSERT INTO users (name, role) VALUES ($1,'owner') RETURNING *`, [tg.name ?? null])).rows[0];
    await client.query('INSERT INTO telegram_accounts (user_id, tg_id, username) VALUES ($1,$2,$3)', [u.id, tg.id, tg.username ?? null]);
    await client.query('COMMIT');
    return u;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function setUserPhone(userId: number, phone: string) {
  await q('UPDATE users SET phone=$2 WHERE id=$1', [userId, phone]);
}

export async function getTelegramIdOfUser(userId: number): Promise<number | null> {
  return (await q<{ tg_id: number }>('SELECT tg_id FROM telegram_accounts WHERE user_id=$1 LIMIT 1', [userId]))[0]?.tg_id ?? null;
}

// ---------- Нормализация ----------

/** Приводит марку/модель к единому виду: "toyota  CAMRY" → "Toyota Camry". */
export function normalizeName(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase().replace(/(^|[\s-])\p{L}/gu, (m) => m.toUpperCase());
}

const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', ә: 'a', і: 'i', ң: 'n', ғ: 'g', ү: 'u', ұ: 'u', қ: 'k', ө: 'o', һ: 'h',
};
export function slugify(s: string): string {
  return [...s.toLowerCase()].map((c) => TRANSLIT[c] ?? c).join('')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// ---------- Создание и изменение ----------

export const NewCarListing = z.object({
  make: z.string().trim().min(1).max(40),
  model: z.string().trim().min(1).max(40),
  year: z.number().int().min(1990).max(new Date().getFullYear() + 1),
  citySlug: z.string().default('almaty'),
  priceDay: z.number().int().positive().max(10_000_000).optional(),
  priceWeek: z.number().int().positive().max(70_000_000).optional(),
  priceMonth: z.number().int().positive().max(300_000_000).optional(),
  deposit: z.number().int().min(0).default(0),
  gearbox: z.enum(['auto', 'manual']).optional(),
  fuel: z.enum(['petrol', 'gas', 'hybrid', 'diesel', 'electric']).optional(),
  carClass: z.string().max(20).optional(),
  mileageLimitKm: z.number().int().positive().optional(),
  taxiApps: z.array(z.enum(TAXI_APPS)).default([]),
  noDownpayment: z.boolean().default(false),
  buyout: z.boolean().default(false),
  fleetTerms: z.string().max(1500).optional(),
  delivery: z.boolean().default(false),
  description: z.string().max(2000).optional(),
  contactPhone: z.string().max(30).optional(),
  contactTelegram: z.string().max(40).optional(),
}).refine((d) => d.priceDay || d.priceWeek || d.priceMonth, { message: 'Укажите хотя бы одну цену' });
export type NewCarListingInput = z.input<typeof NewCarListing>;

/** Новое объявление всегда попадает на модерацию (status = pending). */
export async function createCarListing(ownerId: number, raw: NewCarListingInput, source: 'bot' | 'web' = 'bot') {
  const d = NewCarListing.parse(raw);
  const make = normalizeName(d.make);
  const model = normalizeName(d.model);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const city = (await client.query('SELECT id FROM cities WHERE slug=$1', [d.citySlug])).rows[0];
    if (!city) throw new Error('Неизвестный город');
    const cat = (await client.query(`SELECT id FROM categories WHERE slug='cars'`)).rows[0];
    const slug = [slugify(make), slugify(model), d.year].filter(Boolean).join('-');
    const l = (
      await client.query(
        `INSERT INTO listings (owner_id, category_id, city_id, title, description, price_day, price_week, price_month, deposit,
           mileage_limit_km, delivery, contact_phone, contact_telegram, taxi_apps, no_downpayment, buyout, fleet_terms, slug)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
        [ownerId, cat.id, city.id, `${make} ${model} ${d.year}`, d.description ?? null, d.priceDay ?? null, d.priceWeek ?? null,
         d.priceMonth ?? null, d.deposit, d.mileageLimitKm ?? null, d.delivery, d.contactPhone ?? null, d.contactTelegram ?? null,
         d.taxiApps, d.noDownpayment, d.buyout, d.fleetTerms ?? null, slug],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO car_attrs (listing_id, make, model, year, gearbox, fuel, car_class) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [l.id, make, model, d.year, d.gearbox ?? null, d.fuel ?? null, d.carClass ?? null],
    );
    await client.query('INSERT INTO price_history (listing_id, price_day, price_week, price_month) VALUES ($1,$2,$3,$4)',
      [l.id, d.priceDay ?? null, d.priceWeek ?? null, d.priceMonth ?? null]);
    await client.query('INSERT INTO listing_sources (listing_id, kind) VALUES ($1,$2)', [l.id, source]);
    await client.query('COMMIT');
    return l.id as number;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function addPhoto(listingId: number, tgFileId: string) {
  const pos = (await q<{ n: number }>('SELECT count(*)::int AS n FROM photos WHERE listing_id=$1', [listingId]))[0].n;
  await q('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,$3)', [listingId, tgFileId, pos]);
}

/** Только владелец может менять своё объявление. Возвращает false, если чужое/не найдено. */
export async function updatePrice(listingId: number, ownerId: number, priceDay: number): Promise<boolean> {
  if (!Number.isInteger(priceDay) || priceDay <= 0) throw new Error('Некорректная цена');
  const r = await q(
    `UPDATE listings SET price_day=$3, updated_at=now() WHERE id=$1 AND owner_id=$2 AND status NOT IN ('archived','blocked') RETURNING price_week, price_month`,
    [listingId, ownerId, priceDay],
  );
  if (!r[0]) return false;
  await q('INSERT INTO price_history (listing_id, price_day, price_week, price_month) VALUES ($1,$2,$3,$4)', [listingId, priceDay, r[0].price_week, r[0].price_month]);
  return true;
}

/** Владелец может переключать только active/paused/rented. Не одобренное (pending/rejected) менять статусом нельзя. */
export const OWNER_STATUSES = ['active', 'paused', 'rented'] as const;

export async function setStatus(listingId: number, ownerId: number, status: (typeof OWNER_STATUSES)[number]): Promise<boolean> {
  const r = await q(
    `UPDATE listings SET status=$3, updated_at=now() WHERE id=$1 AND owner_id=$2 AND status IN ('active','paused','rented') RETURNING id`,
    [listingId, ownerId, status],
  );
  return r.length > 0;
}

/** «Удаление» = архив: история цен и источников сохраняется. */
export async function archiveListing(listingId: number, ownerId: number): Promise<boolean> {
  const r = await q(`UPDATE listings SET status='archived', updated_at=now() WHERE id=$1 AND owner_id=$2 AND status<>'archived' RETURNING id`, [listingId, ownerId]);
  return r.length > 0;
}

// ---------- Чтение ----------

const SELECT_LISTING = `
  SELECT l.id, l.slug, l.title, l.description, l.price_day, l.price_week, l.price_month, l.deposit, l.mileage_limit_km,
         l.delivery, l.taxi_apps, l.no_downpayment, l.buyout, l.fleet_terms,
         l.contact_phone, l.contact_telegram, l.status, l.reject_reason, l.views, l.created_at, l.updated_at, l.published_at, l.owner_id,
         COALESCE(u.fleet_name, NULLIF(split_part(u.name, ' ', 1), '')) AS owner_name,
         c.slug AS city_slug, c.name AS city,
         a.make, a.model, a.year, a.gearbox, a.fuel, a.car_class,
         COALESCE((SELECT json_agg(p.id ORDER BY p.position) FROM photos p WHERE p.listing_id=l.id), '[]') AS photo_ids
  FROM listings l
  JOIN users u ON u.id=l.owner_id
  JOIN cities c ON c.id=l.city_id
  JOIN car_attrs a ON a.listing_id=l.id`;

export async function getListing(id: number, opts: { countView?: boolean } = {}) {
  if (opts.countView) await q(`UPDATE listings SET views=views+1 WHERE id=$1 AND status = ANY($2)`, [id, PUBLIC_STATUSES]);
  return (await q(`${SELECT_LISTING} WHERE l.id=$1`, [id]))[0] ?? null;
}

export const SearchParams = z.object({
  city: z.string().optional(),
  make: z.string().optional(),
  model: z.string().optional(),
  priceMin: z.coerce.number().int().min(0).optional(),
  priceMax: z.coerce.number().int().min(0).optional(),          // цена за сутки
  priceWeekMax: z.coerce.number().int().min(0).optional(),
  priceMonthMax: z.coerce.number().int().min(0).optional(),
  yearMin: z.coerce.number().int().optional(),
  gearbox: z.enum(['auto', 'manual']).optional(),
  fuel: z.enum(['petrol', 'gas', 'hybrid', 'diesel', 'electric']).optional(),
  carClass: z.string().optional(),
  depositMax: z.coerce.number().int().min(0).optional(),
  taxiApp: z.enum(TAXI_APPS).optional(),
  noDownpayment: z.enum(['true']).optional(),
  buyout: z.enum(['true']).optional(),
  unlimitedMileage: z.enum(['true']).optional(),
  delivery: z.enum(['true']).optional(),
  sort: z.enum(['new', 'updated', 'price_asc', 'price_desc']).default('new'),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export async function searchListings(raw: unknown) {
  const p = SearchParams.parse(raw);
  const where: string[] = [`l.status='active'`];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };

  if (p.city) add('c.slug = ?', p.city);
  if (p.make) add('a.make ILIKE ?', p.make);
  if (p.model) add('a.model ILIKE ?', `%${p.model}%`);
  if (p.priceMin !== undefined) add('l.price_day >= ?', p.priceMin);
  if (p.priceMax !== undefined) add('l.price_day <= ?', p.priceMax);
  if (p.priceWeekMax !== undefined) add('l.price_week <= ?', p.priceWeekMax);
  if (p.priceMonthMax !== undefined) add('l.price_month <= ?', p.priceMonthMax);
  if (p.yearMin !== undefined) add('a.year >= ?', p.yearMin);
  if (p.gearbox) add('a.gearbox = ?', p.gearbox);
  if (p.fuel) add('a.fuel = ?', p.fuel);
  if (p.carClass) add('a.car_class = ?', p.carClass);
  if (p.depositMax !== undefined) add('l.deposit <= ?', p.depositMax);
  if (p.taxiApp) add('? = ANY(l.taxi_apps)', p.taxiApp);
  if (p.noDownpayment) where.push('l.no_downpayment = true');
  if (p.buyout) where.push('l.buyout = true');
  if (p.unlimitedMileage) where.push('l.mileage_limit_km IS NULL');
  if (p.delivery) where.push('l.delivery = true');

  const order = {
    new: 'l.published_at DESC NULLS LAST, l.id DESC',
    updated: 'l.updated_at DESC',
    price_asc: 'l.price_day ASC NULLS LAST',
    price_desc: 'l.price_day DESC NULLS LAST',
  }[p.sort];
  const whereSql = where.join(' AND ');
  const total = (await q<{ n: number }>(
    `SELECT count(*)::int AS n FROM listings l JOIN cities c ON c.id=l.city_id JOIN car_attrs a ON a.listing_id=l.id WHERE ${whereSql}`, args))[0].n;
  args.push(p.limit, p.offset);
  const items = await q(`${SELECT_LISTING} WHERE ${whereSql} ORDER BY ${order} LIMIT $${args.length - 1} OFFSET $${args.length}`, args);
  return { total, items };
}

export async function listByOwner(ownerId: number) {
  return q(`${SELECT_LISTING} WHERE l.owner_id=$1 AND l.status<>'archived' ORDER BY l.updated_at DESC`, [ownerId]);
}

export async function getMeta() {
  const [cities, makes] = await Promise.all([
    q('SELECT slug, name FROM cities ORDER BY id'),
    q(`SELECT a.make, count(*)::int AS n FROM car_attrs a JOIN listings l ON l.id=a.listing_id WHERE l.status='active' GROUP BY a.make ORDER BY n DESC, a.make`),
  ]);
  return { cities, makes, taxiApps: TAXI_APPS.map((id) => ({ id, name: TAXI_APP_LABEL[id] })) };
}

export async function getPhoto(photoId: number) {
  return (await q<{ tg_file_id: string | null; storage_key: string | null }>('SELECT tg_file_id, storage_key FROM photos WHERE id=$1', [photoId]))[0] ?? null;
}

// ---------- Избранное ----------

export async function addFavorite(userId: number, listingId: number): Promise<boolean> {
  const ok = await q(`SELECT 1 FROM listings WHERE id=$1 AND status='active'`, [listingId]);
  if (!ok[0]) return false;
  await q('INSERT INTO favorites (user_id, listing_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, listingId]);
  return true;
}
export async function removeFavorite(userId: number, listingId: number) {
  await q('DELETE FROM favorites WHERE user_id=$1 AND listing_id=$2', [userId, listingId]);
}
export async function listFavorites(userId: number) {
  return q(`${SELECT_LISTING} JOIN favorites f ON f.listing_id=l.id AND f.user_id=$1 WHERE l.status IN ('active','rented','paused') ORDER BY f.created_at DESC`, [userId]);
}

// ---------- Аналитика: визиты (UTM) и обращения ----------

export const VisitInput = z.object({
  utm_source: z.string().max(100).optional(), utm_medium: z.string().max(100).optional(),
  utm_campaign: z.string().max(100).optional(), utm_content: z.string().max(100).optional(),
  utm_term: z.string().max(100).optional(), referrer: z.string().max(500).optional(),
  landing_path: z.string().max(500).optional(),
});
export async function createVisit(raw: unknown): Promise<string> {
  const v = VisitInput.parse(raw ?? {});
  return (await q<{ id: string }>(
    `INSERT INTO visits (utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer, landing_path)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [v.utm_source ?? null, v.utm_medium ?? null, v.utm_campaign ?? null, v.utm_content ?? null, v.utm_term ?? null, v.referrer ?? null, v.landing_path ?? null],
  ))[0].id;
}

export const ContactEvent = z.object({
  listingId: z.number().int().positive(),
  kind: z.enum(['whatsapp', 'telegram', 'call']),
  visitId: z.string().uuid().optional(),
});
export async function recordContact(raw: unknown): Promise<boolean> {
  const e = ContactEvent.parse(raw);
  const ok = await q(`SELECT 1 FROM listings WHERE id=$1 AND status='active'`, [e.listingId]);
  if (!ok[0]) return false;
  await q('INSERT INTO contact_events (listing_id, kind, visit_id) VALUES ($1,$2,$3)', [e.listingId, e.kind, e.visitId ?? null]);
  return true;
}
