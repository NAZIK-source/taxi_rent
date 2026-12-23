/** Объявления спецтехники: категории, поля характеристик, создание. Формы и каталог — этап 4. */
import { z } from 'zod';
import { q, withTx, type Tx } from '../db.js';
import { ClaimLostError, UserBlockedError, type CreateOptions } from './listings.js';
import { photoLimit, PhotoLimitError } from './photoLimit.js';
import { recordFirstListingLandlord } from './userRoles.js';

/** [ключ, подпись, максимум]. Все характеристики числовые и необязательные; у «другой техники» — ещё вид техники текстом. */
type Field = readonly [key: string, label: string, max: number];
export const SPECIAL_CATEGORIES = {
  'excavator': { name: 'Экскаваторы', fields: [['weightT', 'Масса, т', 1000], ['bucketM3', 'Объём ковша, м³', 50], ['depthM', 'Глубина копания, м', 40]] },
  'truck-crane': { name: 'Автокраны', fields: [['capacityT', 'Грузоподъёмность, т', 1500], ['boomM', 'Длина стрелы, м', 200]] },
  'dump-truck': { name: 'Самосвалы', fields: [['capacityT', 'Грузоподъёмность, т', 400], ['bodyM3', 'Объём кузова, м³', 250]] },
  'manipulator': { name: 'Манипуляторы', fields: [['capacityT', 'Грузоподъёмность борта, т', 100], ['craneT', 'Грузоподъёмность крана, т', 100], ['boomM', 'Вылет стрелы, м', 60], ['bedM', 'Длина борта, м', 20]] },
  'front-loader': { name: 'Фронтальные погрузчики', fields: [['capacityT', 'Грузоподъёмность, т', 100], ['bucketM3', 'Объём ковша, м³', 50]] },
  'mini-loader': { name: 'Мини-погрузчики', fields: [['capacityKg', 'Грузоподъёмность, кг', 5000], ['bucketM3', 'Объём ковша, м³', 5]] },
  'aerial-platform': { name: 'Автовышки', fields: [['heightM', 'Высота подъёма, м', 120], ['basketKg', 'Грузоподъёмность люльки, кг', 1000], ['reachM', 'Вылет стрелы, м', 60]] },
  'bulldozer': { name: 'Бульдозеры', fields: [['weightT', 'Масса, т', 200], ['powerHp', 'Мощность, л. с.', 1500], ['bladeM', 'Ширина отвала, м', 10]] },
  'other-special': { name: 'Другая спецтехника', fields: [] },
} as const satisfies Record<string, { name: string; fields: readonly Field[] }>;
export type SpecialCategory = keyof typeof SPECIAL_CATEGORIES;
export const PRICE_UNITS = [['priceHour', 'час'], ['priceShift', 'смена'], ['priceDay', 'сутки'], ['priceTrip', 'рейс']] as const;

const price = z.number().int().positive().max(100_000_000).optional();
export const NewSpecialListing = z.object({
  category: z.enum(Object.keys(SPECIAL_CATEGORIES) as [SpecialCategory, ...SpecialCategory[]]),
  make: z.string().trim().min(1).max(40),
  model: z.string().trim().min(1).max(60),
  year: z.number().int().min(1950).max(new Date().getFullYear() + 1),
  citySlug: z.string(),
  priceHour: price, priceShift: price, priceDay: price, priceTrip: price,
  withOperator: z.boolean().default(false),
  delivery: z.boolean().default(false),
  specs: z.record(z.string(), z.union([z.number(), z.string()])).default({}),
  description: z.string().max(2000).optional(),
  terms: z.string().max(500).optional(),
  contactPhone: z.string().max(30).optional(),
  contactTelegram: z.string().max(40).optional(),
}).strict()
  .refine((d) => d.priceHour || d.priceShift || d.priceDay || d.priceTrip, { message: 'Укажите хотя бы одну цену' })
  .superRefine((d, ctx) => {
    const fields = new Map<string, number>(SPECIAL_CATEGORIES[d.category].fields.map((f) => [f[0], f[2]]));
    for (const [k, v] of Object.entries(d.specs)) {
      const max = fields.get(k);
      const ok = d.category === 'other-special' && k === 'kind' ? typeof v === 'string' && v.trim().length > 0 && v.length <= 60
        : max !== undefined && typeof v === 'number' && v > 0 && v <= max;
      if (!ok) ctx.addIssue({ code: 'custom', path: ['specs', k], message: 'Недопустимая характеристика' });
    }
  });
export type NewSpecialListingInput = z.input<typeof NewSpecialListing>;

/** Всегда на модерацию (status = pending). Фото добавляются так же, как у такси: photoFileIds или attach. */
export async function createSpecialListing(ownerId: number, raw: NewSpecialListingInput, opts: CreateOptions = {}): Promise<{ id: number; created: boolean }> {
  const d = NewSpecialListing.parse(raw);
  const key = opts.idempotencyKey ?? null;
  if ((opts.photoFileIds ?? []).length + (opts.attachCount ?? 0) > photoLimit()) throw new PhotoLimitError(photoLimit());
  return withTx(async (tx) => {
    if (opts.claim && !(await opts.claim(tx))) throw new ClaimLostError();
    const owner = (await tx.query('SELECT is_blocked FROM users WHERE id=$1 FOR SHARE', [ownerId])).rows[0];
    if (!owner) throw new Error('Пользователь не найден');
    if (owner.is_blocked) throw new UserBlockedError();
    const city = (await tx.query('SELECT id FROM cities WHERE slug=$1', [d.citySlug])).rows[0];
    if (!city) throw new Error('Неизвестный город');
    const cat = (await tx.query('SELECT id FROM categories WHERE slug=$1', [d.category])).rows[0];
    const title = `${d.make} ${d.model} ${d.year}`;
    const ins = (await tx.query(
      `INSERT INTO listings (owner_id, category_id, city_id, title, description, price_hour, price_shift, price_day, price_trip,
         with_driver, delivery, fleet_terms, contact_phone, contact_telegram, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (owner_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id`,
      [ownerId, cat.id, city.id, title, d.description ?? null, d.priceHour ?? null, d.priceShift ?? null, d.priceDay ?? null, d.priceTrip ?? null,
       d.withOperator, d.delivery, d.terms ?? null, d.contactPhone ?? null, d.contactTelegram ?? null, key])).rows[0];
    if (!ins) {
      const existing = (await tx.query('SELECT id FROM listings WHERE owner_id=$1 AND idempotency_key=$2', [ownerId, key])).rows[0];
      return { id: Number(existing.id), created: false };
    }
    const id = Number(ins.id);
    await tx.query('INSERT INTO special_attrs (listing_id, make, model, year, specs) VALUES ($1,$2,$3,$4,$5)', [id, d.make, d.model, d.year, JSON.stringify(d.specs)]);
    await tx.query('INSERT INTO price_history (listing_id, price_hour, price_shift, price_day, price_trip) VALUES ($1,$2,$3,$4,$5)',
      [id, d.priceHour ?? null, d.priceShift ?? null, d.priceDay ?? null, d.priceTrip ?? null]);
    await tx.query('INSERT INTO listing_sources (listing_id, kind) VALUES ($1,$2)', [id, opts.source ?? 'web']);
    await recordFirstListingLandlord(tx, ownerId);
    for (const [i, fileId] of (opts.photoFileIds ?? []).entries()) await tx.query('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,$3)', [id, fileId, i]);
    if (opts.attach) await opts.attach(tx, id);
    return { id, created: true };
  });
}

/** Свои объявления спецтехники (без архивных). */
export async function listOwnSpecial(ownerId: number) {
  return q(
    `SELECT l.id, l.status::text AS status, l.reject_reason, c.slug AS category, c.name AS category_name, ci.slug AS city, a.make, a.model, a.year, a.specs,
            l.price_hour, l.price_shift, l.price_day, l.price_trip, l.with_driver AS with_operator, l.delivery, l.description, l.fleet_terms AS terms,
            COALESCE((SELECT json_agg(p.id ORDER BY p.position, p.id) FROM photos p WHERE p.listing_id=l.id), '[]') AS photo_ids
       FROM listings l JOIN special_attrs a ON a.listing_id=l.id JOIN categories c ON c.id=l.category_id JOIN cities ci ON ci.id=l.city_id
      WHERE l.owner_id=$1 AND l.status<>'archived' ORDER BY l.updated_at DESC LIMIT 200`, [ownerId]);
}

/**
 * Правка своего объявления: все поля заново (та же проверка, что при создании). Любая правка уходит на повторную модерацию;
 * занятое/приостановленное после одобрения возвращает прежний статус. attach — добавить фото в той же транзакции.
 */
export async function updateSpecialListing(listingId: number, ownerId: number, raw: NewSpecialListingInput, attach?: (tx: Tx) => Promise<void>): Promise<boolean> {
  const d = NewSpecialListing.parse(raw);
  return withTx(async (tx) => {
    const owner = (await tx.query('SELECT is_blocked FROM users WHERE id=$1 FOR SHARE', [ownerId])).rows[0];
    if (owner?.is_blocked) throw new UserBlockedError();
    const cur = (await tx.query(`SELECT status::text AS status FROM listings WHERE id=$1 AND owner_id=$2 AND section='special' FOR UPDATE`, [listingId, ownerId])).rows[0];
    if (!cur || cur.status === 'archived' || cur.status === 'blocked') return false;
    const city = (await tx.query('SELECT id FROM cities WHERE slug=$1', [d.citySlug])).rows[0];
    if (!city) throw new Error('Неизвестный город');
    await tx.query(
      `UPDATE listings SET category_id=(SELECT id FROM categories WHERE slug=$2), city_id=$3, title=$4, description=$5, price_hour=$6, price_shift=$7, price_day=$8, price_trip=$9,
         with_driver=$10, delivery=$11, fleet_terms=$12, contact_phone=$13, contact_telegram=$14, status=CASE WHEN status='draft' THEN status ELSE 'pending' END, reject_reason=NULL, updated_at=now()
       WHERE id=$1`,
      [listingId, d.category, city.id, `${d.make} ${d.model} ${d.year}`, d.description ?? null, d.priceHour ?? null, d.priceShift ?? null, d.priceDay ?? null, d.priceTrip ?? null,
       d.withOperator, d.delivery, d.terms ?? null, d.contactPhone ?? null, d.contactTelegram ?? null]);
    if (cur.status === 'rented' || cur.status === 'paused') await tx.query(`INSERT INTO listing_edit_review (listing_id, prev_status) VALUES ($1,$2::text::listing_status) ON CONFLICT (listing_id) DO NOTHING`, [listingId, cur.status]);
    await tx.query('UPDATE special_attrs SET make=$2, model=$3, year=$4, specs=$5 WHERE listing_id=$1', [listingId, d.make, d.model, d.year, JSON.stringify(d.specs)]);
    await tx.query('INSERT INTO price_history (listing_id, price_hour, price_shift, price_day, price_trip) VALUES ($1,$2,$3,$4,$5)',
      [listingId, d.priceHour ?? null, d.priceShift ?? null, d.priceDay ?? null, d.priceTrip ?? null]);
    if (attach) await attach(tx);
    return true;
  });
}
