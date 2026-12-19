import { z, ZodError } from 'zod';
import { config } from '../config.js';
import { q } from '../db.js';
import { photoStorage } from './photoStorage.js';
import { photoLimit, PhotoLimitError } from './photoLimit.js';
import { contactPhoneOf, registrationPending } from './registration.js';
import { createCarListingEx, TAXI_APPS, UserBlockedError, NewCarListing } from './listings.js';
import { attachStaged, DRAFT_ID_RE, removeWritten, StagingError } from './photoStaging.js';
import { throttleHit } from './throttle.js';

/**
 * Создание объявления через сайт из единого аккаунта (этап B1). Telegram НЕ обязателен: контактом служит телефон аккаунта.
 * Вся запись — существующий createCarListingEx (та же валидация, справочник авто, модерация pending, идемпотентность, landlord-роль),
 * фото из загрузок сайта привязываются в той же транзакции. Владелец — только пользователь из сессии.
 */
export const WEB_MIN_PHOTOS = 1;               // решение продукта для сайта (бот разрешает «Пропустить»); меняется одной константой
export const CREATES_PER_HOUR = 10;
export const MAX_PENDING_PER_USER = 10;

export type WebListingErrorCode =
  | 'disabled' | 'invalid' | 'registration_pending' | 'contact_required' | 'blocked' | 'rate' | 'too_many_pending'
  | 'photos_required' | 'photos_gone' | 'storage';
export class WebListingError extends Error {
  constructor(public readonly code: WebListingErrorCode, message: string, public readonly field?: string) { super(message); this.name = 'WebListingError'; }
}

const int = z.number().int();
const Body = z.object({
  draft_id: z.string().regex(DRAFT_ID_RE),
  make: z.string(), model: z.string(), year: int,
  city: z.string().max(40).optional(),
  price_day: int.optional(), price_week: int.optional(), price_month: int.optional(),
  deposit: int.optional(),
  gearbox: z.enum(['auto', 'manual']).optional(),
  fuel: z.enum(['petrol', 'gas', 'hybrid', 'diesel', 'electric']).optional(),
  taxi_apps: z.array(z.enum(TAXI_APPS)).max(3).optional(),
  no_downpayment: z.boolean().optional(), buyout: z.boolean().optional(), delivery: z.boolean().optional(),
  fleet_terms: z.string().optional(), description: z.string().optional(),
  make_id: int.optional(), model_id: int.optional(),
  photo_ids: z.array(int.positive()).min(0).max(10),
}).strict();                                    // лишние поля (owner_id, status, contact_*…) не принимаются

export type WebListingResult = { id: number; created: boolean };

export async function createWebListing(userId: number, raw: unknown): Promise<WebListingResult> {
  if (!config.webListingsEnabled || !photoStorage()) throw new WebListingError('disabled', 'Создание объявлений через сайт сейчас недоступно');
  const parsed = Body.safeParse(raw);
  if (!parsed.success) { const i = parsed.error.issues[0]; throw new WebListingError('invalid', 'Проверьте поля объявления', String(i?.path?.[0] ?? '')); }
  const b = parsed.data;
  if (b.photo_ids.length < WEB_MIN_PHOTOS) throw new WebListingError('photos_required', 'Добавьте хотя бы одну фотографию', 'photo_ids');
  if (b.photo_ids.length > photoLimit({ ownerId: userId })) throw new WebListingError('invalid', `Не более ${photoLimit()} фотографий`, 'photo_ids');

  const key = `web:${b.draft_id}`;
  const existing = (await q<{ id: number }>('SELECT id FROM listings WHERE owner_id=$1 AND idempotency_key=$2', [userId, key]))[0];
  if (existing) return { id: existing.id, created: false };                       // повтор запроса: тот же результат, без новых лимитов и записей

  if (await registrationPending(userId)) throw new WebListingError('registration_pending', 'Сначала укажите контактный телефон');
  const phone = await contactPhoneOf(userId);
  if (!phone) throw new WebListingError('contact_required', 'Укажите контактный телефон в профиле');
  if ((await throttleHit(`web-create:${userId}`, 3_600_000)) > CREATES_PER_HOUR) throw new WebListingError('rate', 'Слишком много объявлений за час. Попробуйте позже');
  const pending = (await q<{ n: number }>(`SELECT count(*)::int AS n FROM listings WHERE owner_id=$1 AND status='pending'`, [userId]))[0].n;
  if (pending >= MAX_PENDING_PER_USER) throw new WebListingError('too_many_pending', 'Слишком много объявлений ожидают модерации');

  const written: string[] = [];
  try {
    return await createCarListingEx(userId, {
      make: b.make, model: b.model, year: b.year, citySlug: b.city ?? 'almaty',
      priceDay: b.price_day, priceWeek: b.price_week, priceMonth: b.price_month, deposit: b.deposit ?? 0,
      gearbox: b.gearbox, fuel: b.fuel, taxiApps: b.taxi_apps ?? [], noDownpayment: b.no_downpayment ?? false, buyout: b.buyout ?? false,
      delivery: b.delivery ?? false, fleetTerms: b.fleet_terms, description: b.description, contactPhone: phone,
      makeId: b.make_id, modelId: b.model_id,
    } as any, {
      source: 'web', idempotencyKey: key, attachCount: b.photo_ids.length,
      attach: (tx, id) => attachStaged(tx, userId, id, b.photo_ids, written),
    });
  } catch (e) {
    await removeWritten(written);                                                  // откат транзакции: окончательные файлы этой попытки не нужны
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
