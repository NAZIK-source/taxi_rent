import { q, withTx, type Tx } from '../db.js';

/** Нормализация для поиска. ДОЛЖНА совпадать со scripts/gen-car-catalog.mjs (norm): нижний регистр, ё→е, всё кроме букв/цифр → пробел. */
export const normTerm = (s: unknown): string =>
  String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-яәіңғүұқөһ0-9]+/g, ' ').trim();

export type CatalogMake = { id: number; slug: string; name_en: string; name_ru: string | null; country: string | null };
export type CatalogModel = { id: number; slug: string; make_id: number; make_slug: string; make_name: string; name_en: string; name_ru: string | null };

const MAKE_COLS = 'm.id, m.slug, m.name_en, m.name_ru, m.country';

export async function listMakes(): Promise<CatalogMake[]> {
  return q<CatalogMake>(`SELECT ${MAKE_COLS} FROM car_makes m WHERE m.is_active ORDER BY m.popular DESC, m.name_en`);
}

export async function listModels(makeSlug: string): Promise<CatalogModel[] | null> {
  const make = (await q<{ id: number }>('SELECT id FROM car_makes WHERE slug=$1 AND is_active', [makeSlug]))[0];
  if (!make) return null;
  return q<CatalogModel>(
    `SELECT d.id, d.slug, d.make_id, m.slug AS make_slug, m.name_en AS make_name, d.name_en, d.name_ru
     FROM car_models d JOIN car_makes m ON m.id=d.make_id WHERE d.make_id=$1 AND d.is_active ORDER BY d.popular DESC, d.name_en`, [make.id]);
}

const likeEsc = (v: string) => v.replace(/[\\%_]/g, (c) => '\\' + c);

export type SearchOpts = { q: string; kind?: 'make' | 'model' | 'all'; makeSlug?: string; limit?: number };

/**
 * Автодополнение по русским и английским названиям и алиасам. Порядок: точное совпадение → начало слова/строки → вхождение →
 * похожие (триграммы, опечатки). Внутри — по популярности. Пустой запрос возвращает самые популярные.
 */
export async function searchCatalog(o: SearchOpts): Promise<{ makes: CatalogMake[]; models: CatalogModel[] }> {
  const limit = Math.min(Math.max(o.limit ?? 8, 1), 20);
  const kind = o.kind ?? 'all';
  const n = normTerm(o.q).slice(0, 40);
  const out = { makes: [] as CatalogMake[], models: [] as CatalogModel[] };
  let makeId: number | null = null;
  if (o.makeSlug) {
    const m = (await q<{ id: number }>('SELECT id FROM car_makes WHERE slug=$1 AND is_active', [o.makeSlug]))[0];
    if (!m) return out;
    makeId = m.id;
  }
  if (!n) {
    if (kind !== 'model' && !makeId) out.makes = (await listMakes()).slice(0, limit);
    if (kind !== 'make' && makeId) out.models = (await q<CatalogModel>(
      `SELECT d.id, d.slug, d.make_id, m.slug AS make_slug, m.name_en AS make_name, d.name_en, d.name_ru FROM car_models d JOIN car_makes m ON m.id=d.make_id
       WHERE d.make_id=$1 AND d.is_active ORDER BY d.popular DESC, d.name_en LIMIT $2`, [makeId, limit]));
    return out;
  }
  const esc = likeEsc(n);
  const rankSql = `CASE WHEN t.term_norm = $1 THEN 0 WHEN t.term_norm LIKE $2 ESCAPE '\\' THEN 1 WHEN t.term_norm LIKE $3 ESCAPE '\\' THEN 2 WHEN t.term_norm LIKE $4 ESCAPE '\\' THEN 3 ELSE 4 END`;
  const cond = `(t.term_norm LIKE $4 ESCAPE '\\' OR (length($1) >= 3 AND t.term_norm % $1))`;
  if (kind !== 'model' && !makeId) {
    out.makes = await q<CatalogMake>(
      `SELECT ${MAKE_COLS} FROM (SELECT t.ref_id, min(${rankSql}) AS rk FROM car_search_terms t WHERE t.kind='m' AND ${cond} GROUP BY t.ref_id) h
       JOIN car_makes m ON m.id=h.ref_id AND m.is_active ORDER BY h.rk, m.popular DESC, m.name_en LIMIT $5`,
      [n, `${esc}%`, `% ${esc}%`, `%${esc}%`, limit]);
  }
  if (kind !== 'make') {
    out.models = await q<CatalogModel>(
      `SELECT d.id, d.slug, d.make_id, m.slug AS make_slug, m.name_en AS make_name, d.name_en, d.name_ru
       FROM (SELECT t.ref_id, min(${rankSql}) AS rk FROM car_search_terms t WHERE t.kind='d' AND ${cond} GROUP BY t.ref_id) h
       JOIN car_models d ON d.id=h.ref_id AND d.is_active JOIN car_makes m ON m.id=d.make_id AND m.is_active
       WHERE ($6::int IS NULL OR d.make_id=$6) ORDER BY h.rk, d.popular DESC, d.name_en LIMIT $5`,
      [n, `${esc}%`, `% ${esc}%`, `%${esc}%`, limit, makeId]);
  }
  return out;
}

type Db = { query: Tx['query'] };
const dbOf = (tx?: Tx): Db => tx ?? { query: ((t: string, p?: unknown[]) => q(t, p).then((rows) => ({ rows }))) as any };

/** Точное совпадение названия/алиаса марки. Неоднозначность (термин у нескольких марок) = не распознано. */
export async function resolveMakeText(text: string, tx?: Tx): Promise<{ id: number; name_en: string; slug: string } | null> {
  const n = normTerm(text); if (!n) return null;
  const rows = (await dbOf(tx).query(
    `SELECT DISTINCT m.id, m.name_en, m.slug FROM car_search_terms t JOIN car_makes m ON m.id=t.ref_id AND m.is_active WHERE t.kind='m' AND t.term_norm=$1`, [n])).rows;
  return rows.length === 1 ? rows[0] : null;
}

export async function resolveModelText(makeId: number, text: string, tx?: Tx): Promise<{ id: number; name_en: string } | null> {
  const n = normTerm(text); if (!n) return null;
  const rows = (await dbOf(tx).query(
    `SELECT DISTINCT d.id, d.name_en FROM car_search_terms t JOIN car_models d ON d.id=t.ref_id AND d.is_active WHERE t.kind='d' AND d.make_id=$1 AND t.term_norm=$2`, [makeId, n])).rows;
  return rows.length === 1 ? rows[0] : null;
}

export type Resolved = { makeId: number | null; modelId: number | null; make: string | null; model: string | null };

/**
 * Приводит введённые марку/модель к справочнику на сервере: клиентские id проверяются, иначе точное совпадение по тексту.
 * Не распознанное остаётся свободным текстом (совместимость), решение о нём принимает вызывающий (заявка на модерацию).
 */
export async function resolveCatalog(tx: Tx, makeText: string, modelText: string, hint?: { makeId?: number; modelId?: number }): Promise<Resolved> {
  let make: { id: number; name_en: string } | null = null;
  if (hint?.makeId) make = (await tx.query('SELECT id, name_en FROM car_makes WHERE id=$1 AND is_active', [hint.makeId])).rows[0] ?? null;
  if (!make) make = await resolveMakeText(makeText, tx);
  if (!make) return { makeId: null, modelId: null, make: null, model: null };
  let model: { id: number; name_en: string } | null = null;
  if (hint?.modelId) model = (await tx.query('SELECT id, name_en FROM car_models WHERE id=$1 AND make_id=$2 AND is_active', [hint.modelId, make.id])).rows[0] ?? null;
  if (!model) model = await resolveModelText(make.id, modelText, tx);
  return { makeId: make.id, modelId: model?.id ?? null, make: make.name_en, model: model?.name_en ?? null };
}

/** Заявка на добавление отсутствующей марки/модели (одна открытая на пару текстов; повтор не плодит дубликаты). */
export async function createCatalogRequest(tx: Tx, o: { listingId: number | null; userId: number | null; makeText: string; modelText: string; makeId: number | null }) {
  await tx.query(
    `INSERT INTO car_catalog_requests (listing_id, user_id, make_text, model_text, make_id) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (lower(make_text), lower(model_text)) WHERE status='pending' DO NOTHING`,
    [o.listingId, o.userId, o.makeText.slice(0, 60), o.modelText.slice(0, 60), o.makeId]);
}

// ---------- Модерация заявок ----------

export async function listCatalogRequests(status: 'pending' | 'approved' | 'rejected' = 'pending', limit = 50) {
  return q(
    `SELECT r.id, r.listing_id, r.user_id, r.make_text, r.model_text, r.make_id, m.name_en AS make_name, r.status, r.note, r.created_at, r.resolved_at,
            (SELECT count(*)::int FROM car_attrs a WHERE a.model_id IS NULL AND lower(a.model) = lower(r.model_text) AND lower(a.make) = lower(r.make_text)) AS listings
     FROM car_catalog_requests r LEFT JOIN car_makes m ON m.id = r.make_id WHERE r.status = $1 ORDER BY r.id LIMIT $2`, [status, Math.min(Math.max(limit, 1), 200)]);
}

const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

export type ApproveInput = { makeId?: number; makeNameEn?: string; makeNameRu?: string; modelNameEn?: string; modelNameRu?: string };

async function addTerms(tx: Tx, kind: 'm' | 'd', refId: number, names: (string | null | undefined)[]) {
  for (const t of names) {
    const n = normTerm(t); if (!n) continue;
    for (const v of new Set([n, n.replace(/ /g, '')])) await tx.query(`INSERT INTO car_search_terms (kind, ref_id, term, term_norm) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [kind, refId, t, v]);
  }
}

/** Принимает заявку: создаёт (при необходимости) марку и модель, привязывает все объявления с таким текстом. Возвращает null, если заявка уже закрыта. */
export async function approveCatalogRequest(id: number, actorId: number, inp: ApproveInput = {}): Promise<{ makeId: number; modelId: number | null; linked: number } | null> {
  return withTx(async (tx) => {
    const r = (await tx.query(`SELECT * FROM car_catalog_requests WHERE id=$1 AND status='pending' FOR UPDATE`, [id])).rows[0];
    if (!r) return null;
    const makeEn = (inp.makeNameEn ?? r.make_text).trim().slice(0, 40), modelEn = (inp.modelNameEn ?? r.model_text).trim().slice(0, 40);
    let makeId: number | null = inp.makeId ?? r.make_id ?? (await resolveMakeText(makeEn, tx))?.id ?? null;
    if (makeId && !(await tx.query('SELECT 1 FROM car_makes WHERE id=$1', [makeId])).rows[0]) throw new Error('Неизвестная марка');
    if (!makeId) {
      const slug = slugOf(makeEn); if (!slug) throw new Error('Некорректное название марки');
      const row = (await tx.query(`INSERT INTO car_makes (slug, name_en, name_ru) VALUES ($1,$2,$3) ON CONFLICT (slug) DO UPDATE SET is_active=true RETURNING id`, [slug, makeEn, inp.makeNameRu ?? null])).rows[0];
      makeId = row.id as number; await addTerms(tx, 'm', makeId, [makeEn, inp.makeNameRu, r.make_text]);
    }
    let modelId: number | null = null;
    if (modelEn) {
      const existing = (await tx.query('SELECT id FROM car_models WHERE make_id=$1 AND lower(name_en)=lower($2)', [makeId, modelEn])).rows[0];
      if (existing) modelId = existing.id;
      else {
        const mk = (await tx.query('SELECT slug FROM car_makes WHERE id=$1', [makeId])).rows[0];
        const slug = `${mk.slug}-${slugOf(modelEn) || 'model'}`;
        const row = (await tx.query(`INSERT INTO car_models (slug, make_id, name_en, name_ru) VALUES ($1,$2,$3,$4) ON CONFLICT (slug) DO UPDATE SET is_active=true RETURNING id`, [slug, makeId, modelEn, inp.modelNameRu ?? null])).rows[0];
        modelId = row.id as number;
      }
      await addTerms(tx, 'd', modelId!, [modelEn, inp.modelNameRu, r.model_text]);
    }
    // привязка всех непривязанных объявлений с совпадающим по нормализации текстом
    const cands = (await tx.query('SELECT listing_id, make, model FROM car_attrs WHERE model_id IS NULL AND (make_id IS NULL OR make_id=$1)', [makeId])).rows as { listing_id: number; make: string; model: string }[];
    const wantMakes = new Set([normTerm(r.make_text), normTerm(makeEn)]), wantModels = new Set([normTerm(r.model_text), normTerm(modelEn)]);
    let linked = 0;
    for (const c of cands) {
      if (!wantMakes.has(normTerm(c.make)) || !wantModels.has(normTerm(c.model))) continue;
      await tx.query('UPDATE car_attrs SET make_id=$2, model_id=$3 WHERE listing_id=$1', [c.listing_id, makeId, modelId]); linked++;
    }
    await tx.query(`UPDATE car_catalog_requests SET status='approved', resolved_make_id=$2, resolved_model_id=$3, resolved_at=now(), resolved_by=$4 WHERE id=$1`, [id, makeId, modelId, actorId]);
    await tx.query('INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)', [actorId, 'catalog_approve', 'catalog_request', id, { makeId, modelId, linked }]);
    return { makeId: makeId!, modelId, linked };
  });
}

export async function rejectCatalogRequest(id: number, actorId: number, note: string): Promise<boolean> {
  return withTx(async (tx) => {
    const r = (await tx.query(`UPDATE car_catalog_requests SET status='rejected', note=$2, resolved_at=now(), resolved_by=$3 WHERE id=$1 AND status='pending' RETURNING id`, [id, note.slice(0, 300), actorId])).rows[0];
    if (!r) return false;
    await tx.query('INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5)', [actorId, 'catalog_reject', 'catalog_request', id, { note }]);
    return true;
  });
}
