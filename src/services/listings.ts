import { z } from 'zod';
import { q, withTx, type Tx } from '../db.js';
import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { getTelegramId, resolveTelegramUser } from './authIdentities.js';
import { recordFirstListingLandlord } from './userRoles.js';
import { UserBlockedError } from './authErrors.js';
import { enqueueChannelSync } from './channelQueue.js';
import { photoLimit, PhotoLimitError } from './photoLimit.js';
import { createCatalogRequest, resolveCatalog, resolveMakeText, resolveModelText } from './carCatalog.js';
export { FREE_PHOTO_LIMIT, photoLimit, PhotoLimitError } from './photoLimit.js';
export { UserBlockedError };

export const TAXI_APPS = ['yandex_go', 'indrive', 'other'] as const;
export const TAXI_APP_LABEL: Record<(typeof TAXI_APPS)[number], string> = {
  yandex_go: 'Yandex Go', indrive: 'inDrive', other: 'Другие',
};
/** Статусы, при которых карточка открыта по ссылке. В каталог попадает только active. */
export const PUBLIC_STATUSES = ['active', 'rented', 'paused'];

// ---------- Пользователи ----------

/** Совместимость со старым кодом: вход/регистрация по Telegram теперь идёт через AuthIdentityService (auth_identities). */
export const upsertTelegramUser = (tg: { id: number; username?: string | null; name?: string | null }, opts?: { webRegistration?: boolean }) => resolveTelegramUser(tg, opts);

/** @deprecated используйте confirmPhoneViaTelegramContact: он же создаёт подтверждённый идентификатор. */
export async function setUserPhone(userId: number, phone: string) {
  await q('UPDATE users SET phone=$2 WHERE id=$1', [userId, phone]);
}

export const getTelegramIdOfUser = (userId: number): Promise<number | null> => getTelegramId(userId);

// ---------- Нормализация ----------

/** Приводит марку/модель к единому виду: "toyota  CAMRY" → "Toyota Camry". */
export function normalizeName(s: string): string {
  return brandDisplay(s.trim().replace(/\s+/g, ' ').toLowerCase().replace(/(^|[\s-])\p{L}/gu, (m) => m.toUpperCase()));
}

/** Марки-аббревиатуры, которые пишутся заглавными. Остальные (Toyota, Hyundai, Kia…) остаются в обычном виде — принудительного UPPER нет. */
const BRAND_ACRONYMS = new Set(['byd', 'bmw', 'gac', 'gmc', 'mg', 'jac', 'faw', 'gaz', 'uaz', 'vaz', 'zaz', 'baic', 'dfsk', 'saic']);
/** Для показа: «Byd Destroyer 05» → «BYD Destroyer 05». Работает по целым словам, регистр остальных слов не трогает. */
export function brandDisplay(s: string): string {
  return String(s ?? '').replace(/(^|[\s-])([\p{L}]+)(?=$|[\s-])/gu, (m, sep: string, w: string) => (BRAND_ACRONYMS.has(w.toLowerCase()) ? sep + w.toUpperCase() : m));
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
  fleetTerms: z.string().max(500).optional(),
  delivery: z.boolean().default(false),
  description: z.string().max(2000).optional(),
  contactPhone: z.string().max(30).optional(),
  contactTelegram: z.string().max(40).optional(),
  makeId: z.number().int().positive().optional(),     // справочник: подсказка клиента, проверяется на сервере
  modelId: z.number().int().positive().optional(),
}).refine((d) => d.priceDay || d.priceWeek || d.priceMonth, { message: 'Укажите хотя бы одну цену' });
export type NewCarListingInput = z.input<typeof NewCarListing>;

export type CreateOptions = {
  source?: 'bot' | 'web';
  /** Ключ идемпотентности: повторный вызов с тем же ключом вернёт то же объявление, не создавая дубликат. */
  idempotencyKey?: string;
  /** Telegram file_id фотографий — сохраняются в той же транзакции, что и объявление. */
  photoFileIds?: string[];
  /** Выполняется ПЕРВЫМ в транзакции создания (например, «забрать» черновик бота): false → объявление не создаётся, транзакция откатывается. */
  claim?: (tx: Tx) => Promise<boolean>;
  /** Сколько фото добавит `attach` (для единой проверки лимита). */
  attachCount?: number;
  /** Выполняется в той же транзакции ПОСЛЕ вставки объявления (только при создании, не при повторе): вставка фото из загрузок сайта. Ошибка откатывает всё. */
  attach?: (tx: Tx, listingId: number) => Promise<void>;
};
export class ClaimLostError extends Error { constructor() { super('claim lost'); this.name = 'ClaimLostError'; } }

/** Новое объявление всегда попадает на модерацию (status = pending). */
export async function createCarListingEx(ownerId: number, raw: NewCarListingInput, opts: CreateOptions = {}): Promise<{ id: number; created: boolean }> {
  const d = NewCarListing.parse(raw);
  let make = normalizeName(d.make);
  let model = normalizeName(d.model);
  const key = opts.idempotencyKey ?? null;
  if ((opts.photoFileIds ?? []).length + (opts.attachCount ?? 0) > photoLimit()) throw new PhotoLimitError(photoLimit());   // серверная проверка лимита: ничего не обрезаем молча
  return withTx(async (tx) => {
    if (opts.claim && !(await opts.claim(tx))) throw new ClaimLostError();   // черновик удаляется в той же транзакции, что и создание объявления
    // FOR SHARE: параллельная блокировка пользователя дождётся конца создания (и затем снимет это объявление) либо создание увидит блокировку
    const owner = (await tx.query('SELECT is_blocked FROM users WHERE id=$1 FOR SHARE', [ownerId])).rows[0];
    if (!owner) throw new Error('Пользователь не найден');
    if (owner.is_blocked) throw new UserBlockedError();
    const city = (await tx.query('SELECT id FROM cities WHERE slug=$1', [d.citySlug])).rows[0];
    if (!city) throw new Error('Неизвестный город');
    const cat = (await tx.query(`SELECT id FROM categories WHERE slug='cars'`)).rows[0];
    // Справочник: распознанные марка/модель сохраняются в каноническом виде и со ссылками; нераспознанное остаётся текстом + заявка модератору.
    const cat2 = await resolveCatalog(tx, d.make, d.model, { makeId: d.makeId, modelId: d.modelId });
    if (cat2.make) make = cat2.make;
    if (cat2.model) model = cat2.model;
    const slug = [slugify(make), slugify(model), d.year].filter(Boolean).join('-');
    const ins = (await tx.query(
      `INSERT INTO listings (owner_id, category_id, city_id, title, description, price_day, price_week, price_month, deposit,
         mileage_limit_km, delivery, contact_phone, contact_telegram, taxi_apps, no_downpayment, buyout, fleet_terms, slug, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       ON CONFLICT (owner_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [ownerId, cat.id, city.id, `${make} ${model} ${d.year}`, d.description ?? null, d.priceDay ?? null, d.priceWeek ?? null,
       d.priceMonth ?? null, d.deposit, d.mileageLimitKm ?? null, d.delivery, d.contactPhone ?? null, d.contactTelegram ?? null,
       d.taxiApps, d.noDownpayment, d.buyout, d.fleetTerms ?? null, slug, key],
    )).rows[0];
    if (!ins) {
      // Повтор того же запроса: возвращаем уже созданное объявление.
      const existing = (await tx.query('SELECT id FROM listings WHERE owner_id=$1 AND idempotency_key=$2', [ownerId, key])).rows[0];
      return { id: existing.id as number, created: false };
    }
    const id = ins.id as number;
    await tx.query(
      `INSERT INTO car_attrs (listing_id, make, model, year, gearbox, fuel, car_class, make_id, model_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, make, model, d.year, d.gearbox ?? null, d.fuel ?? null, d.carClass ?? null, cat2.makeId, cat2.modelId],
    );
    if (!cat2.modelId) await createCatalogRequest(tx, { listingId: id, userId: ownerId, makeText: make, modelText: model, makeId: cat2.makeId });
    await tx.query('INSERT INTO price_history (listing_id, price_day, price_week, price_month) VALUES ($1,$2,$3,$4)',
      [id, d.priceDay ?? null, d.priceWeek ?? null, d.priceMonth ?? null]);
    await tx.query('INSERT INTO listing_sources (listing_id, kind) VALUES ($1,$2)', [id, opts.source ?? 'bot']);
    await recordFirstListingLandlord(tx, ownerId);   // landlord выдан вместе с объявлением в этой же транзакции
    for (const [i, fileId] of (opts.photoFileIds ?? []).entries()) {
      await tx.query('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,$3)', [id, fileId, i]);
    }
    if (opts.attach) await opts.attach(tx, id);
    return { id, created: true };
  });
}

export async function createCarListing(ownerId: number, raw: NewCarListingInput, source: 'bot' | 'web' = 'bot'): Promise<number> {
  return (await createCarListingEx(ownerId, raw, { source })).id;
}

/**
 * Добавить фото к объявлению. Лимит проверяется под блокировкой строки объявления — параллельные вызовы
 * не превысят его. Уже существующие фото не удаляются и не обрезаются (даже если их больше лимита).
 * Возвращает false, если лимит достигнут или объявления нет.
 */
export async function addPhoto(listingId: number, tgFileId: string): Promise<boolean> {
  return withTx(async (tx) => {
    const l = (await tx.query('SELECT id, owner_id FROM listings WHERE id=$1 FOR UPDATE', [listingId])).rows[0];
    if (!l) return false;
    const n = (await tx.query('SELECT count(*)::int AS n, COALESCE(max(position)+1,0)::int AS next FROM photos WHERE listing_id=$1', [listingId])).rows[0];
    if (n.n >= photoLimit({ listingId, ownerId: l.owner_id })) return false;
    await tx.query('INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,$2,$3)', [listingId, tgFileId, n.next]);
    return true;
  });
}

/**
 * Смена цены за сутки владельцем. Цена, запись в price_history и задача синхронизации с каналом — одна транзакция:
 * частичного обновления (цена изменилась, а история/пост — нет) быть не может. Возвращает объявление после изменения,
 * null — чужое/не найдено/архив/блок. changed=false — цена уже такая (ничего не пишется и в канал не отправляется).
 */
export async function changePrice(
  listingId: number, ownerId: number, priceDay: number,
  opts: { expectedPrice?: number | null; allowedStatuses?: readonly string[] } = {},
): Promise<{ changed: boolean; listing: any; stale?: boolean; forbidden?: boolean } | null> {
  if (!Number.isInteger(priceDay) || priceDay <= 0 || priceDay > 10_000_000) throw new Error('Некорректная цена');
  const changed = await withTx(async (tx) => {
    const cur = (await tx.query(
      `SELECT status::text AS status, price_day, price_week, price_month FROM listings WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [listingId, ownerId])).rows[0];
    if (!cur) return null;
    // допустимость по ТЕКУЩЕМУ статусу — под той же блокировкой, что и запись (сайт передаёт свой список; по умолчанию — всё, кроме архива и блокировки)
    if (opts.allowedStatuses ? !opts.allowedStatuses.includes(cur.status) : ['archived', 'blocked'].includes(cur.status)) return opts.allowedStatuses ? ('forbidden' as const) : null;
    if (cur.price_day === priceDay) return false;
    // сайт передаёт цену (в т.ч. null), которую видел пользователь: если за это время её сменили (например, в боте) — ничего не пишем
    if (opts.expectedPrice !== undefined && opts.expectedPrice !== cur.price_day) return 'stale' as const;
    await tx.query('UPDATE listings SET price_day=$2, updated_at=now() WHERE id=$1', [listingId, priceDay]);
    await tx.query('INSERT INTO price_history (listing_id, price_day, price_week, price_month) VALUES ($1,$2,$3,$4)', [listingId, priceDay, cur.price_week, cur.price_month]);
    await enqueueChannelSync(listingId, tx);
    return true;
  });
  if (changed === null) return null;
  if (changed === 'stale') return { changed: false, stale: true, listing: await getListing(listingId) };
  if (changed === 'forbidden') return { changed: false, forbidden: true, listing: await getListing(listingId) };
  return { changed, listing: await getListing(listingId) };
}

/** Прежний вид: true — цена установлена (или уже была такой), false — чужое/не найдено. */
export async function updatePrice(listingId: number, ownerId: number, priceDay: number): Promise<boolean> {
  return (await changePrice(listingId, ownerId, priceDay)) !== null;
}

/** Владелец может переключать только active/paused/rented. Не одобренное (pending/rejected) менять статусом нельзя. */
export const OWNER_STATUSES = ['active', 'paused', 'rented'] as const;
export type OwnerStatus = (typeof OWNER_STATUSES)[number];

/** Допустимые переходы владельца (к одному и тому же статусу «перейти» нельзя). Через pending/rejected/blocked/archived переходов нет — модерацию не обойти. */
export const OWNER_TRANSITIONS: Record<OwnerStatus, OwnerStatus[]> = {
  active: ['rented', 'paused'],
  rented: ['active', 'paused'],
  paused: ['active', 'rented'],
};

export type StatusChange = { result: 'changed' | 'same' | 'forbidden' | 'notfound' | 'stale'; listing: any | null };

/**
 * Смена статуса владельцем в одной транзакции вместе с постановкой синхронизации канала.
 * same — статус уже такой (устаревшая/повторная кнопка): ничего не пишется. forbidden — переход не разрешён (в т.ч. из pending/rejected/…).
 */
export async function changeOwnerStatus(listingId: number, ownerId: number, to: OwnerStatus, opts: { expectedFrom?: string } = {}): Promise<StatusChange> {
  if (!OWNER_STATUSES.includes(to)) return { result: 'forbidden', listing: null };
  const r = await withTx(async (tx) => {
    const cur = (await tx.query(`SELECT status FROM listings WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [listingId, ownerId])).rows[0];
    if (!cur || cur.status === 'archived') return 'notfound' as const;
    if (cur.status === to && (OWNER_STATUSES as readonly string[]).includes(cur.status)) return 'same' as const;
    if (!(OWNER_STATUSES as readonly string[]).includes(cur.status) || !OWNER_TRANSITIONS[cur.status as OwnerStatus].includes(to)) return 'forbidden' as const;
    // сайт передаёт статус, который видел пользователь: если его уже сменили (например, в боте) — решение принимается заново
    if (opts.expectedFrom !== undefined && opts.expectedFrom !== cur.status) return 'stale' as const;
    await tx.query(`UPDATE listings SET status=$2, updated_at=now() WHERE id=$1`, [listingId, to]);
    await enqueueChannelSync(listingId, tx);
    return 'changed' as const;
  });
  return { result: r, listing: r === 'notfound' ? null : await getListing(listingId) };
}

/** Прежний вид (API/тесты): true — статус установлен. Синхронизацию канала ставит сама транзакция. */
export async function setStatus(listingId: number, ownerId: number, status: OwnerStatus): Promise<boolean> {
  const r = await changeOwnerStatus(listingId, ownerId, status);
  return r.result === 'changed' || r.result === 'same';
}

/**
 * Версия карточки для оптимистичной проверки с сайта: хэш статуса, трёх цен и updated_at (с микросекундами, как текст Postgres).
 * Строка, а не число — при передаче в JS ничего не теряется. Любое изменение цены или статуса даёт новую версию.
 */
export const versionSql = (a: string) =>
  `md5(concat_ws('|', ${a}.status::text, coalesce(${a}.price_day::text,'~'), coalesce(${a}.price_week::text,'~'), coalesce(${a}.price_month::text,'~'), ${a}.updated_at::text))`;

export type ArchiveResult = 'archived' | 'same' | 'stale' | 'notfound';
/**
 * «Удаление» = архив: история цен и источников сохраняется, строка не удаляется. Всё в одной транзакции под блокировкой строки:
 * владелец → (если передана) актуальность версии → архивация → постановка синхронизации канала. Повтор уже выполненного — 'same', очередь не трогается.
 * Восстановления из архива нет.
 */
export async function archiveListingChecked(listingId: number, ownerId: number, opts: { expectedVersion?: string } = {}): Promise<ArchiveResult> {
  return withTx(async (tx) => {
    const cur = (await tx.query(`SELECT l.status::text AS status, ${versionSql('l')} AS version FROM listings l WHERE l.id=$1 AND l.owner_id=$2 FOR UPDATE OF l`, [listingId, ownerId])).rows[0];
    if (!cur) return 'notfound' as const;
    if (cur.status === 'archived') return 'same' as const;
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== cur.version) return 'stale' as const;
    await tx.query(`UPDATE listings SET status='archived', updated_at=now() WHERE id=$1`, [listingId]);
    await enqueueChannelSync(listingId, tx);
    return 'archived' as const;
  });
}
/** Прежний вид (бот): true — архивировано сейчас. */
export async function archiveListing(listingId: number, ownerId: number): Promise<boolean> {
  return (await archiveListingChecked(listingId, ownerId)) === 'archived';
}

// ---------- Чтение ----------

const SELECT_LISTING = `
  SELECT l.id, l.slug, l.title, l.description, l.price_day, l.price_week, l.price_month, l.deposit, l.mileage_limit_km,
         l.delivery, l.taxi_apps, l.no_downpayment, l.buyout, l.fleet_terms,
         l.contact_phone, l.contact_telegram, l.status, EXISTS(SELECT 1 FROM listing_edit_review er WHERE er.listing_id=l.id) AS needs_review, l.reject_reason, l.views, l.created_at, l.updated_at, l.published_at, l.owner_id,
         COALESCE(u.fleet_name, NULLIF(split_part(u.name, ' ', 1), '')) AS owner_name,
         c.slug AS city_slug, c.name AS city,
         a.make, a.model, a.year, a.gearbox, a.fuel, a.car_class,
         COALESCE((SELECT json_agg(p.id ORDER BY p.position) FROM photos p WHERE p.listing_id=l.id), '[]') AS photo_ids,
         (SELECT json_build_object('id', b.id, 'title', b.title, 'address', b.address_text, 'lat', b.lat, 'lng', b.lng, 'company_slug', co.slug, 'company_name', co.name)
            FROM company_branches b JOIN companies co ON co.id=b.company_id
            WHERE b.id=l.branch_id AND b.status='active' AND co.status='active') AS pickup
  FROM listings l
  JOIN users u ON u.id=l.owner_id
  JOIN cities c ON c.id=l.city_id
  JOIN car_attrs a ON a.listing_id=l.id`;

export async function getListing(id: number) {
  return (await q(`${SELECT_LISTING} WHERE l.id=$1`, [id]))[0] ?? null;
}

export const SearchParams = z.object({
  city: z.string().optional(),
  make: z.string().optional(),
  model: z.string().optional(),
  makeId: z.coerce.number().int().positive().optional(),       // справочник; текстовые make/model работают как раньше
  modelId: z.coerce.number().int().positive().optional(),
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

const likeEscape = (v: string) => v.replace(/[\\%_]/g, (c) => '\\' + c);

/** Общий разбор фильтров каталога: список и карта используют одни и те же условия. */
async function buildSearch(raw: unknown) {
  const p = SearchParams.parse(raw);
  const where: string[] = [`l.status='active'`];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };

  if (p.city) add('c.slug = ?', p.city);
  // Марка/модель: справочный id ИЛИ прежнее текстовое совпадение (старые объявления без привязки находятся как раньше).
  let mk: number | null = p.makeId ?? null;
  if (p.make) {
    const rm = await resolveMakeText(p.make);
    if (!mk) mk = rm?.id ?? null;
    if (mk) { args.push(mk, p.make, rm?.name_en ?? p.make); where.push(`(a.make_id = $${args.length - 2} OR lower(a.make) = lower($${args.length - 1}) OR lower(a.make) = lower($${args.length}))`); }
    else add('lower(a.make) = lower(?)', p.make);
  } else if (mk) add('a.make_id = ?', mk);
  let md: number | null = p.modelId ?? null;
  if (p.model) {
    if (!md && mk) md = (await resolveModelText(mk, p.model))?.id ?? null;
    if (md) { args.push(md, `%${likeEscape(p.model)}%`); where.push(`(a.model_id = $${args.length - 1} OR a.model ILIKE $${args.length} ESCAPE '\\')`); }
    else add(`a.model ILIKE ? ESCAPE '\\'`, `%${likeEscape(p.model)}%`);
  } else if (md) add('a.model_id = ?', md);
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
  return { p, where, args, add };
}

export async function searchListings(raw: unknown) {
  const { p, where, args } = await buildSearch(raw);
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

const Bbox = z.string().regex(/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/);
export const MAP_LIMIT = 300;

/** Карта: те же фильтры, что в каталоге, только объявления с публичной точкой выдачи компании. bbox=west,south,east,north. Координаты частных лиц не существуют. */
export async function searchMap(raw: unknown) {
  const { where, args, add } = await buildSearch(raw);
  const o = z.object({ bbox: Bbox.optional() }).parse(raw);
  where.push(`b.status='active' AND co.status='active'`);
  if (o.bbox) {
    const [w, s, e, n] = o.bbox.split(',').map(Number);
    args.push(w, s, e, n);
    const k = args.length;
    where.push(`b.lng BETWEEN $${k - 3} AND $${k - 1} AND b.lat BETWEEN $${k - 2} AND $${k}`);
  }
  void add;
  const items = await q(
    `SELECT l.id, l.slug, l.title, l.price_day, l.price_week, l.price_month, a.make, a.model, a.year,
            b.id AS branch_id, b.title AS branch_title, b.address_text AS address, b.lat, b.lng, co.slug AS company_slug, co.name AS company_name,
            (SELECT p.id FROM photos p WHERE p.listing_id=l.id ORDER BY p.position LIMIT 1) AS photo_id
     FROM listings l JOIN cities c ON c.id=l.city_id JOIN car_attrs a ON a.listing_id=l.id
     JOIN company_branches b ON b.id=l.branch_id JOIN companies co ON co.id=b.company_id
     WHERE ${where.join(' AND ')} ORDER BY l.price_day ASC NULLS LAST, l.id LIMIT ${MAP_LIMIT}`, args);
  return { items: items.map((x: any) => ({ ...x, make: brandDisplay(x.make), title: brandDisplay(x.title) })), truncated: items.length === MAP_LIMIT };
}

export async function listActiveByOwner(ownerId: number, limit = 30) {
  return q(`${SELECT_LISTING} WHERE l.owner_id=$1 AND l.status='active' ORDER BY l.published_at DESC NULLS LAST, l.id DESC LIMIT $2`, [ownerId, limit]);
}

export async function listByOwner(ownerId: number) {
  return q(`${SELECT_LISTING} WHERE l.owner_id=$1 AND l.status<>'archived' ORDER BY l.updated_at DESC`, [ownerId]);
}

/** Страница собственных объявлений владельца (без архивных). Явные limit/offset: у владельца с большим числом объявлений ответ не растёт без границ. */
export const OWNER_FILTERS = ['all', 'active', 'rented', 'paused', 'pending', 'rejected', 'archived'] as const;
export type OwnerFilter = (typeof OWNER_FILTERS)[number];
const FILTER_SQL: Record<OwnerFilter, string> = {
  all: `l.status <> 'archived'`, active: `l.status = 'active'`, rented: `l.status = 'rented'`, paused: `l.status = 'paused'`,
  pending: `l.status = 'pending'`, rejected: `l.status = 'rejected'`, archived: `l.status = 'archived'`,
};

/** Счётчики по ВСЕМ объявлениям владельца (а не по загруженной странице). all — текущие, без архива. */
export async function ownerCounts(ownerId: number): Promise<Record<OwnerFilter, number>> {
  const rows = await q<{ status: string; n: number }>(`SELECT status::text AS status, count(*)::int AS n FROM listings WHERE owner_id=$1 GROUP BY status`, [ownerId]);
  const c: Record<OwnerFilter, number> = { all: 0, active: 0, rented: 0, paused: 0, pending: 0, rejected: 0, archived: 0 };
  for (const r of rows) {
    if (r.status !== 'archived') c.all += r.n;
    if (r.status in c) c[r.status as OwnerFilter] += r.n;
  }
  return c;
}

export async function listOwnerPage(ownerId: number, limit: number, offset: number, filter: OwnerFilter = 'all') {
  const where = FILTER_SQL[filter] ?? FILTER_SQL.all;
  const total = (await q<{ n: number }>(`SELECT count(*)::int n FROM listings l WHERE l.owner_id=$1 AND ${where}`, [ownerId]))[0].n;
  const items = await q(
    `SELECT s.*, ${versionSql('s')} AS version, cp.message_id AS channel_message_id FROM (${SELECT_LISTING} WHERE l.owner_id=$1 AND ${where}) s
     LEFT JOIN channel_posts cp ON cp.listing_id=s.id
     ORDER BY s.updated_at DESC, s.id DESC LIMIT $2 OFFSET $3`, [ownerId, limit, offset]);
  return { total, items };
}

/** Одно своё объявление (для ответа после действия на сайте); чужое/несуществующее — null. */
export async function getOwnListing(listingId: number, ownerId: number) {
  return (await q(
    `SELECT s.*, ${versionSql('s')} AS version, cp.message_id AS channel_message_id FROM (${SELECT_LISTING} WHERE l.id=$1 AND l.owner_id=$2) s
     LEFT JOIN channel_posts cp ON cp.listing_id=s.id`, [listingId, ownerId]))[0] ?? null;
}

/** Фото своего объявления — в любом статусе (в отличие от getPhoto, которое отдаёт только опубликованные). */
export async function getOwnPhoto(photoId: number, ownerId: number) {
  return (await q<{ tg_file_id: string | null; storage_key: string | null; thumb_key: string | null; sha256: string | null; bytes: number | null; thumb_sha256: string | null; thumb_bytes: number | null }>(
    `SELECT p.tg_file_id, p.storage_key, p.thumb_key, p.sha256, p.bytes, p.thumb_sha256, p.thumb_bytes FROM photos p JOIN listings l ON l.id=p.listing_id WHERE p.id=$1 AND l.owner_id=$2`, [photoId, ownerId]))[0] ?? null;
}

export async function getMeta() {
  const [cities, makes] = await Promise.all([
    q('SELECT slug, name FROM cities ORDER BY id'),
    q(`SELECT min(a.make) AS make, count(*)::int AS n FROM car_attrs a JOIN listings l ON l.id=a.listing_id WHERE l.status='active' GROUP BY lower(a.make) ORDER BY n DESC, min(a.make)`),
  ]);
  return { cities, makes: makes.map((m: any) => ({ ...m, make: brandDisplay(m.make) })), taxiApps: TAXI_APPS.map((id) => ({ id, name: TAXI_APP_LABEL[id] })) };
}

/** Фото отдаётся публично только если объявление опубликовано. Для админки — any=true. */
export async function getPhoto(photoId: number, any = false) {
  return (await q<{ tg_file_id: string | null; storage_key: string | null; thumb_key: string | null; sha256: string | null; bytes: number | null; thumb_sha256: string | null; thumb_bytes: number | null }>(
    `SELECT p.tg_file_id, p.storage_key, p.thumb_key, p.sha256, p.bytes, p.thumb_sha256, p.thumb_bytes FROM photos p JOIN listings l ON l.id=p.listing_id
     WHERE p.id=$1 AND ($2::boolean OR l.status = ANY($3))`, [photoId, any, PUBLIC_STATUSES]))[0] ?? null;
}

// ---------- Публичное представление (без контактов и внутренних полей) ----------

/**
 * Публичный API не отдаёт телефон и username владельца: только признаки, какие способы связи доступны.
 * Сами контакты выдаёт getContactLink — с лимитами и записью в статистику.
 */
export function toPublic(l: any) {
  const { owner_id: _o, reject_reason: _r, contact_phone, contact_telegram, moderated_by: _m, ...pub } = l;
  // Контакты доступны только у active. У rented/paused флаги false: кнопок связи нет ни на сайте, ни в API (и сервер их всё равно не выдаст).
  const t = pub.status === 'active' ? contactTargets(contact_phone, contact_telegram) : { phone: null, tg: null };
  return { ...pub, make: brandDisplay(pub.make), title: brandDisplay(pub.title), contacts: { call: !!t.phone, whatsapp: !!t.phone, telegram: !!t.tg } };
}

/** Пригодные для перехода контакты: телефон — 10–15 цифр, Telegram — username 5–32 символа [A-Za-z0-9_]. Всё остальное считается «нет». */
export function contactTargets(phone: string | null | undefined, telegram: string | null | undefined): { phone: string | null; tg: string | null } {
  const digits = String(phone ?? '').replace(/\D/g, '');
  const tg = String(telegram ?? '').trim().replace(/^@/, '');
  return { phone: /^[0-9]{10,15}$/.test(digits) ? digits : null, tg: /^[A-Za-z0-9_]{5,32}$/.test(tg) ? tg : null };
}

const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|telegram|curl|wget|python|headless/i;

/** Уникальный просмотр: один зритель (IP+User-Agent) — один раз в сутки на объявление; боты не считаются. */
export async function recordView(listingId: number, ip: string, userAgent: string): Promise<boolean> {
  if (!userAgent || BOT_UA.test(userAgent)) return false;
  const viewer = createHash('sha256').update(`${ip}|${userAgent}|${config.viewSalt}`).digest('hex').slice(0, 32);
  const ins = await q(
    `INSERT INTO listing_views (listing_id, viewer_hash)
     SELECT id, $2 FROM listings WHERE id=$1 AND status = ANY($3)
     ON CONFLICT DO NOTHING RETURNING 1`, [listingId, viewer, PUBLIC_STATUSES]);
  if (!ins[0]) return false;
  await q('UPDATE listings SET views=views+1 WHERE id=$1', [listingId]);
  return true;
}

export const ContactRequest = z.object({
  kind: z.enum(['whatsapp', 'telegram', 'call']),
  visitId: z.string().uuid().optional(),
});

/** Выдаёт ссылку для связи и фиксирует обращение. Контакты отдаются только по явному запросу и только по активным объявлениям. */
export async function getContactLink(listingId: number, raw: unknown): Promise<{ kind: string; url: string } | null> {
  const r = ContactRequest.parse(raw);
  const l = (await q<{ contact_phone: string | null; contact_telegram: string | null }>(
    `SELECT contact_phone, contact_telegram FROM listings WHERE id=$1 AND status='active'`, [listingId]))[0];
  if (!l) return null;
  const { phone: digits, tg } = contactTargets(l.contact_phone, l.contact_telegram);
  const url = r.kind === 'call' && digits ? `tel:+${digits}`
    : r.kind === 'whatsapp' && digits ? `https://wa.me/${digits}`
    : r.kind === 'telegram' && tg ? `https://t.me/${tg}` : null;
  if (!url) return null;
  // visit_id сохраняем, только если такой визит существует: чужой/устаревший UUID не должен ломать выдачу контакта (FK → 500).
  await q('INSERT INTO contact_events (listing_id, kind, visit_id) VALUES ($1,$2,(SELECT id FROM visits WHERE id=$3::uuid))', [listingId, r.kind, r.visitId ?? null]);
  return { kind: r.kind, url };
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
