import { z, ZodError } from 'zod';
import { q, withTx } from '../db.js';
import { photoLimit } from './photoLimit.js';
import { WEB_MIN_PHOTOS } from './webListing.js';
import { NewCarListing, normalizeName, TAXI_APPS } from './listings.js';
import { createCatalogRequest, resolveCatalog } from './carCatalog.js';
import { enqueueChannelSync } from './channelQueue.js';
import { attachStaged, DRAFT_ID_RE, removeWritten, StagingError } from './photoStaging.js';
import { isDefiniteDbFailure } from './photoMirror.js';
import { throttleHit } from './throttle.js';
import { UserBlockedError } from './authErrors.js';

/**
 * Редактирование своего объявления через сайт. Владелец — только пользователь из сессии; запись — одна транзакция под блокировкой строки
 * (поля, фото, история цен, очередь канала). Объявление не пересоздаётся: id, просмотры и ссылки сохраняются.
 *  • Цена, залог, пробег, условия и тип коробки/топлива — без повторной модерации.
 *  • Существенное (марка/модель/год/город, описание, условия автопарка, состав фото) — на модерацию:
 *      active → pending (скрыто до одобрения), rejected → pending (повторная отправка), pending остаётся pending;
 *      rented/paused → тоже скрывается (pending), прежний статус хранится в listing_edit_review и возвращается после одобрения.
 *  • Статус (Свободна/Занята/Пауза) этой операцией не меняется никогда, кроме описанных выше переходов в pending.
 */
export const EDITS_PER_HOUR = 30;
export type EditErrorCode = 'invalid' | 'notfound' | 'forbidden' | 'blocked' | 'rate' | 'photos_required' | 'photos_gone' | 'storage' | 'unknown';
export class EditError extends Error {
  constructor(public readonly code: EditErrorCode, message: string, public readonly field?: string) { super(message); this.name = 'EditError'; }
}

const int = z.number().int();
const Body = z.object({
  draft_id: z.string().regex(DRAFT_ID_RE),
  make: z.string(), model: z.string(), year: int,
  city: z.string().max(40).optional(),
  price_day: int.nullable().optional(), price_week: int.nullable().optional(), price_month: int.nullable().optional(),   // null = убрать этот тариф
  deposit: int.optional(),
  mileage_limit_km: int.min(1).max(5000).optional(),
  mileage_unlimited: z.boolean().optional(),
  gearbox: z.enum(['auto', 'manual']).nullable().optional(),
  fuel: z.enum(['petrol', 'gas', 'hybrid', 'diesel', 'electric']).nullable().optional(),
  taxi_apps: z.array(z.enum(TAXI_APPS)).max(3).optional(),
  no_downpayment: z.boolean().optional(), buyout: z.boolean().optional(), delivery: z.boolean().optional(),
  fleet_terms: z.string().optional(), description: z.string().optional(),
  make_id: int.optional(), model_id: int.optional(),
  photos: z.array(z.object({ id: int.positive(), new: z.boolean() }).strict()).max(10),   // итоговый порядок: первое — главное; new=true — id загрузки сайта
}).strict().superRefine((v, ctx) => {
  const limited = v.mileage_limit_km !== undefined, unlimited = v.mileage_unlimited === true;
  if (limited === unlimited) ctx.addIssue({ code: 'custom', path: [limited ? 'mileage_unlimited' : 'mileage_limit_km'], message: 'Укажите пробег: лимит в км/сутки или «без ограничений»' });
});

export type EditResult = { id: number; changed: boolean; moderation: 'none' | 'pending' };

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** opts.admin: администратор правит ПОДГОТОВЛЕННЫЙ им черновик (prepared_by не пуст, статус draft), в том числе без владельца; userId — администратор (владелец загрузок фото). */
export async function editWebListing(userId: number, listingId: number, raw: unknown, opts: { admin?: boolean } = {}): Promise<EditResult> {
  const parsed = Body.safeParse(raw);
  if (!parsed.success) { const i = parsed.error.issues[0]; throw new EditError('invalid', 'Проверьте поля объявления', String(i?.path?.[0] ?? '')); }
  const b = parsed.data;
  if (b.photos.length < WEB_MIN_PHOTOS && !opts.admin) throw new EditError('photos_required', 'Добавьте хотя бы одну фотографию', 'photo_ids');
  if (b.photos.length > photoLimit({ ownerId: userId, listingId })) throw new EditError('invalid', `Не более ${photoLimit()} фотографий`, 'photo_ids');
  if (new Set(b.photos.map((p) => `${p.new ? 'n' : 'e'}${p.id}`)).size !== b.photos.length) throw new EditError('invalid', 'Фото повторяются', 'photo_ids');
  let d: z.output<typeof NewCarListing>;
  try {
    d = NewCarListing.parse({
      make: b.make, model: b.model, year: b.year, citySlug: b.city ?? 'almaty',
      priceDay: b.price_day ?? undefined, priceWeek: b.price_week ?? undefined, priceMonth: b.price_month ?? undefined, deposit: b.deposit ?? 0,
      mileageLimitKm: b.mileage_limit_km, gearbox: b.gearbox ?? undefined, fuel: b.fuel ?? undefined, taxiApps: b.taxi_apps ?? [],
      noDownpayment: b.no_downpayment ?? false, buyout: b.buyout ?? false, delivery: b.delivery ?? false,
      fleetTerms: b.fleet_terms || undefined, description: b.description || undefined, makeId: b.make_id, modelId: b.model_id,
    });
  } catch (e) { if (e instanceof ZodError) { const i = e.issues[0]; throw new EditError('invalid', i?.message || 'Проверьте поля объявления', String(i?.path?.[0] ?? '')); } throw e; }
  if ((await throttleHit(`web-edit:${userId}`, 3_600_000)) > EDITS_PER_HOUR) throw new EditError('rate', 'Слишком много правок за час. Попробуйте позже');

  const written: string[] = [];
  let attached = false;
  const newIds = b.photos.filter((p) => p.new).map((p) => p.id);
  try {
    const out = await withTx(async (tx) => {
      const cur = (await tx.query(
        `SELECT l.id, l.status::text AS status, (SELECT er.prev_status::text FROM listing_edit_review er WHERE er.listing_id=l.id) AS prev_status, l.city_id, l.description, l.price_day, l.price_week, l.price_month, l.deposit, l.mileage_limit_km,
                l.delivery, l.taxi_apps, l.no_downpayment, l.buyout, l.fleet_terms, u.is_blocked,
                a.make, a.model, a.year, a.gearbox, a.fuel, a.make_id, a.model_id
           FROM listings l JOIN car_attrs a ON a.listing_id=l.id LEFT JOIN users u ON u.id=l.owner_id
          WHERE l.id=$1 AND (l.owner_id=$2 OR ($3::boolean AND l.prepared_by IS NOT NULL AND l.status='draft')) FOR UPDATE OF l`, [listingId, userId, opts.admin === true])).rows[0];
      if (!cur) throw new EditError('notfound', 'Объявление не найдено');
      if (cur.is_blocked) throw new UserBlockedError();
      if (['archived', 'blocked'].includes(cur.status)) throw new EditError('forbidden', 'Это объявление изменить нельзя');
      const city = (await tx.query('SELECT id FROM cities WHERE slug=$1', [d.citySlug])).rows[0];
      if (!city) throw new EditError('invalid', 'Неизвестный город', 'city');
      const cat = await resolveCatalog(tx, d.make, d.model, { makeId: d.makeId, modelId: d.modelId });
      const make = cat.make ?? normalizeName(d.make), model = cat.model ?? normalizeName(d.model);

      // фото: итоговый список = оставленные существующие + новые из загрузок; остальные удаляются
      const have = (await tx.query('SELECT id, storage_key, thumb_key FROM photos WHERE listing_id=$1 ORDER BY position, id', [listingId])).rows;
      const haveIds = new Set(have.map((r: any) => Number(r.id)));
      const kept = b.photos.filter((p) => !p.new);
      if (kept.some((p) => !haveIds.has(p.id))) throw new EditError('photos_gone', 'Список фото устарел. Обновите страницу', 'photo_ids');
      const keptSet = new Set(kept.map((p) => p.id));
      const removed = have.filter((r: any) => !keptSet.has(Number(r.id)));
      const createdIds = newIds.length ? await attachStaged(tx, userId, b.draft_id, listingId, newIds, written) : [];
      attached = true;
      const createdBy = new Map(newIds.map((sid, i) => [sid, createdIds[i]]));
      const order = b.photos.map((p) => (p.new ? createdBy.get(p.id)! : p.id));
      if (removed.length) await tx.query('DELETE FROM photos WHERE listing_id=$1 AND id = ANY($2::bigint[])', [listingId, removed.map((r: any) => Number(r.id))]);
      for (const [pos, pid] of order.entries()) await tx.query('UPDATE photos SET position=$3 WHERE id=$1 AND listing_id=$2 AND position<>$3', [pid, listingId, pos]);
      const photosChanged = removed.length > 0 || newIds.length > 0;
      const mainChanged = !photosChanged && Number(have[0]?.id) !== order[0];
      const orderChanged = !photosChanged && have.some((r: any, i: number) => Number(r.id) !== order[i]);

      const termsSame = same(cur.price_day, d.priceDay) && same(cur.price_week, d.priceWeek) && same(cur.price_month, d.priceMonth) && cur.deposit === d.deposit
        && same(cur.mileage_limit_km, d.mileageLimitKm) && cur.delivery === d.delivery && same(cur.taxi_apps, d.taxiApps) && cur.no_downpayment === d.noDownpayment
        && cur.buyout === d.buyout && same(cur.gearbox, d.gearbox) && same(cur.fuel, d.fuel);
      const pricesSame = same(cur.price_day, d.priceDay) && same(cur.price_week, d.priceWeek) && same(cur.price_month, d.priceMonth);
      const significant = photosChanged || cur.make !== make || cur.model !== model || cur.year !== d.year || cur.city_id !== city.id
        || (cur.description ?? '') !== (d.description ?? '') || (cur.fleet_terms ?? '') !== (d.fleetTerms ?? '');
      if (!significant && termsSame && !mainChanged && !orderChanged) return { changed: false, moderation: 'none' as const, removed: [] as any[] };

      // Существенная правка скрывает объявление до одобрения в любом статусе. У занятой/приостановленной машины прежний статус запоминается
      // (listing_edit_review) и возвращается после одобрения; у активной возвращается active.
      let status: string = cur.status, prev: string | null = cur.prev_status, moderation: 'none' | 'pending' = 'none';
      if (cur.status === 'draft') { status = 'draft'; moderation = 'none'; prev = null; }                               // черновик: правки без модерации, в канал не идёт
      else if (cur.status === 'rejected') { status = 'pending'; moderation = 'pending'; prev = null; }                       // отклонённое после правки уходит на модерацию заново
      else if (cur.status === 'pending') { moderation = 'pending'; }                                                     // уже на проверке: прежний статус (если был) сохраняется
      else if (significant) { status = 'pending'; moderation = 'pending'; prev = cur.status === 'rented' || cur.status === 'paused' ? cur.status : null; }
      await tx.query(
        `UPDATE listings SET city_id=$2, title=$3, description=$4, price_day=$5, price_week=$6, price_month=$7, deposit=$8, mileage_limit_km=$9, delivery=$10,
                taxi_apps=$11, no_downpayment=$12, buyout=$13, fleet_terms=$14, status=$15::text::listing_status,
                reject_reason=CASE WHEN $15::text='pending' THEN NULL ELSE reject_reason END, updated_at=now() WHERE id=$1`,
        [listingId, city.id, `${make} ${model} ${d.year}`, d.description ?? null, d.priceDay ?? null, d.priceWeek ?? null, d.priceMonth ?? null, d.deposit,
         d.mileageLimitKm ?? null, d.delivery, d.taxiApps, d.noDownpayment, d.buyout, d.fleetTerms ?? null, status]);
      if (status === 'pending' && prev) await tx.query(`INSERT INTO listing_edit_review (listing_id, prev_status) VALUES ($1,$2::text::listing_status) ON CONFLICT (listing_id) DO NOTHING`, [listingId, prev]);
      else await tx.query('DELETE FROM listing_edit_review WHERE listing_id=$1', [listingId]);
      if (removed.length) await tx.query(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,'photo_remove','listing',$2,$3)`,
        [userId, listingId, { keys: removed.flatMap((r: any) => [r.storage_key, r.thumb_key]).filter(Boolean) }]);   // следы удалённых файлов для восстановления из резервной копии
      await tx.query('UPDATE car_attrs SET make=$2, model=$3, year=$4, gearbox=$5, fuel=$6, make_id=$7, model_id=$8 WHERE listing_id=$1',
        [listingId, make, model, d.year, d.gearbox ?? null, d.fuel ?? null, cat.makeId, cat.modelId]);
      if (!cat.modelId && (cur.make !== make || cur.model !== model)) await createCatalogRequest(tx, { listingId, userId, makeText: make, modelText: model, makeId: cat.makeId });
      if (!pricesSame) await tx.query('INSERT INTO price_history (listing_id, price_day, price_week, price_month) VALUES ($1,$2,$3,$4)', [listingId, d.priceDay ?? null, d.priceWeek ?? null, d.priceMonth ?? null]);
      if (status !== 'draft') await enqueueChannelSync(listingId, tx);
      else if (opts.admin) await tx.query(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,'draft.edit','listing',$2,'{}')`, [userId, listingId]);
      // сайт, бот и канал читают одну БД; пост канала обновится/снимется очередью
      return { changed: true, moderation, removed };
    });
    // Файлы удалённых фото физически НЕ стираются: они остаются на диске для восстановления из резервной копии (ключи — в audit_log).
    return { id: listingId, changed: out.changed, moderation: out.moderation };
  } catch (e) {
    if (attached && !isDefiniteDbFailure(e) && !(e instanceof EditError) && !(e instanceof UserBlockedError) && !(e instanceof StagingError)) {
      throw new EditError('unknown', 'Не удалось подтвердить сохранение. Откройте объявление заново и проверьте данные');
    }
    if (attached || written.length) await removeWritten(written);
    if (e instanceof EditError) throw e;
    if (e instanceof UserBlockedError) throw new EditError('blocked', 'Аккаунт заблокирован');
    if (e instanceof StagingError) {
      if (e.code === 'storage' || e.code === 'disabled') throw new EditError('storage', 'Хранилище фото временно недоступно. Повторите позже');
      throw new EditError('photos_gone', 'Фотографии устарели или уже использованы. Загрузите их заново', 'photo_ids');
    }
    throw e;
  }
}

/** Данные объявления для формы редактирования (только владельцу). */
export async function getEditForm(userId: number, listingId: number, opts: { admin?: boolean } = {}) {
  const l = (await q<any>(
    `SELECT l.id, l.status::text AS status, l.title, l.description, l.price_day, l.price_week, l.price_month, l.deposit, l.mileage_limit_km, l.delivery,
            l.taxi_apps, l.no_downpayment, l.buyout, l.fleet_terms, c.slug AS city, a.make, a.model, a.year, a.gearbox, a.fuel
       FROM listings l JOIN cities c ON c.id=l.city_id JOIN car_attrs a ON a.listing_id=l.id WHERE l.id=$1 AND (l.owner_id=$2 OR ($3::boolean AND l.prepared_by IS NOT NULL AND l.status='draft'))`, [listingId, userId, opts.admin === true]))[0];
  if (!l) return null;
  const photos = (await q<{ id: number }>('SELECT id FROM photos WHERE listing_id=$1 ORDER BY position, id', [listingId])).map((p) => Number(p.id));
  return { ...l, id: Number(l.id), photos };
}
