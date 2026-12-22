import { z } from 'zod';
import { q, withTx, type Tx } from '../db.js';
import { writeAudit } from './audit.js';
import { contactPhoneOf, normalizeContactPhone, ContactError, samePhone } from './registration.js';
import { NewCarListing, normalizeName, slugify, TAXI_APPS } from './listings.js';
import { createCatalogRequest, resolveCatalog } from './carCatalog.js';
import { attachStaged, DRAFT_ID_RE, removeWritten, StagingError } from './photoStaging.js';
import { photoLimit, PhotoLimitError } from './photoLimit.js';
import { isDefiniteDbFailure } from './photoMirror.js';
import { UserBlockedError } from './authErrors.js';
import { recordTermsConsent } from './compliance.js';
import { recordFirstListingLandlord } from './userRoles.js';
import { throttleHit } from './throttle.js';
import { WEB_MIN_PHOTOS, MAX_PENDING_PER_USER } from './webListing.js';

/**
 * Подготовка объявлений администратором за арендодателей.
 *  • Зарегистрированный арендодатель: черновики (status='draft') создаются сразу на его аккаунт и видны только ему.
 *  • Незарегистрированный: «предварительная карточка» (landlord_prospects) и черновики без владельца (owner_id NULL, prospect_id).
 *    Передача после регистрации — одна транзакция: UPDATE owner_id. Фото/условия не копируются, потерять их нечем.
 * Публикация — только после подтверждения арендодателем (submitDraft → pending) и существующей модерации. Фиктивных аккаунтов нет.
 */
export type ProspectErrorCode =
  | 'invalid' | 'notfound' | 'forbidden' | 'blocked' | 'rate' | 'account_exists' | 'duplicate_prospect' | 'not_active' | 'phone_mismatch' | 'unverified_phone'
  | 'already_linked' | 'photos_gone' | 'storage' | 'unknown' | 'photos_required' | 'contact_required' | 'too_many_pending' | 'terms_required' | 'stale';
export class ProspectError extends Error {
  constructor(public readonly code: ProspectErrorCode, message: string, public readonly extra: Record<string, unknown> = {}) { super(message); this.name = 'ProspectError'; }
}

/** Ключ номера: последние 10 цифр (+7 700 123 45 67 = 8 700 123-45-67 = 7001234567). */
export const phoneKey = (normalized: string) => normalized.replace(/\D/g, '').slice(-10);

const CreateBody = z.object({
  kind: z.enum(['company', 'private']),
  name: z.string().trim().min(1).max(120),
  city: z.string().max(40).optional(),
  phone: z.string(),
  consent_note: z.string().trim().min(3).max(300),
}).strict();

type AccountHit = { user_id: number; name: string | null; phone_verified: boolean; blocked: boolean };

/** Существующие аккаунты с этим номером: verified — номер получен из Telegram (users.phone); иначе введён вручную (user_contacts) и НЕ подтверждён. */
export async function accountsByPhone(key: string): Promise<AccountHit[]> {
  const rows = await q<any>(
    `SELECT u.id AS user_id, u.name, u.is_blocked AS blocked,
            (right(regexp_replace(coalesce(u.phone,''), '\\D', '', 'g'), 10) = $1) AS verified
       FROM users u LEFT JOIN user_contacts c ON c.user_id = u.id
      WHERE right(regexp_replace(coalesce(u.phone,''), '\\D', '', 'g'), 10) = $1
         OR right(regexp_replace(coalesce(c.phone,''), '\\D', '', 'g'), 10) = $1
      ORDER BY u.id`, [key]);
  return rows.map((r) => ({ user_id: Number(r.user_id), name: r.name, phone_verified: r.verified === true, blocked: r.blocked === true }));
}

export async function searchByPhone(rawPhone: unknown) {
  let phone: string;
  try { phone = normalizeContactPhone(rawPhone); } catch (e) { if (e instanceof ContactError) throw new ProspectError('invalid', e.message); throw e; }
  const key = phoneKey(phone);
  const prospects = await q<any>(
    `SELECT p.id, p.kind, p.name, p.status, p.linked_user_id,
            (SELECT count(*)::int FROM listings l WHERE l.prospect_id = p.id) AS cars
       FROM landlord_prospects p WHERE p.phone_key = $1 ORDER BY p.id`, [key]);
  return { accounts: await accountsByPhone(key), prospects: prospects.map((p) => ({ ...p, id: Number(p.id) })) };
}

export async function createProspect(actorId: number, raw: unknown) {
  const parsed = CreateBody.safeParse(raw);
  if (!parsed.success) { const i = parsed.error.issues[0]; throw new ProspectError('invalid', 'Проверьте поля карточки', { field: String(i?.path?.[0] ?? '') }); }
  const b = parsed.data;
  let phone: string;
  try { phone = normalizeContactPhone(b.phone); } catch (e) { if (e instanceof ContactError) throw new ProspectError('invalid', e.message, { field: 'phone' }); throw e; }
  const key = phoneKey(phone);
  try {
    return await withTx(async (tx) => {
      // под блокировкой номера: параллельные создания одного номера не пройдут мимо проверок
      await tx.query('SELECT pg_advisory_xact_lock(727279, hashtext($1))', [key]);
      const acc = (await tx.query(
        `SELECT u.id FROM users u LEFT JOIN user_contacts c ON c.user_id = u.id
          WHERE right(regexp_replace(coalesce(u.phone,''), '\\D', '', 'g'), 10) = $1 OR right(regexp_replace(coalesce(c.phone,''), '\\D', '', 'g'), 10) = $1 LIMIT 1`, [key])).rows[0];
      if (acc) throw new ProspectError('account_exists', 'Арендодатель с этим номером уже зарегистрирован: подготовьте черновики на его аккаунт', { user_id: Number(acc.id) });
      const dup = (await tx.query(`SELECT id FROM landlord_prospects WHERE phone_key=$1 AND status <> 'archived'`, [key])).rows[0];
      if (dup) throw new ProspectError('duplicate_prospect', 'Карточка с этим номером уже есть', { prospect_id: Number(dup.id) });
      let cityId: number | null = null;
      if (b.city) {
        const c = (await tx.query('SELECT id FROM cities WHERE slug=$1', [b.city])).rows[0];
        if (!c) throw new ProspectError('invalid', 'Неизвестный город', { field: 'city' });
        cityId = c.id;
      }
      const r = (await tx.query(
        `INSERT INTO landlord_prospects (kind, name, city_id, phone, phone_key, consent_note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [b.kind, b.name, cityId, phone, key, b.consent_note, actorId])).rows[0];
      await writeAudit(tx, actorId, 'prospect.create', 'prospect', Number(r.id), { kind: b.kind });   // телефон и согласие в журнал не пишутся
      return { id: Number(r.id) };
    });
  } catch (e: any) {
    if (e?.code === '23505') throw new ProspectError('duplicate_prospect', 'Карточка с этим номером уже есть');
    throw e;
  }
}

export async function listProspects(status?: string) {
  const rows = await q<any>(
    `SELECT p.id, p.kind, p.name, c.name AS city, p.status, p.linked_user_id, p.created_at, p.linked_at,
            (SELECT count(*)::int FROM listings l WHERE l.prospect_id = p.id) AS cars,
            (SELECT count(*)::int FROM listings l WHERE l.prospect_id = p.id AND l.status = 'draft') AS drafts
       FROM landlord_prospects p LEFT JOIN cities c ON c.id = p.city_id
      WHERE ($1::text IS NULL OR p.status = $1) ORDER BY p.id DESC LIMIT 500`, [status ?? null]);
  const label: Record<string, string> = { active: 'Ожидает регистрации', linked: 'Подключён', archived: 'В архиве' };
  return rows.map((r) => ({ ...r, id: Number(r.id), status_label: label[r.status] }));
}

export async function getProspect(id: number) {
  const p = (await q<any>(
    `SELECT p.id, p.kind, p.name, c.slug AS city, p.phone, p.consent_note, p.status, p.linked_user_id, p.created_at, p.linked_at
       FROM landlord_prospects p LEFT JOIN cities c ON c.id = p.city_id WHERE p.id=$1`, [id]))[0];
  if (!p) return null;
  const cars = await q<any>(
    `SELECT l.id, l.title, l.status::text AS status, l.price_day, l.price_week, l.price_month,
            (SELECT count(*)::int FROM photos ph WHERE ph.listing_id = l.id) AS photos
       FROM listings l WHERE l.prospect_id=$1 ORDER BY l.id`, [id]);
  return { ...p, id: Number(p.id), cars: cars.map((c) => ({ ...c, id: Number(c.id) })), candidates: p.status === 'active' ? await accountsByPhone(phoneKey(p.phone)) : [] };
}

export async function updateProspect(actorId: number, id: number, raw: unknown) {
  const b = CreateBody.partial().strict().safeParse(raw);
  if (!b.success) throw new ProspectError('invalid', 'Проверьте поля карточки', { field: String(b.error.issues[0]?.path?.[0] ?? '') });
  const d = b.data;
  if (d.phone !== undefined) throw new ProspectError('invalid', 'Номер изменить нельзя: создайте новую карточку', { field: 'phone' });
  return withTx(async (tx) => {
    const p = (await tx.query('SELECT status FROM landlord_prospects WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!p) throw new ProspectError('notfound', 'Карточка не найдена');
    if (p.status !== 'active') throw new ProspectError('not_active', 'Карточку в этом статусе изменить нельзя');
    let cityId: number | null | undefined;
    if (d.city !== undefined) { const c = (await tx.query('SELECT id FROM cities WHERE slug=$1', [d.city])).rows[0]; if (!c) throw new ProspectError('invalid', 'Неизвестный город', { field: 'city' }); cityId = c.id; }
    await tx.query(`UPDATE landlord_prospects SET kind=COALESCE($2,kind), name=COALESCE($3,name), consent_note=COALESCE($4,consent_note), city_id=COALESCE($5,city_id), updated_at=now() WHERE id=$1`,
      [id, d.kind ?? null, d.name ?? null, d.consent_note ?? null, cityId ?? null]);
    await writeAudit(tx, actorId, 'prospect.update', 'prospect', id, { fields: Object.keys(d) });
    return { id };
  });
}

/** Архив карточки без владельца: допустим, только если у неё нет черновиков (сначала удалите или передайте). */
export async function archiveProspect(actorId: number, id: number) {
  return withTx(async (tx) => {
    const p = (await tx.query('SELECT status FROM landlord_prospects WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!p) throw new ProspectError('notfound', 'Карточка не найдена');
    if (p.status === 'archived') return { id, changed: false };
    if (p.status === 'linked') throw new ProspectError('already_linked', 'Карточка уже передана');
    if ((await tx.query('SELECT 1 FROM listings WHERE prospect_id=$1 LIMIT 1', [id])).rowCount) throw new ProspectError('forbidden', 'Сначала удалите черновики карточки');
    await tx.query(`UPDATE landlord_prospects SET status='archived', updated_at=now() WHERE id=$1`, [id]);
    await writeAudit(tx, actorId, 'prospect.archive', 'prospect', id);
    return { id, changed: true };
  });
}

// ---------- Черновики объявлений ----------
const int = z.number().int();
export const DraftBody = z.object({
  draft_id: z.string().regex(DRAFT_ID_RE),
  make: z.string(), model: z.string(), year: int,
  city: z.string().max(40).optional(),
  price_day: int.optional(), price_week: int.optional(), price_month: int.optional(),
  deposit: int.optional(),
  mileage_limit_km: int.min(1).max(5000).optional(),
  mileage_unlimited: z.boolean().optional(),
  gearbox: z.enum(['auto', 'manual']).optional(),
  fuel: z.enum(['petrol', 'gas', 'hybrid', 'diesel', 'electric']).optional(),
  taxi_apps: z.array(z.enum(TAXI_APPS)).max(3).optional(),
  no_downpayment: z.boolean().optional(), buyout: z.boolean().optional(), delivery: z.boolean().optional(),
  fleet_terms: z.string().optional(), description: z.string().optional(),
  make_id: int.optional(), model_id: int.optional(),
  photo_ids: z.array(int.positive()).max(10),
}).strict().superRefine((v, ctx) => {
  const limited = v.mileage_limit_km !== undefined, unlimited = v.mileage_unlimited === true;
  if (limited === unlimited) ctx.addIssue({ code: 'custom', path: [limited ? 'mileage_unlimited' : 'mileage_limit_km'], message: 'Укажите пробег: лимит в км/сутки или «без ограничений»' });
});

export const DRAFTS_PER_HOUR = 60;

/**
 * Создать черновик за арендодателя: target = {ownerId} (зарегистрированный) или {prospectId}. Идемпотентно по draft_id.
 * Возвращает similar — сколько у этого же владельца/карточки уже есть авто той же марки, модели и года (флот может иметь одинаковые машины, поэтому не блокируем).
 */
export async function createPreparedListing(actorId: number, target: { ownerId: number } | { prospectId: number }, raw: unknown) {
  const parsed = DraftBody.safeParse(raw);
  if (!parsed.success) { const i = parsed.error.issues[0]; throw new ProspectError('invalid', 'Проверьте поля объявления', { field: String(i?.path?.[0] ?? '') }); }
  const b = parsed.data;
  if (b.photo_ids.length > photoLimit()) throw new ProspectError('invalid', `Не более ${photoLimit()} фотографий`, { field: 'photo_ids' });
  let d: z.output<typeof NewCarListing>;
  try {
    d = NewCarListing.parse({
      make: b.make, model: b.model, year: b.year, citySlug: b.city ?? 'almaty', priceDay: b.price_day, priceWeek: b.price_week, priceMonth: b.price_month, deposit: b.deposit ?? 0,
      mileageLimitKm: b.mileage_limit_km, gearbox: b.gearbox, fuel: b.fuel, taxiApps: b.taxi_apps ?? [], noDownpayment: b.no_downpayment ?? false, buyout: b.buyout ?? false,
      delivery: b.delivery ?? false, fleetTerms: b.fleet_terms, description: b.description, makeId: b.make_id, modelId: b.model_id,
    });
  } catch (e: any) { throw new ProspectError('invalid', e?.issues?.[0]?.message || 'Проверьте поля объявления', { field: String(e?.issues?.[0]?.path?.[0] ?? '') }); }
  if ((await throttleHit(`adm-draft:${actorId}`, 3_600_000)) > DRAFTS_PER_HOUR) throw new ProspectError('rate', 'Слишком много черновиков за час');
  const key = `adm:${b.draft_id}`;
  const written: string[] = [];
  let attached = false;
  try {
    return await withTx(async (tx) => {
      let ownerId: number | null = null, prospectId: number | null = null, phone: string | null = null;
      if ('ownerId' in target) {
        const u = (await tx.query('SELECT is_blocked FROM users WHERE id=$1 FOR SHARE', [target.ownerId])).rows[0];
        if (!u) throw new ProspectError('notfound', 'Арендодатель не найден');
        if (u.is_blocked) throw new ProspectError('blocked', 'Аккаунт заблокирован');
        ownerId = target.ownerId; phone = await contactPhoneOf(ownerId);
      } else {
        const p = (await tx.query('SELECT status, phone FROM landlord_prospects WHERE id=$1 FOR SHARE', [target.prospectId])).rows[0];
        if (!p) throw new ProspectError('notfound', 'Карточка не найдена');
        if (p.status !== 'active') throw new ProspectError('not_active', 'В эту карточку добавлять нельзя');
        prospectId = target.prospectId; phone = p.phone;
      }
      const dupe = ownerId
        ? (await tx.query('SELECT id FROM listings WHERE owner_id=$1 AND idempotency_key=$2', [ownerId, key])).rows[0]
        : (await tx.query('SELECT id FROM listings WHERE prospect_id=$1 AND idempotency_key=$2', [prospectId, key])).rows[0];
      if (dupe) return { id: Number(dupe.id), created: false, similar: 0 };
      const city = (await tx.query('SELECT id FROM cities WHERE slug=$1', [d.citySlug])).rows[0];
      if (!city) throw new ProspectError('invalid', 'Неизвестный город', { field: 'city' });
      const cat = (await tx.query(`SELECT id FROM categories WHERE slug='cars'`)).rows[0];
      const cat2 = await resolveCatalog(tx, d.make, d.model, { makeId: d.makeId, modelId: d.modelId });
      const make = cat2.make ?? normalizeName(d.make), model = cat2.model ?? normalizeName(d.model);
      const slug = [slugify(make), slugify(model), d.year].filter(Boolean).join('-');
      const id = Number((await tx.query(
        `INSERT INTO listings (owner_id, prospect_id, prepared_by, status, category_id, city_id, title, description, price_day, price_week, price_month, deposit,
           mileage_limit_km, delivery, contact_phone, taxi_apps, no_downpayment, buyout, fleet_terms, slug, idempotency_key)
         VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
        [ownerId, prospectId, actorId, cat.id, city.id, `${make} ${model} ${d.year}`, d.description ?? null, d.priceDay ?? null, d.priceWeek ?? null, d.priceMonth ?? null, d.deposit,
         d.mileageLimitKm ?? null, d.delivery, phone, d.taxiApps, d.noDownpayment, d.buyout, d.fleetTerms ?? null, slug, key])).rows[0].id);
      await tx.query(`INSERT INTO car_attrs (listing_id, make, model, year, gearbox, fuel, car_class, make_id, model_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, make, model, d.year, d.gearbox ?? null, d.fuel ?? null, d.carClass ?? null, cat2.makeId, cat2.modelId]);
      if (!cat2.modelId) await createCatalogRequest(tx, { listingId: id, userId: actorId, makeText: make, modelText: model, makeId: cat2.makeId });
      await tx.query('INSERT INTO price_history (listing_id, price_day, price_week, price_month) VALUES ($1,$2,$3,$4)', [id, d.priceDay ?? null, d.priceWeek ?? null, d.priceMonth ?? null]);
      await tx.query(`INSERT INTO listing_sources (listing_id, kind) VALUES ($1,'admin')`, [id]);
      if (b.photo_ids.length) { await attachStaged(tx, actorId, b.draft_id, id, b.photo_ids, written); attached = true; }
      await writeAudit(tx, actorId, 'draft.create', 'listing', id, { owner_id: ownerId, prospect_id: prospectId });
      const similar = Number((await tx.query(
        `SELECT count(*)::int n FROM listings l JOIN car_attrs a ON a.listing_id=l.id
          WHERE l.id<>$1 AND a.make=$2 AND a.model=$3 AND a.year=$4 AND l.status<>'archived' AND (($5::bigint IS NOT NULL AND l.owner_id=$5) OR ($6::bigint IS NOT NULL AND l.prospect_id=$6))`,
        [id, make, model, d.year, ownerId, prospectId])).rows[0].n);
      return { id, created: true, similar };
    });
  } catch (e: any) {
    if (attached && !isDefiniteDbFailure(e) && !(e instanceof ProspectError) && !(e instanceof StagingError)) {
      try {
        const mine = written.length ? await q<{ listing_id: number }>('SELECT DISTINCT listing_id FROM photos WHERE storage_key = ANY($1::text[])', [written]) : [];
        if (mine.length) return { id: Number(mine[0].listing_id), created: true, similar: 0 };
      } catch { /* состояние неизвестно */ }
      throw new ProspectError('unknown', 'Не удалось подтвердить сохранение. Повторите отправку — дубль не создастся');
    }
    await removeWritten(written);
    if (e instanceof ProspectError) throw e;
    if (e instanceof UserBlockedError) throw new ProspectError('blocked', 'Аккаунт заблокирован');
    if (e instanceof PhotoLimitError) throw new ProspectError('invalid', e.message, { field: 'photo_ids' });
    if (e instanceof StagingError) {
      if (e.code === 'storage' || e.code === 'disabled') throw new ProspectError('storage', 'Хранилище фото временно недоступно. Повторите позже');
      throw new ProspectError('photos_gone', 'Фотографии устарели или уже использованы. Загрузите их заново', { field: 'photo_ids' });
    }
    if (e?.code === '23505') {   // параллельный повтор того же draft_id
      const r = await q<any>('SELECT id FROM listings WHERE idempotency_key=$1 AND (prospect_id=$2 OR owner_id=$3)', [key, 'prospectId' in target ? target.prospectId : null, 'ownerId' in target ? target.ownerId : null]);
      if (r[0]) return { id: Number(r[0].id), created: false, similar: 0 };
    }
    throw e;
  }
}

/** Удаление подготовленного администратором черновика, который арендодатель ещё не отправил на модерацию (фото-файлы на диске остаются). */
export async function deletePreparedDraft(actorId: number, listingId: number) {
  return withTx(async (tx) => {
    const l = (await tx.query(`SELECT status::text AS status, prepared_by FROM listings WHERE id=$1 FOR UPDATE`, [listingId])).rows[0];
    if (!l || l.prepared_by === null) throw new ProspectError('notfound', 'Черновик не найден');
    if (l.status !== 'draft') throw new ProspectError('forbidden', 'Это объявление уже не черновик');
    await tx.query('DELETE FROM listings WHERE id=$1', [listingId]);
    await writeAudit(tx, actorId, 'draft.delete', 'listing', listingId);
    return { id: listingId };
  });
}

// ---------- Передача карточки ----------
/**
 * Привязка предварительной карточки к зарегистрированному аккаунту. Решение принимает администратор вручную:
 *  • номер аккаунта должен совпасть с номером карточки (иначе phone_mismatch);
 *  • номер подтверждён, если получен из Telegram (users.phone); номер, введённый вручную, не подтверждён — нужен явный accept_unverified;
 *  • одна транзакция: блокировки карточки и пользователя → UPDATE listings.owner_id → статус карточки → журнал. Любая ошибка откатывает всё.
 */
export async function transferProspect(actorId: number, prospectId: number, userId: number, opts: { acceptUnverified?: boolean } = {}) {
  return withTx(async (tx) => {
    const p = (await tx.query('SELECT status, phone, phone_key FROM landlord_prospects WHERE id=$1 FOR UPDATE', [prospectId])).rows[0];
    if (!p) throw new ProspectError('notfound', 'Карточка не найдена');
    if (p.status === 'linked') throw new ProspectError('already_linked', 'Карточка уже передана');
    if (p.status !== 'active') throw new ProspectError('not_active', 'Карточка в архиве');
    const u = (await tx.query('SELECT id, is_blocked, phone FROM users WHERE id=$1 FOR UPDATE', [userId])).rows[0];
    if (!u) throw new ProspectError('notfound', 'Аккаунт не найден');
    if (u.is_blocked) throw new ProspectError('blocked', 'Аккаунт заблокирован');
    if ((await tx.query(`SELECT 1 FROM landlord_prospects WHERE linked_user_id=$1`, [userId])).rowCount) throw new ProspectError('already_linked', 'К этому аккаунту уже привязана карточка');
    const manual = (await tx.query('SELECT phone FROM user_contacts WHERE user_id=$1', [userId])).rows[0]?.phone ?? null;
    const verified = !!u.phone && samePhone(u.phone, p.phone);
    const matchesManual = !!manual && samePhone(manual, p.phone);
    if (!verified && !matchesManual) throw new ProspectError('phone_mismatch', 'Номер аккаунта не совпадает с номером карточки');
    if (!verified && !opts.acceptUnverified) throw new ProspectError('unverified_phone', 'Номер введён вручную и не подтверждён через Telegram. Подтвердите передачу явно', { accept_unverified_required: true });
    const moved = await tx.query(`UPDATE listings SET owner_id=$2, updated_at=now() WHERE prospect_id=$1 AND owner_id IS NULL RETURNING id`, [prospectId, userId]);
    await tx.query(`UPDATE landlord_prospects SET status='linked', linked_user_id=$2, linked_by=$3, linked_at=now(), updated_at=now() WHERE id=$1`, [prospectId, userId, actorId]);
    await writeAudit(tx, actorId, 'prospect.transfer', 'prospect', prospectId, { user_id: userId, listings: moved.rowCount, phone_verified: verified });
    return { prospect_id: prospectId, user_id: userId, listings: moved.rows.map((r: any) => Number(r.id)), phone_verified: verified };
  });
}

// ---------- Подтверждение арендодателем ----------
/**
 * Владелец проверил черновик и отправляет его на существующую модерацию (draft → pending). Только свой черновик; согласие с правилами обязательно;
 * нужны хотя бы одно фото и контактный телефон; тот же лимит «в ожидании модерации», что и при создании через сайт.
 */
export async function submitDraft(userId: number, listingId: number, opts: { acceptTerms: boolean; expectedVersion?: string }) {
  if (opts.acceptTerms !== true) throw new ProspectError('terms_required', 'Примите правила сервиса');
  return withTx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727278, $1::int)', [userId % 2147483647]);
    const l = (await tx.query(
      `SELECT l.id, l.status::text AS status, l.contact_phone, u.is_blocked,
              md5(concat_ws('|', l.status::text, coalesce(l.price_day::text,'~'), coalesce(l.price_week::text,'~'), coalesce(l.price_month::text,'~'), l.updated_at::text)) AS version
         FROM listings l JOIN users u ON u.id=l.owner_id WHERE l.id=$1 AND l.owner_id=$2 FOR UPDATE OF l`, [listingId, userId])).rows[0];
    if (!l) throw new ProspectError('notfound', 'Объявление не найдено');
    if (l.is_blocked) throw new ProspectError('blocked', 'Аккаунт заблокирован');
    if (l.status === 'pending') return { id: listingId, changed: false };                       // повтор: уже отправлено
    if (l.status !== 'draft') throw new ProspectError('forbidden', 'Это объявление не черновик');
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== l.version) throw new ProspectError('stale', 'Объявление изменилось. Проверьте данные и подтвердите ещё раз');
    const photos = Number((await tx.query('SELECT count(*)::int n FROM photos WHERE listing_id=$1', [listingId])).rows[0].n);
    if (photos < WEB_MIN_PHOTOS) throw new ProspectError('photos_required', 'Добавьте хотя бы одну фотографию');
    const phone = l.contact_phone ?? (await contactPhoneOf(userId));
    if (!phone) throw new ProspectError('contact_required', 'Укажите контактный телефон в профиле');
    const n = Number((await tx.query(`SELECT count(*)::int n FROM listings WHERE owner_id=$1 AND status='pending'`, [userId])).rows[0].n);
    if (n >= MAX_PENDING_PER_USER) throw new ProspectError('too_many_pending', 'Слишком много объявлений ожидают модерации');
    await recordTermsConsent(tx, userId);
    await tx.query(`UPDATE listings SET status='pending', contact_phone=$2, reject_reason=NULL, updated_at=now() WHERE id=$1`, [listingId, phone]);
    await recordFirstListingLandlord(tx, userId);
    await writeAudit(tx, userId, 'draft.submit', 'listing', listingId);
    return { id: listingId, changed: true };
  });
}
export type { Tx };
