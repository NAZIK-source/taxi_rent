import type { Api } from 'grammy';
import { q, withTx } from '../db.js';
import { config } from '../config.js';
import { photoStorage } from './photoStorage.js';
import { inspectStored } from './photoIntegrity.js';
import { approveListing, rejectListing, blockListing, PhotosUnavailableError } from './moderation.js';
import { notifyAdmins, notifyAutoDecision } from '../bot/moderationNotice.js';

/**
 * Автоматическая модерация по программным правилам: бесплатно, без ИИ и внешних сервисов.
 *
 *   approve — объявление корректно: одобряется существующим approveListing (тот же механизм публикации и очередь канала, статус-гард pending → active
 *             исключает повторную публикацию);
 *   review  — сомнительно: остаётся pending, администратору уходит обычное уведомление с причинами;
 *   reject  — явное нарушение или нехватка данных: существующий rejectListing, владелец получает причину и может исправить и отправить заново.
 *
 * Работает единым путём для сайта, Android (он использует сайт) и Telegram-бота: все точки, где объявление становится pending, вызывают routeToModeration.
 * Режим AUTOMOD_MODE: off (по умолчанию, поведение прежнее) / shadow (только запись решений) / on.
 * Черновики (status='draft', в том числе подготовленные администратором) бот не трогает: они попадают сюда только после подтверждения владельцем.
 *
 * Подключение ИИ-модератора в будущем: registerModerator({ name, version, evaluate }). Дополнительные модераторы могут только ДОБАВИТЬ причину
 * для ручной проверки (их причины всегда понижаются до 'review'): ИИ не может ни одобрить то, что отметили правила, ни отклонить объявление в одиночку.
 */
export const RULES_VERSION = '1';
/** reject — автоотказ; review — ручная проверка; warn — предупреждение: записывается и показывается, но решение не блокирует. */
export type Severity = 'reject' | 'review' | 'warn';
export type Reason = { code: string; severity: Severity; message: string; field?: string };
export type Decision = 'approve' | 'review' | 'reject';
export type Verdict = { decision: Decision; reasons: Reason[]; moderator: string; rulesVersion: string };

export type Subject = {
  id: number; status: string; ownerId: number | null; preparedBy: number | null; title: string | null; description: string | null; fleetTerms: string | null;
  priceDay: number | null; priceWeek: number | null; priceMonth: number | null; deposit: number | null; mileageLimitKm: number | null;
  contactPhone: string | null; contactTelegram: string | null; citySlug: string | null;
  make: string | null; model: string | null; year: number | null; taxiApps: string[];
  photos: { id: number; tgFileId: string | null; storageKey: string | null; sha256: string | null; width: number | null; height: number | null; bytes: number | null }[];
  facts: { ownerVerified: boolean; makeKnown: boolean; modelKnown: boolean; recentOwnerListings: number; exactDuplicateOf: number | null; sameTextOtherOwner: number | null; photoSharedWithOtherOwner: number | null;
    openReportsOnOwner: number; unreadablePhotos: number };
};
export interface Moderator { name: string; version: string; evaluate(s: Subject): Reason[] | Promise<Reason[]> }

// ───── правила ─────
// Минимальный размер фото: ориентация не важна (длинная сторона ≥ 400, короткая ≥ 300).
const MIN_LONG = 400, MIN_SHORT = 300;
const lowRes = (w: number, h: number) => Math.max(w, h) < MIN_LONG || Math.min(w, h) < MIN_SHORT;
const LIMITS = { dayMin: 3_000, dayMax: 150_000, depositMax: 1_500_000, recentListingsNewOwnerMax: 10, yearOld: 2000 };
const LETTER = '\\p{L}';
const word = (alts: string) => new RegExp(`(?<!${LETTER})(?:${alts})`, 'iu');
// Очевидные нарушения — автоотказ.
const FORBIDDEN: { code: string; re: RegExp; message: string }[] = [
  { code: 'profanity', re: word('хуй|хуе|хуё|пизд|бляд|блят|ебан|ебат|ебал|ебут|мудак|пидор|пидар|залуп|гандон'), message: 'В тексте есть ненормативная лексика' },
  { code: 'illegal_goods', re: word('гашиш|героин|кокаин|амфетамин|мефедрон|спайс'), message: 'В тексте упомянуты запрещённые вещества' },
  { code: 'adult_services', re: word('эскорт|проституц|секс-услуг'), message: 'В тексте упомянуты запрещённые услуги' },
  { code: 'fake_documents', re: word('поддельн\\p{L}* (?:прав|документ)|купить права|права без экзамен|липов\\p{L}* (?:прав|документ)'), message: 'В тексте упомянуты поддельные документы' },
];
// Неоднозначные слова и признаки риска — ручная проверка (могут встретиться в обычном тексте).
const SUSPICIOUS: { code: string; re: RegExp; message: string }[] = [
  { code: 'ambiguous_word', re: word('наркот|закладк|оружи|пистолет|патроны|автомат калаш|казино|букмекер|ставки на спорт|интим|знакомств|сука|суки|шлюх'), message: 'В тексте есть слово, требующее проверки человеком' },
  { code: 'link_in_text', re: /https?:\/\/|www\.|\bt\.me\/|\bwa\.me\/|(?<![\p{L}\d])@[a-z0-9_]{4,}/iu, message: 'В тексте есть ссылка или @-контакт (контакты указываются в отдельном поле)' },
  { code: 'card_number', re: /(?<!\d)(?:\d[ -]?){15}\d(?!\d)/, message: 'В тексте похоже на номер банковской карты' },
  { code: 'prepayment_scam', re: word('предоплат|перевед\\p{L}* на карт|перевод на карт|скинь\\p{L}* на карт|гаранти\\p{L}* 100|без договор|оплата вперёд|оплата вперед'), message: 'В тексте есть признаки мошеннических условий (предоплата, перевод на карту, без договора)' },
  { code: 'unlicensed_driver', re: word('без прав|права не нужны|без водительск'), message: 'В тексте предлагается аренда без водительских прав' },
];

function textOf(s: Subject): string { return [s.title, s.description, s.fleetTerms].filter(Boolean).join('\n'); }

export const ruleModerator: Moderator = {
  name: 'rules', version: RULES_VERSION,
  evaluate(s) {
    const r: Reason[] = [];
    const add = (severity: Severity, code: string, message: string, field?: string) => r.push({ severity, code, message, ...(field ? { field } : {}) });
    const text = textOf(s);

    // обязательные поля
    if (!s.title || s.title.trim().length < 3) add('reject', 'no_title', 'Не заполнен заголовок объявления', 'title');
    if (!s.make) add('reject', 'no_make', 'Не указана марка', 'make');
    if (!s.model) add('reject', 'no_model', 'Не указана модель', 'model');
    if (!s.year) add('reject', 'no_year', 'Не указан год выпуска', 'year');
    else if (s.year > new Date().getFullYear() + 1) add('reject', 'bad_year', 'Год выпуска больше текущего', 'year');
    else if (s.year < LIMITS.yearOld) add('review', 'old_car', `Автомобиль старше ${LIMITS.yearOld} года: нужна ручная проверка`, 'year');
    if (s.make && !s.facts.makeKnown) add('review', 'unknown_make', 'Марки нет в справочнике', 'make');
    else if (s.model && !s.facts.modelKnown) add('review', 'unknown_model', 'Модели нет в справочнике для этой марки', 'model');

    // стоимость и условия аренды
    const { priceDay: d, priceWeek: w, priceMonth: m } = s;
    if (!d && !w && !m) add('reject', 'no_price', 'Не указана стоимость аренды', 'price');
    if (d && (d < LIMITS.dayMin || d > LIMITS.dayMax)) add('review', 'price_day_range', `Цена за сутки вне обычного диапазона (${LIMITS.dayMin}–${LIMITS.dayMax} ₸)`, 'price_day');
    if (d && w && (w < d * 3 || w > d * 8)) add('review', 'price_week_mismatch', 'Цена за неделю не согласуется с ценой за сутки', 'price_week');
    if (d && m && (m < d * 5 || m > d * 40)) add('review', 'price_month_mismatch', 'Цена за месяц не согласуется с ценой за сутки', 'price_month');
    if (w && m && m < w) add('review', 'price_month_lt_week', 'Цена за месяц ниже цены за неделю', 'price_month');
    if ((s.deposit ?? 0) > LIMITS.depositMax) add('review', 'deposit_high', 'Очень большой залог', 'deposit');
    if (s.mileageLimitKm !== null && s.mileageLimitKm < 50) add('review', 'mileage_low', 'Слишком малый лимит пробега', 'mileage_limit_km');
    if (!s.contactPhone && !s.contactTelegram) add('review', 'no_contact', 'Нет контакта для связи', 'contact');

    // фотографии
    if (!s.photos.length) add('reject', 'no_photos', 'Добавьте хотя бы одну фотографию автомобиля', 'photos');
    const dims = s.photos.map((p, i) => ({ n: i + 1, w: p.width, h: p.height })).filter((x) => x.w !== null && x.h !== null) as { n: number; w: number; h: number }[];
    const low = dims.filter((x) => lowRes(x.w, x.h));
    if (s.photos.length && low.length === s.photos.length) add('review', 'photos_all_low_res', `Все фото низкого разрешения: ${low.map((x) => `№${x.n} ${x.w}×${x.h}`).join(', ')} (нужно от ${MIN_LONG}×${MIN_SHORT})`, 'photos');
    else for (const x of low) add('warn', 'photo_low_res', `Фото №${x.n}: ${x.w}×${x.h}, низкое разрешение (нужно от ${MIN_LONG}×${MIN_SHORT})`, 'photos');
    if (s.photos.length && s.facts.unreadablePhotos >= s.photos.length) add('review', 'photos_all_unreadable', 'Ни одно фото не читается: нужна ручная проверка', 'photos');
    else if (s.facts.unreadablePhotos > 0) add('review', 'photo_unreadable', 'Часть фотографий не читается: одобрить автоматически нельзя', 'photos');
    const shas = s.photos.map((p) => p.sha256).filter(Boolean) as string[];
    if (new Set(shas).size < shas.length) add('review', 'photo_repeat', 'В объявлении повторяется одно и то же фото', 'photos');
    if (s.facts.photoSharedWithOtherOwner) add('review', 'photo_other_owner', `Такое же фото уже есть в объявлении #${s.facts.photoSharedWithOtherOwner} другого пользователя`, 'photos');

    // дубликаты
    if (s.facts.exactDuplicateOf) add('review', 'possible_duplicate', `Возможный дубль своего объявления #${s.facts.exactDuplicateOf} (у автопарка могут быть одинаковые машины)`);
    if (s.facts.sameTextOtherOwner) add('review', 'text_copy', `Текст совпадает с объявлением #${s.facts.sameTextOtherOwner} другого пользователя`, 'description');

    // содержимое и спам
    for (const f of FORBIDDEN) if (f.re.test(text)) add('reject', f.code, f.message, 'description');
    for (const f of SUSPICIOUS) if (f.re.test(text)) add('review', f.code, f.message, 'description');
    const letters = [...text.matchAll(/\p{L}/gu)].length, upper = [...text.matchAll(/\p{Lu}/gu)].length;
    if (letters >= 20 && upper / letters > 0.6) add('review', 'caps', 'Текст написан в основном заглавными буквами', 'description');
    if (/(.)\1{7,}/u.test(text) || /[!?]{4,}/.test(text)) add('review', 'repeat_chars', 'Повторяющиеся символы или много восклицательных знаков', 'description');
    if ([...text.matchAll(/\p{Extended_Pictographic}/gu)].length > 10) add('review', 'emoji', 'Слишком много эмодзи', 'description');
    if (!s.facts.ownerVerified && s.facts.recentOwnerListings > LIMITS.recentListingsNewOwnerMax) add('review', 'many_new', `Новый арендодатель: более ${LIMITS.recentListingsNewOwnerMax} объявлений за сутки`);
    if (s.facts.openReportsOnOwner > 0) add('review', 'owner_reports', 'На объявления владельца есть открытые жалобы');
    return r;
  },
};

const extra: Moderator[] = [];
/** Точка подключения ИИ-модератора. Его причины всегда понижаются до 'review' (ручная проверка), см. заголовок файла. */
export function registerModerator(m: Moderator) { extra.push(m); }
export function clearExtraModerators() { extra.length = 0; }

export async function evaluate(s: Subject): Promise<Verdict> {
  const reasons: Reason[] = [...(await ruleModerator.evaluate(s))];
  for (const m of extra) {
    try { for (const x of await m.evaluate(s)) reasons.push({ ...x, severity: 'review', code: `${m.name}:${x.code}` }); }
    catch { reasons.push({ severity: 'review', code: `${m.name}:error`, message: 'Дополнительный модератор недоступен' }); }       // сбой ИИ не блокирует и не одобряет: уходит человеку
  }
  const decision: Decision = reasons.some((x) => x.severity === 'reject') ? 'reject' : reasons.some((x) => x.severity === 'review') ? 'review' : 'approve';   // warn решение не блокирует
  return { decision, reasons, moderator: ['rules', ...extra.map((m) => m.name)].join('+'), rulesVersion: RULES_VERSION };
}

// ───── данные объявления ─────
export async function loadSubject(id: number): Promise<Subject | null> {
  const l = (await q<any>(
    `SELECT l.id, l.status::text AS status, l.owner_id, l.prepared_by, l.title, l.description, l.fleet_terms, l.price_day, l.price_week, l.price_month, l.deposit, l.mileage_limit_km,
            l.contact_phone, l.contact_telegram, l.taxi_apps, c.slug AS city_slug, a.make, a.model, a.year
       FROM listings l LEFT JOIN car_attrs a ON a.listing_id=l.id LEFT JOIN cities c ON c.id=l.city_id WHERE l.id=$1`, [id]))[0];
  if (!l) return null;
  const photos = (await q<any>('SELECT id, tg_file_id, storage_key, sha256, width, height, bytes, thumb_key, thumb_sha256, thumb_bytes FROM photos WHERE listing_id=$1 ORDER BY position, id', [id]));
  const owner = l.owner_id;
  const makeRow = l.make ? (await q<any>('SELECT id FROM car_makes WHERE lower(name_en)=lower($1) OR lower(name_ru)=lower($1) LIMIT 1', [l.make]))[0] : null;
  const modelRow = makeRow && l.model ? (await q<any>('SELECT 1 FROM car_models WHERE make_id=$1 AND (lower(name_en)=lower($2) OR lower(name_ru)=lower($2)) LIMIT 1', [makeRow.id, l.model]))[0] : null;
  const live = `('pending','active','paused','rented')`;
  const dup = owner ? (await q<any>(
    `SELECT l2.id FROM listings l2 JOIN car_attrs a2 ON a2.listing_id=l2.id
      WHERE l2.owner_id=$2 AND l2.id<>$1 AND l2.status::text IN ${live} AND a2.make=$3 AND a2.model=$4 AND a2.year IS NOT DISTINCT FROM $5 AND l2.city_id IS NOT DISTINCT FROM (SELECT city_id FROM listings WHERE id=$1)
        AND l2.price_day IS NOT DISTINCT FROM $6 AND l2.price_month IS NOT DISTINCT FROM $7 AND coalesce(l2.description,'')=coalesce($8,'') AND coalesce(l2.fleet_terms,'')=coalesce($9,'')
      ORDER BY l2.id LIMIT 1`, [id, owner, l.make, l.model, l.year, l.price_day, l.price_month, l.description, l.fleet_terms]))[0] : null;
  const textOther = l.description && l.description.length >= 40 ? (await q<any>(
    `SELECT id FROM listings WHERE owner_id IS DISTINCT FROM $2 AND id<>$1 AND status::text IN ${live} AND description=$3 ORDER BY id LIMIT 1`, [id, owner, l.description]))[0] : null;
  const shas = photos.map((p: any) => p.sha256).filter(Boolean);
  const photoOther = shas.length ? (await q<any>(
    `SELECT l2.id FROM photos p JOIN listings l2 ON l2.id=p.listing_id WHERE p.sha256 = ANY($2::text[]) AND l2.id<>$1 AND l2.owner_id IS DISTINCT FROM $3 AND l2.status::text IN ${live} ORDER BY l2.id LIMIT 1`,
    [id, shas, owner]))[0] : null;
  const recent = owner ? Number((await q<any>(`SELECT count(*)::int n FROM listings WHERE owner_id=$1 AND prepared_by IS NULL AND created_at > now() - interval '24 hours'`, [owner]))[0].n) : 0;
  const reports = owner ? Number((await q<any>(
    `SELECT count(*)::int n FROM reports r JOIN listings l2 ON l2.id=r.listing_id WHERE r.status='open' AND l2.owner_id=$1`, [owner]))[0].n) : 0;
  const verified = owner ? Number((await q<any>(`SELECT count(*)::int n FROM listings WHERE owner_id=$1 AND id<>$2 AND published_at IS NOT NULL AND status::text NOT IN ('blocked','rejected')`, [owner, id]))[0].n) > 0 : false;
  let unreadable = 0;
  const storage = photoStorage();
  for (const p of photos) if (!p.tg_file_id) { if (!storage || (await inspectStored(storage, p)).state !== 'ok') unreadable++; }
  return {
    id: Number(l.id), status: l.status, ownerId: owner === null ? null : Number(owner), preparedBy: l.prepared_by === null ? null : Number(l.prepared_by),
    title: l.title, description: l.description, fleetTerms: l.fleet_terms, priceDay: l.price_day, priceWeek: l.price_week, priceMonth: l.price_month, deposit: l.deposit,
    mileageLimitKm: l.mileage_limit_km, contactPhone: l.contact_phone, contactTelegram: l.contact_telegram, citySlug: l.city_slug, make: l.make, model: l.model, year: l.year,
    taxiApps: l.taxi_apps ?? [],
    photos: photos.map((p: any) => ({ id: Number(p.id), tgFileId: p.tg_file_id, storageKey: p.storage_key, sha256: p.sha256, width: p.width, height: p.height, bytes: p.bytes })),
    facts: { ownerVerified: verified, makeKnown: !!makeRow, modelKnown: !!modelRow, recentOwnerListings: recent, exactDuplicateOf: dup ? Number(dup.id) : null, sameTextOtherOwner: textOther ? Number(textOther.id) : null,
      photoSharedWithOtherOwner: photoOther ? Number(photoOther.id) : null, openReportsOnOwner: reports, unreadablePhotos: unreadable },
  };
}

let actorCache: number | null = null;
/** Служебный пользователь бота: создаётся один раз (без ролей и способов входа — войти под ним нельзя). */
export async function automodActorId(): Promise<number> {
  if (actorCache !== null) {
    if ((await q('SELECT 1 FROM automod_actor WHERE user_id=$1', [actorCache])).length) return actorCache;
    actorCache = null;
  }
  const id = await withTx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(7022001)');
    const r = (await tx.query('SELECT user_id FROM automod_actor')).rows[0];
    if (r) return Number(r.user_id);
    const u = (await tx.query(`INSERT INTO users (name) VALUES ('Автомодератор TaxiRent') RETURNING id`)).rows[0];
    await tx.query('INSERT INTO automod_actor (user_id) VALUES ($1)', [u.id]);
    return Number(u.id);
  });
  actorCache = id;
  return id;
}

const reasonText = (reasons: Reason[]) => reasons.filter((x) => x.severity === 'reject').map((x) => x.message).join('; ').slice(0, 480);
const record = (listingId: number, v: Verdict, mode: 'shadow' | 'on', applied: boolean) => q(
  `INSERT INTO listing_automod (listing_id, decision, mode, applied, moderator, rules_version, reasons) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
  [listingId, v.decision, mode, applied, v.moderator, v.rulesVersion, JSON.stringify(v.reasons)]);

/**
 * Единая точка после перехода объявления в pending (создание в боте и на сайте, подтверждение черновика, правка на модерацию).
 * off → как раньше: уведомить администраторов. shadow → записать решение бота и уведомить администраторов как раньше.
 * on → выполнить решение; администраторам уходит уведомление только если нужна ручная проверка.
 */
export async function routeToModeration(api: Api | undefined, listingId: number, edited = false): Promise<Decision | null> {
  const mode = config.automodMode;
  const notify = (note?: string) => (api ? notifyAdmins(api, listingId, edited, note) : Promise.resolve());
  if (mode === 'off') { await notify(); return null; }
  let s: Subject | null = null, v: Verdict | null = null;
  try { s = await loadSubject(listingId); v = s ? await evaluate(s) : null; } catch (e) { console.error('automod.evaluate', (e as any)?.name ?? 'error'); }
  if (!s || !v || s.status !== 'pending') { if (s && s.status === 'pending') await notify(); return null; }      // сбой правил или не pending: безопасный путь — человеку / ничего не делать
  const note = v.reasons.length ? `🤖 Бот-модератор (${v.decision === 'review' ? 'нужна ручная проверка' : v.decision === 'reject' ? 'предлагает отклонить' : 'одобрил бы'}):\n` + v.reasons.map((x) => `${x.severity === 'warn' ? '⚠️' : '•'} ${x.message}`).join('\n') : undefined;
  if (mode === 'shadow') { await record(listingId, v, 'shadow', false); await notify(note); return v.decision; }

  const actor = await automodActorId();
  try {
    if (v.decision === 'approve') {
      const ok = await approveListing(listingId, actor, api);
      await record(listingId, v, 'on', ok);
      if (ok && api) await notifyAutoDecision(api, listingId, 'approve', v.reasons.filter((x) => x.severity === 'warn').map((x) => x.message)).catch(() => {});
    } else if (v.decision === 'reject') {
      const ok = await rejectListing(listingId, actor, reasonText(v.reasons) || 'Объявление не прошло автоматическую проверку', api);
      await record(listingId, v, 'on', ok);
      if (ok && api) await notifyAutoDecision(api, listingId, 'reject', v.reasons.filter((x) => x.severity === 'reject').map((x) => x.message)).catch(() => {});
    } else { await record(listingId, v, 'on', false); await notify(note); }
  } catch (e) {
    if (e instanceof PhotosUnavailableError) { await record(listingId, { ...v, decision: 'review', reasons: [...v.reasons, { severity: 'review', code: 'photo_unreadable', message: 'Фото недоступны для просмотра' }] }, 'on', false); await notify(note); }
    else { console.error('automod.apply', (e as any)?.name ?? 'error'); await notify(note); }       // любой сбой → человеку, объявление остаётся pending
  }
  return v.decision;
}

// ───── отмена решения бота администратором ─────
export class OverrideError extends Error { constructor(public readonly code: 'notfound' | 'not_overridable' | 'failed', m: string) { super(m); } }

/**
 *  approve — отменить автоматический отказ: объявление возвращается на модерацию и сразу одобряется администратором (существующая публикация);
 *  revoke  — отменить автоматическое одобрение: объявление блокируется (существующая блокировка, пост из канала снимается через очередь).
 */
export async function overrideAutoDecision(listingId: number, adminId: number, action: 'approve' | 'revoke', api?: Api): Promise<{ status: string }> {
  const actor = await automodActorId();
  const row = (await q<any>(
    `SELECT a.id, a.decision, a.applied, l.status::text AS status, l.moderated_by FROM listing_automod a JOIN listings l ON l.id=a.listing_id
      WHERE a.listing_id=$1 AND a.overridden_by IS NULL AND a.mode='on' AND a.applied ORDER BY a.id DESC LIMIT 1`, [listingId]))[0];
  if (!row) throw new OverrideError('notfound', 'Нет решения бота, которое можно отменить');
  if (Number(row.moderated_by) !== actor) throw new OverrideError('not_overridable', 'Решение уже изменено вручную');
  if (action === 'approve') {
    if (row.decision !== 'reject' || row.status !== 'rejected') throw new OverrideError('not_overridable', 'Отменить можно только отказ бота');
    const moved = await withTx(async (tx) => {
      const r = (await tx.query(`UPDATE listings SET status='pending', reject_reason=NULL, updated_at=now() WHERE id=$1 AND status='rejected' AND moderated_by=$2 RETURNING id`, [listingId, actor])).rows[0];
      if (!r) return false;
      await tx.query('UPDATE listing_automod SET overridden_by=$2, overridden_at=now() WHERE id=$1', [row.id, adminId]);
      await tx.query(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,'automod.override','listing',$2,$3)`, [adminId, listingId, { action }]);
      return true;
    });
    if (!moved) throw new OverrideError('failed', 'Состояние объявления изменилось');
    const ok = await approveListing(listingId, adminId, api);        // не удалось (например, фото недоступны) — остаётся pending у администраторов
    return { status: ok ? 'active' : 'pending' };
  }
  if (row.decision !== 'approve' || !['active', 'paused', 'rented'].includes(row.status)) throw new OverrideError('not_overridable', 'Отменить можно только одобрение бота у действующего объявления');
  const ok = await blockListing(listingId, adminId, 'Одобрение бота отменено администратором');
  if (!ok) throw new OverrideError('failed', 'Состояние объявления изменилось');
  await q('UPDATE listing_automod SET overridden_by=$2, overridden_at=now() WHERE id=$1', [row.id, adminId]);
  return { status: 'blocked' };
}

export async function listAutoDecisions(decision?: string, limit = 50) {
  return q(
    `SELECT a.id, a.listing_id, a.decision, a.mode, a.applied, a.moderator, a.reasons, a.created_at, a.overridden_by, a.overridden_at, l.status::text AS status, l.title
       FROM listing_automod a JOIN listings l ON l.id=a.listing_id WHERE ($1::text IS NULL OR a.decision=$1) ORDER BY a.id DESC LIMIT $2`, [decision ?? null, Math.min(Math.max(limit, 1), 200)]);
}

/** Перепроверка правилами без каких-либо действий над объявлением: результат записывается в журнал как пробный (shadow, applied=false). */
export async function recheckListing(listingId: number): Promise<Verdict | null> {
  const s = await loadSubject(listingId);
  if (!s) return null;
  const v = await evaluate(s);
  await record(listingId, v, 'shadow', false);
  return v;
}
