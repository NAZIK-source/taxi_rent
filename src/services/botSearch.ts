// Поиск автомобилей в боте: фильтры без состояния. Весь набор фильтров кодируется в callback_data (≤ 64 байт),
// поэтому поиск не пишет в bot_state (не может затронуть черновик объявления, калькулятор или авторизацию),
// а устаревшая кнопка просто повторяет безопасный запрос по закодированным фильтрам.
// Сам поиск — существующий searchListings (только active, без тестовых id, с учётом блокировок владельцев).
import { q } from '../db.js';
import { config } from '../config.js';
import { createHash } from 'node:crypto';
import { brandDisplay, searchListings } from './listings.js';
import { resolveMakeText, resolveModelText } from './carCatalog.js';

export type Gearbox = 'auto' | 'manual';
/**
 * Фильтры. make/model — id справочника. makeTxt/modelTxt — «текстовые» значения старых объявлений, не привязанных к справочнику:
 * в кнопке хранится короткий хэш названия (x + 8 hex), по нему название находится среди актуальных объявлений.
 * price — индекс диапазона текущей версии (в кнопке — буква a…f). legacyPrice: в кнопке был старый числовой код диапазона.
 */
export type Filters = { city?: number; make?: number; makeTxt?: string; model?: number; modelTxt?: string; price?: number; gb?: Gearbox; legacyPrice?: boolean };

/** Диапазоны цены за сутки, ₸. Границы не пересекаются (max включительно, следующий min = max+1). */
export const PRICE_BUCKETS: { label: string; min?: number; max?: number }[] = [
  { label: 'до 8 000 ₸', max: 8000 },
  { label: '8 001 – 10 000 ₸', min: 8001, max: 10000 },
  { label: '10 001 – 12 000 ₸', min: 10001, max: 12000 },
  { label: '12 001 – 15 000 ₸', min: 12001, max: 15000 },
  { label: '15 001 – 20 000 ₸', min: 15001, max: 20000 },
  { label: 'свыше 20 000 ₸', min: 20001 },
];
export const PRICE_CODES = 'abcdef';            // буква в кнопке ↔ индекс диапазона; прежние кнопки несли ЦИФРУ другого набора диапазонов
export const GEARBOX_LABEL: Record<Gearbox, string> = { auto: 'Автомат', manual: 'Механика' };

const F_RE = /^(\d{0,6})\.(\d{0,6}|x[0-9a-f]{8})\.(\d{0,7}|x[0-9a-f]{8})\.([0-9a-f]?)\.([am]?)$/;
export const EMPTY_F = '....';
export const F_PATTERN = '((?:\\d{0,6})\\.(?:\\d{0,6}|x[0-9a-f]{8})\\.(?:\\d{0,7}|x[0-9a-f]{8})\\.[0-9a-f]?\\.[am]?)';

export const textKey = (s: string) => 'x' + createHash('sha1').update(String(s).trim().toLowerCase()).digest('hex').slice(0, 8);

export function encodeFilters(f: Filters): string {
  const mk = f.make !== undefined ? String(f.make) : f.makeTxt ?? '';
  const md = f.model !== undefined ? String(f.model) : f.modelTxt ?? '';
  return `${f.city ?? ''}.${mk}.${md}.${f.price !== undefined ? PRICE_CODES[f.price] : ''}.${f.gb ? (f.gb === 'auto' ? 'a' : 'm') : ''}`;
}

/** null — строка не похожа на набор фильтров. Значения проверяются на существование отдельно (resolveFilters). */
export function decodeFilters(s: string): Filters | null {
  const m = F_RE.exec(s);
  if (!m) return null;
  const f: Filters = {};
  if (m[1]) f.city = Number(m[1]);
  if (m[2]) { if (m[2][0] === 'x') f.makeTxt = m[2]; else f.make = Number(m[2]); }
  if (m[3]) { if (m[3][0] === 'x') f.modelTxt = m[3]; else f.model = Number(m[3]); }
  if (m[4]) {
    if (/\d/.test(m[4])) f.legacyPrice = true;                          // старая кнопка: цифра означала другие диапазоны — не применяем, чтобы не показать не то
    else f.price = PRICE_CODES.indexOf(m[4]);
  }
  if (m[5]) f.gb = m[5] === 'a' ? 'auto' : 'manual';
  if ((f.city !== undefined && f.city < 1) || (f.make !== undefined && f.make < 1) || (f.model !== undefined && f.model < 1)) return null;
  return f;
}

export type Resolved = {
  f: Filters;                       // только существующие значения
  dropped: boolean;                 // часть фильтров устарела (город/марка исчезли из справочника) и была снята
  priceReset: boolean;              // кнопка со старыми диапазонами цены: цена снята
  city?: { id: number; slug: string; name: string };
  make?: { id?: number; txt?: string; name: string };
  model?: { id?: number; txt?: string; name: string };
};

const EX = () => config.seoExcludeListingIds;
const lc = (s: unknown) => String(s ?? '').trim().toLowerCase();

type LegacyRow = { make_id: number | null; make: string; model_id: number | null; model: string };
/** Различные пары (марка, модель) актуальных объявлений. viewerId — чтобы скрытые этим пользователем владельцы не влияли на варианты. */
async function activePairs(viewerId?: number | null): Promise<LegacyRow[]> {
  return q<LegacyRow>(
    `SELECT DISTINCT a.make_id, a.make, a.model_id, a.model
     FROM car_attrs a JOIN listings l ON l.id=a.listing_id
     WHERE l.status='active' AND NOT (l.id = ANY($1::bigint[])) AND NOT l.is_test
       AND ($2::bigint IS NULL OR NOT EXISTS (SELECT 1 FROM user_blocks ub WHERE ub.blocker_id=$2 AND ub.blocked_id=l.owner_id))`, [EX(), viewerId ?? null]);
}

type Opt = { id?: number; txt?: string; name: string };
const dedupe = (xs: Opt[]) => { const seen = new Set<string>(); return xs.filter((x) => { const k = x.id !== undefined ? `i${x.id}` : `t${x.txt}`; if (seen.has(k)) return false; seen.add(k); return true; }); };

/** Привязка строки объявления к марке справочника: по make_id, а у старых — по точному названию. Иное название — «текстовая» марка. */
async function makeOf(r: LegacyRow, names: Map<number, { name: string; popular: number }>): Promise<Opt & { catalogId?: number }> {
  if (r.make_id && names.has(r.make_id)) return { id: r.make_id, name: names.get(r.make_id)!.name, catalogId: r.make_id };
  const rm = await resolveMakeText(r.make);
  if (rm && lc(rm.name_en) === lc(r.make) && names.has(rm.id)) return { id: rm.id, name: rm.name_en, catalogId: rm.id };    // поиск по id найдёт и такую запись (по тексту названия)
  const name = brandDisplay(r.make);
  return { txt: textKey(r.make), name };
}

const catalogMakes = async () => new Map((await q<{ id: number; name_en: string; popular: number }>('SELECT id, name_en, popular FROM car_makes WHERE is_active')).map((m) => [m.id, { name: m.name_en, popular: m.popular }]));

/** Текстовые марки — ровно те, что предлагает makeOptions (make_id пуст, неактивен или не совпал со справочником). */
async function legacyMakes(): Promise<Map<string, string>> {
  const names = await catalogMakes();
  const out = new Map<string, string>();
  for (const row of await activePairs(null)) { const o = await makeOf(row, names); if (o.txt) out.set(o.txt, row.make); }
  return out;
}

/** Сверка фильтров со справочниками и объявлениями: несуществующее значение снимается; модель без своей марки снимается. */
export async function resolveFilters(raw: Filters): Promise<Resolved> {
  const r: Resolved = { f: { ...raw }, dropped: false, priceReset: false };
  delete r.f.legacyPrice;
  if (raw.legacyPrice) { r.priceReset = true; delete r.f.price; }
  if (raw.price !== undefined && (raw.price < 0 || raw.price >= PRICE_BUCKETS.length)) { delete r.f.price; r.priceReset = true; }
  if (raw.city) {
    const c = (await q<{ id: number; slug: string; name: string }>('SELECT id, slug, name FROM cities WHERE id=$1', [raw.city]))[0];
    if (c) r.city = c; else { delete r.f.city; r.dropped = true; }
  }
  if (raw.make) {
    const m = (await q<{ id: number; name_en: string }>('SELECT id, name_en FROM car_makes WHERE id=$1 AND is_active', [raw.make]))[0];
    if (m) r.make = { id: m.id, name: m.name_en }; else { delete r.f.make; r.dropped = true; }
  } else if (raw.makeTxt) {
    const name = (await legacyMakes()).get(raw.makeTxt);
    if (name) r.make = { txt: raw.makeTxt, name: brandDisplay(name) }; else { delete r.f.makeTxt; r.dropped = true; }
  }
  if (raw.model || raw.modelTxt) {
    let found: Opt | undefined;
    if (r.make) found = (await modelOptions(r.make, null, true)).find((o) => (raw.model ? o.id === raw.model : o.txt === raw.modelTxt));
    if (!found && raw.model && r.make?.id) {                  // модель из активного справочника без объявлений: выбор валиден, результатов будет ноль
      const cm = (await q<{ id: number; name_en: string }>('SELECT id, name_en FROM car_models WHERE id=$1 AND make_id=$2 AND is_active', [raw.model, r.make.id]))[0];
      if (cm) found = { id: cm.id, name: cm.name_en };
    }
    if (found) r.model = found; else { delete r.f.model; delete r.f.modelTxt; r.dropped = true; }
  }
  return r;
}

/** Запрос в существующий поиск. Не дублирует SQL: фильтры → SearchParams → searchListings. */
export async function runSearch(r: Resolved, viewerId: number | null | undefined, offset: number, limit = 1) {
  const p: Record<string, unknown> = { sort: 'new', limit, offset };
  if (r.city) p.city = r.city.slug;
  if (r.make) { if (r.make.id) p.makeId = r.make.id; p.make = r.make.name; }            // makeId + текст: находятся и объявления без привязки к справочнику
  if (r.model) { if (r.model.id) p.modelId = r.model.id; p.model = r.model.name; }
  if (r.f.price !== undefined) { const b = PRICE_BUCKETS[r.f.price]; if (b.min !== undefined) p.priceMin = b.min; if (b.max !== undefined) p.priceMax = b.max; }
  if (r.f.gb) p.gearbox = r.f.gb;
  return searchListings(p, viewerId);
}

/** Города для выбора (справочник cities); сначала те, где есть объявления, видимые этому пользователю. */
export async function cityOptions(viewerId?: number | null): Promise<{ id: number; name: string }[]> {
  return q(`SELECT c.id, c.name FROM cities c
            ORDER BY EXISTS (SELECT 1 FROM listings l WHERE l.city_id=c.id AND l.section='taxi' AND l.status='active' AND NOT (l.id = ANY($1::bigint[])) AND NOT l.is_test
                             AND ($2::bigint IS NULL OR NOT EXISTS (SELECT 1 FROM user_blocks ub WHERE ub.blocker_id=$2 AND ub.blocked_id=l.owner_id))) DESC, c.id`, [EX(), viewerId ?? null]);
}

/** Марки: справочные с актуальными объявлениями + «текстовые» марки старых объявлений без привязки. Если пусто — популярные из справочника. */
export async function makeOptions(viewerId?: number | null): Promise<Opt[]> {
  const names = await catalogMakes();
  const out: Opt[] = [];
  const seenTxt: Opt[] = [];
  for (const row of await activePairs(viewerId)) {
    const o = await makeOf(row, names);
    (o.id !== undefined ? out : seenTxt).push({ id: o.id, txt: o.txt, name: o.name });
  }
  const cat = dedupe(out).sort((a, b) => (names.get(b.id!)!.popular - names.get(a.id!)!.popular) || a.name.localeCompare(b.name));
  const txt = dedupe(seenTxt).sort((a, b) => a.name.localeCompare(b.name));
  const all = [...cat, ...txt];
  if (all.length) return all;
  return (await q<{ id: number; name: string }>(`SELECT id, name_en AS name FROM car_makes WHERE is_active ORDER BY popular DESC, name_en LIMIT 60`));
}

/**
 * Модели выбранной марки: справочные + «текстовые» модели старых объявлений (без model_id) этой марки.
 * any=true — без учёта скрытых владельцев (для проверки уже выбранного значения).
 */
export async function modelOptions(make: { id?: number; txt?: string }, viewerId?: number | null, any = false): Promise<Opt[]> {
  const names = await catalogMakes();
  const models = new Map((await q<{ id: number; name_en: string; popular: number }>('SELECT id, name_en, popular FROM car_models WHERE is_active' + (make.id ? ' AND make_id=$1' : ' AND false'), make.id ? [make.id] : [])).map((m) => [m.id, m]));
  const cat: Opt[] = [], txt: Opt[] = [];
  for (const row of await activePairs(any ? null : viewerId)) {
    const mo = await makeOf(row, names);
    if (make.id ? mo.id !== make.id : mo.txt !== make.txt) continue;
    if (row.model_id && models.has(row.model_id)) { cat.push({ id: row.model_id, name: models.get(row.model_id)!.name_en }); continue; }
    const rd = make.id ? await resolveModelText(make.id, row.model) : null;
    if (rd && lc(row.model).includes(lc(rd.name_en)) && models.has(rd.id)) { cat.push({ id: rd.id, name: rd.name_en }); continue; }   // поиск по ILIKE найдёт и такую запись
    txt.push({ txt: textKey(row.model), name: String(row.model).trim() });
  }
  const c = dedupe(cat).sort((a, b) => (models.get(b.id!)!.popular - models.get(a.id!)!.popular) || a.name.localeCompare(b.name));
  const t = dedupe(txt).sort((a, b) => a.name.localeCompare(b.name));
  const all = [...c, ...t];
  if (all.length || any || !make.id) return all;
  return (await q<{ id: number; name: string }>(`SELECT id, name_en AS name FROM car_models WHERE make_id=$1 AND is_active ORDER BY popular DESC, name_en LIMIT 60`, [make.id]));
}

/** Ограничитель одновременной тяжёлой работы (конвертация фото): не больше max одновременно, очередь не длиннее maxQueue, ожидание не дольше waitMs. */
export class Gate {
  private running = 0; private waiters: (() => void)[] = [];
  constructor(private max: number, private maxQueue: number, private waitMs = 4000) {}
  get load() { return { running: this.running, queued: this.waiters.length }; }
  /** Возвращает release или null (очередь полна / не дождались) — вызывающий обходится без тяжёлой операции. */
  async acquire(): Promise<(() => void) | null> {
    if (this.running < this.max) { this.running++; return this.once(); }
    if (this.waiters.length >= this.maxQueue) return null;
    return new Promise((resolve) => {
      const t = setTimeout(() => { const i = this.waiters.indexOf(go); if (i >= 0) this.waiters.splice(i, 1); resolve(null); }, this.waitMs);
      const go = () => { clearTimeout(t); this.running++; resolve(this.once()); };
      this.waiters.push(go);
    });
  }
  private once() { let done = false; return () => { if (done) return; done = true; this.running--; this.waiters.shift()?.(); }; }
}
