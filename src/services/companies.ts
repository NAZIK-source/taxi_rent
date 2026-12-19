import { z } from 'zod';
import { q, withTx } from '../db.js';
import { brandDisplay, listActiveByOwner, slugify, toPublic } from './listings.js';

/**
 * Профили компаний (таксопарков), филиалы и точки выдачи.
 * Принципы: реквизиты вводит сам владелец (БИН — только формат, без статуса «проверено»); публично видны лишь active-компании;
 * адреса и координаты есть только у филиалов компании — у частных арендодателей их нет и ввести их нельзя.
 */
export class CompanyError extends Error {
  constructor(public readonly code: 'invalid' | 'not_found' | 'exists' | 'limit' | 'city' | 'forbidden', message: string, public readonly field?: string) { super(message); this.name = 'CompanyError'; }
}
export const MAX_BRANCHES = 10;

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Day = z.union([z.literal('closed'), z.object({ from: Time, to: Time })]);
export const Hours = z.object(Object.fromEntries(DAYS.map((d) => [d, Day.optional()])) as Record<(typeof DAYS)[number], z.ZodOptional<typeof Day>>).strict()
  .or(z.object({ daily: z.literal(true), from: Time, to: Time }).strict());

const phone = z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/);
const CompanyIn = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(1000).nullish(),
  bin: z.string().trim().regex(/^[0-9]{12}$/, 'БИН — 12 цифр').nullish(),
  phone: phone.nullish(),
  telegram: z.string().trim().regex(/^@?[A-Za-z0-9_]{5,32}$/).nullish(),
  site_url: z.string().trim().max(200).url().refine((u) => /^https?:\/\//i.test(u), 'Ссылка должна начинаться с http(s)').nullish(),
  hours: Hours.nullish(),
});
const BranchIn = z.object({
  city: z.string().trim().min(1).max(40),
  title: z.string().trim().min(2).max(80),
  address: z.string().trim().min(3).max(200),
  lat: z.number().min(40.5).max(55.6),
  lng: z.number().min(46.4).max(87.4),
  phone: phone.nullish(),
  hours: Hours.nullish(),
  is_main: z.boolean().optional(),
});

const fail = (e: z.ZodError): never => { const i = e.issues[0]; throw new CompanyError('invalid', i?.message ?? 'Неверные данные', String(i?.path[0] ?? '')); };
const parse = <T extends z.ZodTypeAny>(s: T, raw: unknown): z.infer<T> => { const r = s.safeParse(raw); if (!r.success) return fail(r.error); return r.data; };
const tg = (v?: string | null) => (v ? v.replace(/^@/, '') : null);

async function freeSlug(base: string, exceptId?: number): Promise<string> {
  const root = slugify(base).slice(0, 50) || 'company';
  for (let i = 0; i < 50; i++) {
    const s = i === 0 ? root : `${root}-${i + 1}`;
    if (!(await q('SELECT 1 FROM companies WHERE slug=$1 AND id IS DISTINCT FROM $2', [s, exceptId ?? null])).length) return s;
  }
  throw new CompanyError('exists', 'Не удалось подобрать адрес страницы');
}

export async function getOwnCompany(ownerId: number) {
  const c = (await q('SELECT * FROM companies WHERE owner_id=$1', [ownerId]))[0];
  if (!c) return null;
  const branches = await q(`SELECT b.id, b.title, b.address_text AS address, b.lat, b.lng, b.phone, b.hours, b.is_main, b.status, ci.slug AS city_slug, ci.name AS city
    FROM company_branches b JOIN cities ci ON ci.id=b.city_id WHERE b.company_id=$1 ORDER BY b.is_main DESC, b.id`, [c.id]);
  return { ...companyDto(c), status: c.status, branches };
}

const companyDto = (c: any) => ({ slug: c.slug, name: c.name, description: c.description, bin: c.bin, phone: c.phone, telegram: c.telegram, site_url: c.site_url, hours: c.hours, logo: c.logo_key ? `/api/companies/${c.slug}/logo` : null });

/** Создание/правка. Новая компания — на модерацию (pending). Смена названия, БИН или описания у активной компании возвращает её на проверку. */
export async function saveCompany(ownerId: number, raw: unknown) {
  const d = parse(CompanyIn, raw);
  return withTx(async (tx) => {
    const u = (await tx.query('SELECT is_blocked FROM users WHERE id=$1 FOR SHARE', [ownerId])).rows[0];
    if (!u) throw new CompanyError('not_found', 'Пользователь не найден');
    if (u.is_blocked) throw new CompanyError('forbidden', 'Аккаунт заблокирован');
    const cur = (await tx.query('SELECT * FROM companies WHERE owner_id=$1 FOR UPDATE', [ownerId])).rows[0];
    const vals = [d.name, d.description ?? null, d.bin ?? null, d.phone ?? null, tg(d.telegram), d.site_url ?? null, d.hours ? JSON.stringify(d.hours) : null];
    if (!cur) {
      const slug = await freeSlug(d.name);
      await tx.query(`INSERT INTO companies (owner_id, slug, name, description, bin, phone, telegram, site_url, hours) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [ownerId, slug, ...vals]);
      return { created: true, status: 'pending' as const };
    }
    const sensitive = cur.name !== d.name || (cur.bin ?? null) !== (d.bin ?? null) || (cur.description ?? null) !== (d.description ?? null);
    const status = cur.status === 'active' && sensitive ? 'pending' : cur.status;
    await tx.query(`UPDATE companies SET name=$2, description=$3, bin=$4, phone=$5, telegram=$6, site_url=$7, hours=$8, status=$9, updated_at=now() WHERE id=$1`, [cur.id, ...vals, status]);
    return { created: false, status: status as string };
  });
}

async function ownCompanyId(tx: any, ownerId: number): Promise<number> {
  const c = (await tx.query('SELECT id FROM companies WHERE owner_id=$1 FOR UPDATE', [ownerId])).rows[0];
  if (!c) throw new CompanyError('not_found', 'Сначала создайте профиль компании');
  return c.id as number;
}

export async function addBranch(ownerId: number, raw: unknown): Promise<{ id: number }> {
  const d = parse(BranchIn, raw);
  return withTx(async (tx) => {
    const cid = await ownCompanyId(tx, ownerId);
    const city = (await tx.query('SELECT id FROM cities WHERE slug=$1', [d.city])).rows[0];
    if (!city) throw new CompanyError('city', 'Неизвестный город', 'city');
    const n = (await tx.query('SELECT count(*)::int n FROM company_branches WHERE company_id=$1', [cid])).rows[0].n as number;
    if (n >= MAX_BRANCHES) throw new CompanyError('limit', `Не более ${MAX_BRANCHES} филиалов`);
    const main = n === 0 || d.is_main === true;
    if (main) await tx.query('UPDATE company_branches SET is_main=false WHERE company_id=$1', [cid]);
    const r = (await tx.query(`INSERT INTO company_branches (company_id, city_id, title, address_text, lat, lng, phone, hours, is_main) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [cid, city.id, d.title, d.address, d.lat, d.lng, d.phone ?? null, d.hours ? JSON.stringify(d.hours) : null, main])).rows[0];
    return { id: r.id as number };
  });
}

export async function updateBranch(ownerId: number, branchId: number, raw: unknown): Promise<void> {
  const d = parse(BranchIn, raw);
  await withTx(async (tx) => {
    const cid = await ownCompanyId(tx, ownerId);
    const b = (await tx.query('SELECT id FROM company_branches WHERE id=$1 AND company_id=$2 FOR UPDATE', [branchId, cid])).rows[0];
    if (!b) throw new CompanyError('not_found', 'Филиал не найден');
    const city = (await tx.query('SELECT id FROM cities WHERE slug=$1', [d.city])).rows[0];
    if (!city) throw new CompanyError('city', 'Неизвестный город', 'city');
    // смена города у филиала с привязанными объявлениями сломала бы согласованность «город объявления = город точки»
    if ((await tx.query('SELECT 1 FROM listings WHERE branch_id=$1 AND city_id<>$2 LIMIT 1', [branchId, city.id])).rowCount) throw new CompanyError('city', 'К филиалу привязаны объявления другого города', 'city');
    if (d.is_main === true) await tx.query('UPDATE company_branches SET is_main=false WHERE company_id=$1', [cid]);
    await tx.query(`UPDATE company_branches SET city_id=$2, title=$3, address_text=$4, lat=$5, lng=$6, phone=$7, hours=$8, is_main=CASE WHEN $9 THEN true ELSE is_main END WHERE id=$1`,
      [branchId, city.id, d.title, d.address, d.lat, d.lng, d.phone ?? null, d.hours ? JSON.stringify(d.hours) : null, d.is_main === true]);
  });
}

/** Удаление филиала: привязанные объявления остаются без точки выдачи (branch_id → NULL). Главным становится следующий филиал. */
export async function deleteBranch(ownerId: number, branchId: number): Promise<void> {
  await withTx(async (tx) => {
    const cid = await ownCompanyId(tx, ownerId);
    const b = (await tx.query('DELETE FROM company_branches WHERE id=$1 AND company_id=$2 RETURNING is_main', [branchId, cid])).rows[0];
    if (!b) throw new CompanyError('not_found', 'Филиал не найден');
    if (b.is_main) await tx.query('UPDATE company_branches SET is_main=true WHERE id=(SELECT id FROM company_branches WHERE company_id=$1 ORDER BY id LIMIT 1)', [cid]);
  });
}

/** Привязка своего объявления к точке выдачи своей компании (null — снять). Город объявления и филиала должен совпадать. */
export async function setListingBranch(ownerId: number, listingId: number, branchId: number | null): Promise<void> {
  await withTx(async (tx) => {
    const l = (await tx.query('SELECT city_id FROM listings WHERE id=$1 AND owner_id=$2 FOR UPDATE', [listingId, ownerId])).rows[0];
    if (!l) throw new CompanyError('not_found', 'Объявление не найдено');
    if (branchId !== null) {
      const b = (await tx.query(`SELECT b.city_id FROM company_branches b JOIN companies c ON c.id=b.company_id WHERE b.id=$1 AND c.owner_id=$2`, [branchId, ownerId])).rows[0];
      if (!b) throw new CompanyError('not_found', 'Филиал не найден');
      if (b.city_id !== l.city_id) throw new CompanyError('city', 'Город объявления и филиала должен совпадать', 'branch_id');
    }
    await tx.query('UPDATE listings SET branch_id=$2, updated_at=now() WHERE id=$1', [listingId, branchId]);
  });
}

// ───── публичное чтение (только active) ─────

export async function listCompanies(o: { city?: string; limit?: number; offset?: number } = {}) {
  const limit = Math.min(Math.max(o.limit ?? 20, 1), 50), offset = Math.max(o.offset ?? 0, 0);
  const args: unknown[] = []; let cityJoin = '';
  if (o.city) { args.push(o.city); cityJoin = `AND EXISTS (SELECT 1 FROM company_branches b JOIN cities ci ON ci.id=b.city_id WHERE b.company_id=c.id AND b.status='active' AND ci.slug=$1)`; }
  args.push(limit, offset);
  const rows = await q(
    `SELECT c.slug, c.name, c.description, c.logo_key,
       (SELECT count(*)::int FROM company_branches b WHERE b.company_id=c.id AND b.status='active') AS branches,
       (SELECT count(*)::int FROM listings l WHERE l.owner_id=c.owner_id AND l.status='active') AS listings,
       (SELECT min(l.price_day) FROM listings l WHERE l.owner_id=c.owner_id AND l.status='active') AS min_price_day,
       count(*) OVER ()::int AS total
     FROM companies c WHERE c.status='active' ${cityJoin} ORDER BY listings DESC, c.id LIMIT $${args.length - 1} OFFSET $${args.length}`, args);
  return { total: rows[0]?.total ?? 0, items: rows.map(({ total: _t, logo_key, ...r }: any) => ({ ...r, logo: logo_key ? `/api/companies/${r.slug}/logo` : null })) };
}

export async function getCompanyPublic(slug: string) {
  const c = (await q(`SELECT * FROM companies WHERE slug=$1 AND status='active'`, [slug]))[0];
  if (!c) return null;
  const branches = await q(`SELECT b.id, b.title, b.address_text AS address, b.lat, b.lng, b.phone, b.hours, b.is_main, ci.slug AS city_slug, ci.name AS city,
      (SELECT count(*)::int FROM listings l WHERE l.branch_id=b.id AND l.status='active') AS listings
    FROM company_branches b JOIN cities ci ON ci.id=b.city_id WHERE b.company_id=$1 AND b.status='active' ORDER BY b.is_main DESC, b.id`, [c.id]);
  const items = (await listActiveByOwner(c.owner_id)).map((l: any) => ({ ...toPublic(l), make: brandDisplay(l.make) }));
  return { ...companyDto(c), branches, listings: items };
}

// ───── модерация ─────
export async function setCompanyStatus(companyId: number, status: 'active' | 'hidden', actorId: number): Promise<boolean> {
  return withTx(async (tx) => {
    const r = (await tx.query('UPDATE companies SET status=$2, updated_at=now() WHERE id=$1 RETURNING id', [companyId, status])).rows[0];
    if (!r) return false;
    await tx.query('INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)', [actorId, status === 'active' ? 'company_approve' : 'company_hide', 'company', companyId, {}]);
    return true;
  });
}
export const listPendingCompanies = () => q(`SELECT id, slug, name, bin, phone, description, created_at, updated_at FROM companies WHERE status='pending' ORDER BY updated_at`);
