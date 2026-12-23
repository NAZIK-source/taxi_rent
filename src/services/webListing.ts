import { z, ZodError } from 'zod';
import { config } from '../config.js';
import { q } from '../db.js';
import { photoStorage } from './photoStorage.js';
import { photoLimit, PhotoLimitError } from './photoLimit.js';
import { contactPhoneOf, registrationPending, samePhone } from './registration.js';
import { createCarListingEx, TAXI_APPS, UserBlockedError, NewCarListing, type CreateOptions } from './listings.js';
import { createPreparedSpecial, createSpecialListing, updateSpecialListing } from './specialListings.js';
import { attachStaged, DRAFT_ID_RE, removeWritten, StagingError } from './photoStaging.js';
import { isDefiniteDbFailure } from './photoMirror.js';
import type { Tx } from '../db.js';
import { throttleHit } from './throttle.js';
import { recordTermsConsent } from './compliance.js';

/**
 * Создание объявления через сайт из единого аккаунта (этап B1). Telegram НЕ обязателен: контактом служит телефон аккаунта.
 * Вся запись — существующий createCarListingEx (та же валидация, справочник авто, модерация pending, идемпотентность, landlord-роль),
 * фото из загрузок сайта привязываются в той же транзакции. Владелец — только пользователь из сессии.
 */
export const WEB_MIN_PHOTOS = 1;               // решение продукта для сайта (бот разрешает «Пропустить»); меняется одной константой
export const CREATES_PER_HOUR = 10;
export const MAX_PENDING_PER_USER = 10;

export type WebListingErrorCode =
  | 'disabled' | 'invalid' | 'registration_pending' | 'contact_required' | 'phone_mismatch' | 'blocked' | 'rate' | 'too_many_pending'
  | 'photos_required' | 'photos_gone' | 'storage' | 'unknown';
export class WebListingError extends Error {
  constructor(public readonly code: WebListingErrorCode, message: string, public readonly field?: string) { super(message); this.name = 'WebListingError'; }
}

const int = z.number().int();
const Body = z.object({
  draft_id: z.string().regex(DRAFT_ID_RE),
  accept_terms: z.literal(true, { error: 'Примите правила сервиса' }),   // согласие с правилами перед размещением (фиксируется в user_consents)
  make: z.string(), model: z.string(), year: int,
  city: z.string().max(40).optional(),
  price_day: int.optional(), price_week: int.optional(), price_month: int.optional(),
  deposit: int.optional(),
  // Пробег: пользователь ЯВНО выбирает одно из двух — лимит км/сутки либо «без ограничений». Молчаливого значения по умолчанию нет.
  mileage_limit_km: int.min(1).max(5000).optional(),
  mileage_unlimited: z.boolean().optional(),
  gearbox: z.enum(['auto', 'manual']).optional(),
  fuel: z.enum(['petrol', 'gas', 'hybrid', 'diesel', 'electric']).optional(),
  taxi_apps: z.array(z.enum(TAXI_APPS)).max(3).optional(),
  no_downpayment: z.boolean().optional(), buyout: z.boolean().optional(), delivery: z.boolean().optional(),
  fleet_terms: z.string().optional(), description: z.string().optional(),
  make_id: int.optional(), model_id: int.optional(),
  photo_ids: z.array(int.positive()).min(0).max(10),
  contact_phone: z.string().min(5).max(40),       // номер, который пользователь увидел и подтвердил в форме: должен совпасть с контактом аккаунта
}).strict().superRefine((v, ctx) => {
  const limited = v.mileage_limit_km !== undefined, unlimited = v.mileage_unlimited === true;
  if (limited === unlimited) ctx.addIssue({ code: 'custom', path: [limited ? 'mileage_unlimited' : 'mileage_limit_km'], message: limited ? 'Выберите одно: лимит пробега или без ограничений' : 'Укажите пробег: лимит в км/сутки или «без ограничений»' });
});                                              // лишние поля (owner_id, status, contact_*…) не принимаются

export type WebListingResult = { id: number; created: boolean };

export async function createWebListing(userId: number, raw: unknown): Promise<WebListingResult> {
  if (!config.webListingsEnabled || !photoStorage()) throw new WebListingError('disabled', 'Создание объявлений через сайт сейчас недоступно');
  const parsed = Body.safeParse(raw);
  if (!parsed.success) { const i = parsed.error.issues[0]; throw new WebListingError('invalid', 'Проверьте поля объявления', String(i?.path?.[0] ?? '')); }
  const b = parsed.data;
  if (b.photo_ids.length < WEB_MIN_PHOTOS) throw new WebListingError('photos_required', 'Добавьте хотя бы одну фотографию', 'photo_ids');
  if (b.photo_ids.length > photoLimit({ ownerId: userId })) throw new WebListingError('invalid', `Не более ${photoLimit()} фотографий`, 'photo_ids');

  return persistWebListing(userId, b, (phone, opts) => createCarListingEx(userId, {
    make: b.make, model: b.model, year: b.year, citySlug: b.city ?? 'almaty',
    priceDay: b.price_day, priceWeek: b.price_week, priceMonth: b.price_month, deposit: b.deposit ?? 0, mileageLimitKm: b.mileage_limit_km,
    gearbox: b.gearbox, fuel: b.fuel, taxiApps: b.taxi_apps ?? [], noDownpayment: b.no_downpayment ?? false, buyout: b.buyout ?? false,
    delivery: b.delivery ?? false, fleetTerms: b.fleet_terms, description: b.description, contactPhone: phone,
    makeId: b.make_id, modelId: b.model_id,
  } as any, opts));
}

const SpecialBody = z.object({
  draft_id: z.string().regex(DRAFT_ID_RE),
  accept_terms: z.literal(true, { error: 'Примите правила сервиса' }),
  category: z.string(), make: z.string(), model: z.string(), year: int, city: z.string().max(40),
  price_hour: int.optional(), price_shift: int.optional(), price_day: int.optional(), price_trip: int.optional(),
  with_operator: z.boolean().optional(), delivery: z.boolean().optional(),
  specs: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
  description: z.string().optional(), terms: z.string().optional(),
  photo_ids: z.array(int.positive()).max(10),
  keep_ids: z.array(int.positive()).max(10).optional(),           // правка: какие прежние фото оставить и в каком порядке
  contact_phone: z.string().min(5).max(40).optional(),            // у черновика администратора телефона нет в форме
}).strict();
type SpecialBodyT = z.infer<typeof SpecialBody>;
const specialInput = (b: SpecialBodyT, phone: string) => ({
  category: b.category, make: b.make, model: b.model, year: b.year, citySlug: b.city, priceHour: b.price_hour, priceShift: b.price_shift, priceDay: b.price_day, priceTrip: b.price_trip,
  withOperator: b.with_operator, delivery: b.delivery, specs: b.specs, description: b.description, terms: b.terms, contactPhone: phone,
}) as any;
function parseSpecial(raw: unknown): SpecialBodyT {
  const p = SpecialBody.safeParse(raw);
  if (!p.success) { const i = p.error.issues[0]; throw new WebListingError('invalid', 'Проверьте поля объявления', String(i?.path?.[0] ?? '')); }
  return p.data;
}

export async function createWebSpecialListing(userId: number, raw: unknown): Promise<WebListingResult> {
  if (!config.webListingsEnabled || !photoStorage()) throw new WebListingError('disabled', 'Создание объявлений через сайт сейчас недоступно');
  const b = parseSpecial(raw);
  if (!b.contact_phone) throw new WebListingError('invalid', 'Проверьте поля объявления', 'contact_phone');
  if (b.photo_ids.length < WEB_MIN_PHOTOS) throw new WebListingError('photos_required', 'Добавьте хотя бы одну фотографию', 'photo_ids');
  if (b.photo_ids.length > photoLimit({ ownerId: userId })) throw new WebListingError('invalid', `Не более ${photoLimit()} фотографий`, 'photo_ids');
  return persistWebListing(userId, { ...b, contact_phone: b.contact_phone }, (phone, opts) => createSpecialListing(userId, specialInput(b, phone), opts));
}

/** Правка полей и добавление новых фото (photo_ids — только новые загрузки). Удаление и порядок фото — вместе с формой на этапе 4. */
export async function editWebSpecialListing(userId: number, listingId: number, raw: unknown): Promise<boolean> {
  if (!config.webListingsEnabled || !photoStorage()) throw new WebListingError('disabled', 'Редактирование сейчас недоступно');
  const b = parseSpecial(raw);
  const phone = await contactPhoneOf(userId);
  if (!phone || !b.contact_phone || !samePhone(b.contact_phone, phone)) throw new WebListingError('phone_mismatch', 'Контактный номер изменился. Проверьте номер и подтвердите его');
  const written: string[] = [];
  let attached = false;
  try {
    return await updateSpecialListing(listingId, userId, specialInput(b, phone), async (tx) => {
      await addSpecialPhotos(tx, userId, b, listingId, written);
      attached = true;
    }, { keep: b.keep_ids });
  } catch (e) {
    if (!attached || isDefiniteDbFailure(e)) await removeWritten(written);
    if (e instanceof ZodError) { const i = e.issues[0]; throw new WebListingError('invalid', i?.message || 'Проверьте поля объявления', String(i?.path?.[0] ?? '')); }
    if (e instanceof UserBlockedError) throw new WebListingError('blocked', 'Аккаунт заблокирован');
    if (e instanceof StagingError) throw new WebListingError('photos_gone', 'Фотографии устарели или уже использованы. Загрузите их заново', 'photo_ids');
    if (e instanceof Error && e.message === 'Неизвестный город') throw new WebListingError('invalid', 'Неизвестный город', 'city');
    throw e;
  }
}

async function persistWebListing(userId: number, b: { draft_id: string; contact_phone: string; photo_ids: number[] },
  create: (phone: string, opts: CreateOptions) => Promise<WebListingResult>): Promise<WebListingResult> {
  const key = `web:${b.draft_id}`;
  const existing = (await q<{ id: number }>('SELECT id FROM listings WHERE owner_id=$1 AND idempotency_key=$2', [userId, key]))[0];
  if (existing) return { id: existing.id, created: false };                       // повтор запроса: тот же результат, без новых лимитов и записей

  if (await registrationPending(userId)) throw new WebListingError('registration_pending', 'Сначала укажите контактный телефон');
  const phone = await contactPhoneOf(userId);
  if (!phone) throw new WebListingError('contact_required', 'Укажите контактный телефон в профиле');
  if (!samePhone(b.contact_phone, phone)) throw new WebListingError('phone_mismatch', 'Контактный номер изменился. Проверьте номер и подтвердите его снова', 'contact_phone');
  if ((await throttleHit(`web-create:${userId}`, 3_600_000)) > CREATES_PER_HOUR) throw new WebListingError('rate', 'Слишком много объявлений за час. Попробуйте позже');
  const written: string[] = [];
  let attached = false;                                                            // true — вся работа в транзакции сделана, остался только COMMIT
  // Лимит «в ожидании модерации» проверяется В ТРАНЗАКЦИИ под блокировкой пользователя: параллельные создания разных объявлений не обходят его.
  // Повтор уже созданного объявления (тот же draft_id) лимитом не блокируется — вернётся прежнее.
  const claim = async (tx: Tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727278, $1::int)', [userId % 2147483647]);
    if ((await tx.query('SELECT 1 FROM listings WHERE owner_id=$1 AND idempotency_key=$2', [userId, key])).rowCount) return true;
    const n = Number((await tx.query(`SELECT count(*)::int AS n FROM listings WHERE owner_id=$1 AND status='pending'`, [userId])).rows[0].n);
    if (n >= MAX_PENDING_PER_USER) throw new WebListingError('too_many_pending', 'Слишком много объявлений ожидают модерации');
    return true;
  };
  try {
    return await create(phone, {
      source: 'web', idempotencyKey: key, attachCount: b.photo_ids.length, claim,
      attach: async (tx, id) => { await recordTermsConsent(tx, userId); await attachStaged(tx, userId, b.draft_id, id, b.photo_ids, written); attached = true; },
    });
  } catch (e) {
    if (attached && !isDefiniteDbFailure(e)) {
      // Исход COMMIT неизвестен (обрыв/таймаут): транзакция могла зафиксироваться. Файлы НЕ удаляем — на них могут ссылаться записи photos.
      // Выясняем: если запись есть — объявление создано (успех), иначе просим повторить (тот же draft_id безопасен: повтор вернёт созданное либо создаст заново).
      try {
        const mine = written.length ? await q<{ listing_id: number }>('SELECT DISTINCT listing_id FROM photos WHERE storage_key = ANY($1::text[])', [written]) : [];
        if (mine.length) return { id: mine[0].listing_id, created: true };
      } catch { /* состояние неизвестно */ }
      throw new WebListingError('unknown', 'Не удалось подтвердить сохранение. Повторите отправку — дубль не создастся');
    }
    await removeWritten(written);                                                  // откат гарантирован: окончательные файлы этой попытки не нужны
    if (e instanceof WebListingError) throw e;
    if (e instanceof ZodError) { const i = e.issues[0]; throw new WebListingError('invalid', i?.message || 'Проверьте поля объявления', String(i?.path?.[0] ?? '')); }
    if (e instanceof UserBlockedError) throw new WebListingError('blocked', 'Аккаунт заблокирован');
    if (e instanceof PhotoLimitError) throw new WebListingError('invalid', e.message, 'photo_ids');
    if (e instanceof StagingError) {
      if (e.code === 'storage' || e.code === 'disabled') throw new WebListingError('storage', 'Хранилище фото временно недоступно. Повторите позже');
      throw new WebListingError('photos_gone', 'Фотографии устарели или уже использованы. Загрузите их заново', 'photo_ids');
    }
    if (e instanceof Error && e.message === 'Неизвестный город') throw new WebListingError('invalid', 'Неизвестный город', 'city');
    throw e;
  }
}

/** Новые фото в конец; после этого у объявления должно остаться от 1 до лимита. */
async function addSpecialPhotos(tx: Tx, userId: number, b: { draft_id: string; photo_ids: number[] }, listingId: number, written: string[]) {
  const have = Number((await tx.query('SELECT count(*)::int AS n FROM photos WHERE listing_id=$1', [listingId])).rows[0].n);
  if (have + b.photo_ids.length > photoLimit()) throw new WebListingError('invalid', `Не более ${photoLimit()} фотографий`, 'photo_ids');
  if (have + b.photo_ids.length < WEB_MIN_PHOTOS) throw new WebListingError('photos_required', 'Добавьте хотя бы одну фотографию', 'photo_ids');
  if (b.photo_ids.length) await attachStaged(tx, userId, b.draft_id, listingId, b.photo_ids, written);
}

/** Администратор: создать (target) или изменить (listingId) черновик спецтехники за арендодателя. */
export async function saveAdminSpecial(adminId: number, to: { ownerId: number } | { prospectId: number } | { listingId: number }, raw: unknown): Promise<{ id: number; created: boolean } | null> {
  if (!photoStorage()) throw new WebListingError('disabled', 'Хранилище фото не настроено');
  const b = parseSpecial(raw);
  const input = specialInput(b, '');
  delete input.contactPhone;
  const written: string[] = [];
  let attached = false;
  const attach = async (tx: Tx, id: number) => { await addSpecialPhotos(tx, adminId, b, id, written); attached = true; };
  try {
    if ('listingId' in to) {
      const ok = await updateSpecialListing(to.listingId, null, input, (tx) => attach(tx, to.listingId), { keep: b.keep_ids, adminId });
      return ok ? { id: to.listingId, created: false } : null;
    }
    return await createPreparedSpecial(adminId, to, input, `adm:${b.draft_id}`, attach);
  } catch (e) {
    if (!attached || isDefiniteDbFailure(e)) await removeWritten(written);
    if (e instanceof WebListingError) throw e;
    if (e instanceof ZodError) { const i = e.issues[0]; throw new WebListingError('invalid', i?.message || 'Проверьте поля объявления', String(i?.path?.[0] ?? '')); }
    if (e instanceof UserBlockedError) throw new WebListingError('blocked', 'Аккаунт заблокирован');
    if (e instanceof StagingError) throw new WebListingError('photos_gone', 'Фотографии устарели или уже использованы. Загрузите их заново', 'photo_ids');
    if (e instanceof Error && /^(Неизвестный город|Арендодатель не найден|В эту карточку)/.test(e.message)) throw new WebListingError('invalid', e.message);
    throw e;
  }
}
