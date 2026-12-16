import { z } from 'zod';
import { pool, q } from '../db.js';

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

// ---------- Создание и изменение ----------

export const NewCarListing = z.object({
  make: z.string().trim().min(1).max(40),
  model: z.string().trim().min(1).max(40),
  year: z.number().int().min(1980).max(new Date().getFullYear() + 1),
  citySlug: z.string().default('almaty'),
  priceDay: z.number().int().positive().max(10_000_000),
  priceMonth: z.number().int().positive().max(100_000_000).optional(),
  deposit: z.number().int().min(0).default(0),
  gearbox: z.enum(['auto', 'manual']).optional(),
  fuel: z.string().max(20).optional(),
  carClass: z.string().max(20).optional(),
  mileageLimitKm: z.number().int().positive().optional(),
  delivery: z.boolean().default(false),
  withDriver: z.boolean().default(false),
  description: z.string().max(2000).optional(),
  contactPhone: z.string().max(30).optional(),
  contactTelegram: z.string().max(40).optional(),
});
export type NewCarListingInput = z.input<typeof NewCarListing>;

/** Приводит марку/модель к единому виду: "toyota  CAMRY" → "Toyota", "Camry". */
export function normalizeName(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase().replace(/(^|[\s-])\p{L}/gu, (m) => m.toUpperCase());
}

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
    const l = (
      await client.query(
        `INSERT INTO listings (owner_id, category_id, city_id, title, description, price_day, price_month, deposit,
           mileage_limit_km, delivery, with_driver, contact_phone, contact_telegram)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [ownerId, cat.id, city.id, `${make} ${model} ${d.year}`, d.description ?? null, d.priceDay, d.priceMonth ?? null,
         d.deposit, d.mileageLimitKm ?? null, d.delivery, d.withDriver, d.contactPhone ?? null, d.contactTelegram ?? null],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO car_attrs (listing_id, make, model, year, gearbox, fuel, car_class) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [l.id, make, model, d.year, d.gearbox ?? null, d.fuel ?? null, d.carClass ?? null],
    );
    await client.query('INSERT INTO price_history (listing_id, price_day, price_month) VALUES ($1,$2,$3)', [l.id, d.priceDay, d.priceMonth ?? null]);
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
    `UPDATE listings SET price_day=$3, updated_at=now() WHERE id=$1 AND owner_id=$2 AND status<>'archived' RETURNING price_month`,
    [listingId, ownerId, priceDay],
  );
  if (!r[0]) return false;
  await q('INSERT INTO price_history (listing_id, price_day, price_month) VALUES ($1,$2,$3)', [listingId, priceDay, r[0].price_month]);
  return true;
}

export const OWNER_STATUSES = ['active', 'paused', 'rented'] as const;

export async function setStatus(listingId: number, ownerId: number, status: (typeof OWNER_STATUSES)[number]): Promise<boolean> {
  const r = await q(
    `UPDATE listings SET status=$3, updated_at=now() WHERE id=$1 AND owner_id=$2 AND status NOT IN ('archived','blocked') RETURNING id`,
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
  SELECT l.id, l.title, l.description, l.price_day, l.price_month, l.deposit, l.mileage_limit_km, l.delivery,
         l.with_driver, l.contact_phone, l.contact_telegram, l.status, l.views, l.updated_at, l.owner_id,
         c.slug AS city_slug, c.name AS city,
         a.make, a.model, a.year, a.gearbox, a.fuel, a.car_class,
         COALESCE((SELECT json_agg(p.id ORDER BY p.position) FROM photos p WHERE p.listing_id=l.id), '[]') AS photo_ids
  FROM listings l
  JOIN cities c ON c.id=l.city_id
  JOIN car_attrs a ON a.listing_id=l.id`;

export async function getListing(id: number, opts: { countView?: boolean } = {}) {
  if (opts.countView) await q(`UPDATE listings SET views=views+1 WHERE id=$1 AND status IN ('active','rented','paused')`, [id]);
  return (await q(`${SELECT_LISTING} WHERE l.id=$1`, [id]))[0] ?? null;
}

export const SearchParams = z.object({
  city: z.string().optional(),
  make: z.string().optional(),
  model: z.string().optional(),
  priceMin: z.coerce.number().int().min(0).optional(),
  priceMax: z.coerce.number().int().min(0).optional(),
  yearMin: z.coerce.number().int().optional(),
  gearbox: z.enum(['auto', 'manual']).optional(),
  fuel: z.string().optional(),
  carClass: z.string().optional(),
  depositMax: z.coerce.number().int().min(0).optional(),
  delivery: z.enum(['true']).optional(),
  withDriver: z.enum(['true', 'false']).optional(),
  sort: z.enum(['new', 'price_asc', 'price_desc']).default('new'),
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
  if (p.yearMin !== undefined) add('a.year >= ?', p.yearMin);
  if (p.gearbox) add('a.gearbox = ?', p.gearbox);
  if (p.fuel) add('a.fuel = ?', p.fuel);
  if (p.carClass) add('a.car_class = ?', p.carClass);
  if (p.depositMax !== undefined) add('l.deposit <= ?', p.depositMax);
  if (p.delivery) where.push('l.delivery = true');
  if (p.withDriver) add('l.with_driver = ?', p.withDriver === 'true');

  const order = { new: 'l.updated_at DESC', price_asc: 'l.price_day ASC NULLS LAST', price_desc: 'l.price_day DESC NULLS LAST' }[p.sort];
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
  return { cities, makes };
}

export async function getPhoto(photoId: number) {
  return (await q<{ tg_file_id: string | null; storage_key: string | null }>('SELECT tg_file_id, storage_key FROM photos WHERE id=$1', [photoId]))[0] ?? null;
}
