/** Каталог спецтехники: только опубликованные объявления раздела special, без контактов и внутренних полей. */
import { z } from 'zod';
import { q } from '../db.js';
import { config } from '../config.js';
import { contactTargets } from './listings.js';
import { SPECIAL_CATEGORIES, PRICE_UNITS, type SpecialCategory } from './specialListings.js';

const UNIT_COL = { hour: 'l.price_hour', shift: 'l.price_shift', day: 'l.price_day', trip: 'l.price_trip' } as const;
const num = z.coerce.number().positive().max(1_000_000_000).optional().catch(undefined);
const flag = z.enum(['true']).optional().catch(undefined);
export const SpecialSearch = z.object({
  city: z.string().max(40).optional(),
  category: z.enum(Object.keys(SPECIAL_CATEGORIES) as [SpecialCategory, ...SpecialCategory[]]).optional().catch(undefined),
  q: z.string().trim().max(60).optional(),
  yearFrom: num, priceMax: num,
  unit: z.enum(['hour', 'shift', 'day', 'trip']).optional().catch(undefined),
  operator: flag, delivery: flag,
  sort: z.enum(['new', 'price']).default('new').catch('new'),
  page: z.coerce.number().int().min(1).max(500).default(1).catch(1),
}).passthrough();                                            // spec_<ключ>=минимум — только для выбранной категории
export const SPECIAL_PAGE = 24;

const SELECT = `
  SELECT l.id, l.title, l.description, l.fleet_terms AS terms, l.price_hour, l.price_shift, l.price_day, l.price_trip, l.with_driver AS with_operator, l.delivery,
         l.contact_phone, l.contact_telegram, c.slug AS category, c.name AS category_name, ci.slug AS city_slug, ci.name AS city, a.make, a.model, a.year, a.specs,
         COALESCE(u.fleet_name, NULLIF(split_part(u.name, ' ', 1), '')) AS owner_name,
         COALESCE((SELECT json_agg(p.id ORDER BY p.position, p.id) FROM photos p WHERE p.listing_id=l.id), '[]') AS photo_ids
    FROM listings l JOIN special_attrs a ON a.listing_id=l.id JOIN categories c ON c.id=l.category_id JOIN cities ci ON ci.id=l.city_id LEFT JOIN users u ON u.id=l.owner_id
   WHERE l.section='special' AND l.status='active' AND NOT (l.id = ANY($1::bigint[])) AND NOT l.is_test
     AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id=$2::bigint AND b.blocked_id=l.owner_id)`;

function dto({ contact_phone, contact_telegram, ...x }: any) {
  const t = contactTargets(contact_phone, contact_telegram);
  return { ...x, id: Number(x.id), contacts: { call: !!t.phone, whatsapp: !!t.phone, telegram: !!t.tg } };
}

export async function searchSpecial(raw: unknown, viewerId: number | null) {
  const p = SpecialSearch.parse(raw ?? {}) as z.output<typeof SpecialSearch> & Record<string, unknown>;
  const args: unknown[] = [config.seoExcludeListingIds, viewerId];
  const where: string[] = [];
  const add = (sql: (n: string) => string, v: unknown) => { args.push(v); where.push(sql(`$${args.length}`)); };
  if (p.city) add((n) => `ci.slug=${n}`, p.city);
  if (p.category) add((n) => `c.slug=${n}`, p.category);
  if (p.q) add((n) => `(a.make || ' ' || a.model) ILIKE ${n}`, `%${p.q.replace(/[\\%_]/g, '\\$&')}%`);
  if (p.yearFrom) add((n) => `a.year >= ${n}::numeric`, p.yearFrom);
  if (p.unit) where.push(`${UNIT_COL[p.unit]} IS NOT NULL`);
  if (p.priceMax) add((n) => (p.unit ? `${UNIT_COL[p.unit!]} <= ${n}::numeric` : `LEAST(l.price_hour, l.price_shift, l.price_day, l.price_trip) <= ${n}::numeric`), p.priceMax);
  if (p.operator) where.push('l.with_driver');
  if (p.delivery) where.push('l.delivery');
  if (p.category) {
    for (const [key] of SPECIAL_CATEGORIES[p.category].fields) {
      const v = Number(p[`spec_${key}`]);
      if (Number.isFinite(v) && v > 0) { args.push(key, v); where.push(`(a.specs->>$${args.length - 1}::text)::numeric >= $${args.length}::numeric`); }
    }
  }
  const sql = SELECT + where.map((w) => ` AND ${w}`).join('');
  const total = (await q<{ n: number }>(`SELECT count(*)::int n FROM (${sql}) s`, args))[0].n;
  const order = p.sort === 'price' && p.unit ? `${UNIT_COL[p.unit]} ASC, l.id DESC` : 'l.published_at DESC NULLS LAST, l.id DESC';
  const items = (await q(`${sql} ORDER BY ${order} LIMIT ${SPECIAL_PAGE} OFFSET ${(p.page - 1) * SPECIAL_PAGE}`, args)).map(dto);
  return { total, page: p.page, pages: Math.max(1, Math.ceil(total / SPECIAL_PAGE)), items };
}

export async function getSpecial(id: number, viewerId: number | null) {
  const r = (await q(`${SELECT} AND l.id=$3`, [config.seoExcludeListingIds, viewerId, id]))[0];
  return r ? dto(r) : null;
}

export const specialMeta = async () => ({ categories: SPECIAL_CATEGORIES, units: PRICE_UNITS, cities: await q('SELECT slug, name FROM cities ORDER BY id') });
