// Поиск автомобилей в боте: фильтры без состояния. Весь набор фильтров кодируется в callback_data (≤ 64 байт),
// поэтому поиск не пишет в bot_state (не может затронуть черновик объявления, калькулятор или авторизацию),
// а устаревшая кнопка просто повторяет безопасный запрос по закодированным фильтрам.
// Сам поиск — существующий searchListings (только active, без тестовых id, с учётом блокировок владельцев).
import { q } from '../db.js';
import { config } from '../config.js';
import { searchListings } from './listings.js';

export type Gearbox = 'auto' | 'manual';
export type Filters = { city?: number; make?: number; model?: number; price?: number; gb?: Gearbox };

/** Диапазоны цены за сутки, ₸. Границы не пересекаются (max включительно, следующий min = max+1). */
export const PRICE_BUCKETS: { label: string; min?: number; max?: number }[] = [
  { label: 'до 15 000 ₸', max: 15000 },
  { label: '15 000 – 20 000 ₸', min: 15001, max: 20000 },
  { label: '20 000 – 25 000 ₸', min: 20001, max: 25000 },
  { label: '25 000 – 30 000 ₸', min: 25001, max: 30000 },
  { label: 'от 30 000 ₸', min: 30001 },
];
export const GEARBOX_LABEL: Record<Gearbox, string> = { auto: 'Автомат', manual: 'Механика' };

const F_RE = /^(\d{0,6})\.(\d{0,6})\.(\d{0,7})\.(\d?)\.([am]?)$/;
export const EMPTY_F = '....';
export const F_PATTERN = '(\\d{0,6}\\.\\d{0,6}\\.\\d{0,7}\\.\\d?\\.[am]?)';

export function encodeFilters(f: Filters): string {
  return `${f.city ?? ''}.${f.make ?? ''}.${f.model ?? ''}.${f.price !== undefined ? f.price : ''}.${f.gb ? (f.gb === 'auto' ? 'a' : 'm') : ''}`;
}

/** null — строка не похожа на набор фильтров. Значения проверяются на существование отдельно (resolveFilters). */
export function decodeFilters(s: string): Filters | null {
  const m = F_RE.exec(s);
  if (!m) return null;
  const f: Filters = {};
  if (m[1]) f.city = Number(m[1]);
  if (m[2]) f.make = Number(m[2]);
  if (m[3]) f.model = Number(m[3]);
  if (m[4]) { const i = Number(m[4]); if (i >= PRICE_BUCKETS.length) return null; f.price = i; }
  if (m[5]) f.gb = m[5] === 'a' ? 'auto' : 'manual';
  if ((f.city !== undefined && f.city < 1) || (f.make !== undefined && f.make < 1) || (f.model !== undefined && f.model < 1)) return null;
  return f;
}

export type Resolved = {
  f: Filters;                       // только существующие значения
  dropped: boolean;                 // часть фильтров устарела (марка/город исчезли из справочника) и была снята
  city?: { id: number; slug: string; name: string };
  make?: { id: number; slug: string; name: string };
  model?: { id: number; name: string };
};

/** Сверка фильтров со справочниками: несуществующий город/марка/модель снимается; модель без своей марки снимается. */
export async function resolveFilters(raw: Filters): Promise<Resolved> {
  const r: Resolved = { f: { ...raw }, dropped: false };
  if (raw.city) {
    const c = (await q<{ id: number; slug: string; name: string }>('SELECT id, slug, name FROM cities WHERE id=$1', [raw.city]))[0];
    if (c) r.city = c; else { delete r.f.city; r.dropped = true; }
  }
  if (raw.make) {
    const m = (await q<{ id: number; slug: string; name_en: string }>('SELECT id, slug, name_en FROM car_makes WHERE id=$1 AND is_active', [raw.make]))[0];
    if (m) r.make = { id: m.id, slug: m.slug, name: m.name_en }; else { delete r.f.make; r.dropped = true; }
  }
  if (raw.model) {
    const d = r.make
      ? (await q<{ id: number; name_en: string }>('SELECT id, name_en FROM car_models WHERE id=$1 AND make_id=$2 AND is_active', [raw.model, r.make.id]))[0]
      : undefined;
    if (d) r.model = { id: d.id, name: d.name_en }; else { delete r.f.model; r.dropped = true; }
  }
  return r;
}

/** Запрос в существующий поиск. Не дублирует SQL: фильтры → SearchParams → searchListings. */
export async function runSearch(r: Resolved, viewerId: number | null | undefined, offset: number, limit = 1) {
  const p: Record<string, unknown> = { sort: 'new', limit, offset };
  if (r.city) p.city = r.city.slug;
  if (r.make) { p.makeId = r.make.id; p.make = r.make.name; }            // makeId + текст: находятся и объявления без привязки к справочнику
  if (r.model) { p.modelId = r.model.id; p.model = r.model.name; }
  if (r.f.price !== undefined) { const b = PRICE_BUCKETS[r.f.price]; if (b.min !== undefined) p.priceMin = b.min; if (b.max !== undefined) p.priceMax = b.max; }
  if (r.f.gb) p.gearbox = r.f.gb;
  return searchListings(p, viewerId);
}

const EX = () => config.seoExcludeListingIds;

/** Города для выбора (справочник cities); сначала те, где есть объявления. */
export async function cityOptions(): Promise<{ id: number; name: string }[]> {
  return q(`SELECT c.id, c.name FROM cities c
            ORDER BY EXISTS (SELECT 1 FROM listings l WHERE l.city_id=c.id AND l.status='active' AND NOT (l.id = ANY($1::bigint[]))) DESC, c.id`, [EX()]);
}

/** Марки справочника, по которым есть актуальные объявления; если таких нет — вся популярная часть справочника. */
export async function makeOptions(): Promise<{ id: number; name: string }[]> {
  const used = await q<{ id: number; name: string }>(
    `SELECT m.id, m.name_en AS name FROM car_makes m
     WHERE m.is_active AND EXISTS (SELECT 1 FROM car_attrs a JOIN listings l ON l.id=a.listing_id
                                   WHERE a.make_id=m.id AND l.status='active' AND NOT (l.id = ANY($1::bigint[])))
     ORDER BY m.popular DESC, m.name_en`, [EX()]);
  if (used.length) return used;
  return q(`SELECT id, name_en AS name FROM car_makes WHERE is_active ORDER BY popular DESC, name_en LIMIT 60`);
}

export async function modelOptions(makeId: number): Promise<{ id: number; name: string }[]> {
  const used = await q<{ id: number; name: string }>(
    `SELECT d.id, d.name_en AS name FROM car_models d
     WHERE d.make_id=$1 AND d.is_active AND EXISTS (SELECT 1 FROM car_attrs a JOIN listings l ON l.id=a.listing_id
                                                    WHERE a.model_id=d.id AND l.status='active' AND NOT (l.id = ANY($2::bigint[])))
     ORDER BY d.popular DESC, d.name_en`, [makeId, EX()]);
  if (used.length) return used;
  return q(`SELECT id, name_en AS name FROM car_models WHERE make_id=$1 AND is_active ORDER BY popular DESC, name_en LIMIT 60`, [makeId]);
}
