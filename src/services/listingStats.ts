/**
 * Отчёты по listing_events. Неизвестное не выдумывается: значения, которые за период не собирались, — null («нет данных»).
 * Даты — по Алматы. scope.ownerId задаётся ТОЛЬКО сервером из сессии: арендодатель видит лишь свои объявления.
 */
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { q } from '../db.js';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(+d) && d.toISOString().slice(0, 10) === s; });
export const GROUPS = ['listing', 'owner', 'category', 'city', 'make', 'model', 'source'] as const;
export const StatsQuery = z.object({
  period: z.enum(['today', 'yesterday', '7d', '30d', 'all', 'custom']).default('7d'),
  from: DATE.optional(), to: DATE.optional(),
  section: z.enum(['taxi', 'special']).optional(),
  groupBy: z.enum(GROUPS).default('listing'),
}).refine((v) => v.period !== 'custom' || (!!v.from && !!v.to && v.from <= v.to), { message: 'Укажите даты: с и по' });
export type StatsParams = z.infer<typeof StatsQuery>;

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
export function rangeOf(p: StatsParams, today: string): { from: string | null; to: string } {
  if (p.period === 'custom') return { from: p.from!, to: p.to! };
  if (p.period === 'yesterday') return { from: addDays(today, -1), to: addDays(today, -1) };
  if (p.period === 'all') return { from: null, to: today };
  return { from: addDays(today, p.period === 'today' ? 0 : p.period === '7d' ? -6 : -29), to: today };
}

// $1 с (или NULL), $2 по, $3 раздел (или NULL), $4 владелец (или NULL = все, только для админа)
const BASE = `
  WITH ev AS (
    SELECT e.* FROM listing_events e JOIN listings l ON l.id = e.listing_id
     WHERE NOT l.is_test AND ($1::date IS NULL OR e.day >= $1::date) AND e.day <= $2::date AND ($3::text IS NULL OR e.section = $3) AND ($4::bigint IS NULL OR l.owner_id = $4)
  ), conv AS (SELECT DISTINCT listing_id, visitor_hash FROM ev WHERE type = 'contact' AND source IS NOT NULL)`;
const METRICS = `
  coalesce(bool_or(e.type = 'view' AND e.visitor_hash IS NULL), false) AS forgotten,
  count(*) FILTER (WHERE e.type='impression')::int AS impressions,
  count(*) FILTER (WHERE e.type='click')::int AS clicks,
  count(*) FILTER (WHERE e.type='view')::int AS views,
  count(DISTINCT e.visitor_hash) FILTER (WHERE e.type='view')::int AS visitors,
  count(*) FILTER (WHERE e.type='contact')::int AS contacts,
  count(*) FILTER (WHERE e.is_unique)::int AS contacts_unique,
  count(*) FILTER (WHERE e.type='contact' AND e.is_unique IS NULL)::int AS contacts_unknown,
  count(*) FILTER (WHERE e.channel='whatsapp')::int AS whatsapp,
  count(*) FILTER (WHERE e.channel='whatsapp' AND e.is_unique)::int AS whatsapp_unique,
  count(*) FILTER (WHERE e.channel='whatsapp' AND e.is_unique IS NULL)::int AS whatsapp_unknown,
  count(*) FILTER (WHERE e.channel='call')::int AS call,
  count(*) FILTER (WHERE e.channel='call' AND e.is_unique)::int AS call_unique,
  count(*) FILTER (WHERE e.channel='call' AND e.is_unique IS NULL)::int AS call_unknown,
  count(*) FILTER (WHERE e.channel='telegram')::int AS telegram,
  count(*) FILTER (WHERE e.channel='telegram' AND e.is_unique)::int AS telegram_unique,
  count(*) FILTER (WHERE e.channel='telegram' AND e.is_unique IS NULL)::int AS telegram_unknown,
  count(DISTINCT (e.listing_id, e.visitor_hash)) FILTER (WHERE e.type='view' AND e.source IS NOT NULL)::int AS conv_base,
  count(DISTINCT (e.listing_id, e.visitor_hash)) FILTER (WHERE e.type='view' AND e.source IS NOT NULL AND c.listing_id IS NOT NULL)::int AS conv_hit`;
const CONV_JOIN = 'LEFT JOIN conv c ON c.listing_id = e.listing_id AND c.visitor_hash = e.visitor_hash';

export type Metrics = {
  impressions: number | null; clicks: number | null; views: number; visitors: number | null; contacts: number; contactsUnique: number | null; contactsUnknown: number;
  whatsapp: number; whatsappUnique: number | null; call: number; callUnique: number | null; telegram: number; telegramUnique: number | null; conversion: number | null;
  whatsappUnknown: number; callUnknown: number; telegramUnknown: number;
};
const ru = (d: string) => d.split('-').reverse().join('.');
/** Пояснения к отчёту: одинаковы в кабинете, админке и Excel. */
export function notesOf(methodSince: string | null, longPeriod: boolean, forgotten: boolean): string[] {
  return [
    methodSince ? `С ${ru(methodSince)} изменён подсчёт просмотров: раньше — один раз в сутки на посетителя (в истории сохранены только последние дни до этой даты), с этой даты — каждое открытие с паузой от 10 секунд.` : null,
    longPeriod ? 'Посетитель определяется по IP-адресу и браузеру: за длительный период один человек может учитываться несколько раз.' : null,
    forgotten ? 'Идентификаторы посетителей хранятся 12 месяцев: для периодов с более старыми данными уникальные посетители и конверсия не рассчитываются.' : null,
  ].filter((x): x is string => !!x);
}
/** tracked=false: период целиком до начала сбора показов. */
function shape(r: any, tracked: boolean): Metrics {
  // уникальность неизвестна у всех кликов канала — «нет данных»; у части — число известных уникальных, это минимум
  const u = (total: number, unique: number, unknown: number) => (total > 0 && unknown === total ? null : unique);
  return {
    impressions: tracked ? r.impressions : null, clicks: tracked ? r.clicks : null,
    views: r.views, visitors: r.forgotten ? null : r.visitors, contacts: r.contacts, contactsUnique: u(r.contacts, r.contacts_unique, r.contacts_unknown), contactsUnknown: r.contacts_unknown,
    whatsapp: r.whatsapp, whatsappUnique: u(r.whatsapp, r.whatsapp_unique, r.whatsapp_unknown), call: r.call, callUnique: u(r.call, r.call_unique, r.call_unknown),
    telegram: r.telegram, telegramUnique: u(r.telegram, r.telegram_unique, r.telegram_unknown),
    whatsappUnknown: r.whatsapp_unknown, callUnknown: r.call_unknown, telegramUnknown: r.telegram_unknown,
    conversion: !r.forgotten && r.conv_base ? Math.round((r.conv_hit / r.conv_base) * 1000) / 10 : null,
  };
}

const ATTRS = 'LEFT JOIN (SELECT listing_id, make, model FROM car_attrs UNION ALL SELECT listing_id, make, model FROM special_attrs) a ON a.listing_id = l.id';
const GROUP_SQL: Record<(typeof GROUPS)[number], { key: string; label: string; join: string }> = {
  listing: { key: 'l.id', label: `'#' || l.id || ' ' || l.title`, join: '' },
  owner: { key: 'l.owner_id', label: `COALESCE(NULLIF(u.fleet_name,''), NULLIF(u.name,''), 'Без имени') || ' (#' || COALESCE(l.owner_id::text,'—') || ')'`, join: 'LEFT JOIN users u ON u.id = l.owner_id' },
  category: { key: 'k.id', label: 'k.name', join: 'JOIN categories k ON k.id = l.category_id' },
  city: { key: 'ci.id', label: 'ci.name', join: 'JOIN cities ci ON ci.id = l.city_id' },
  make: { key: 'lower(a.make)', label: `COALESCE(min(a.make), 'Не указана')`, join: ATTRS },
  model: { key: `lower(a.make || ' ' || a.model)`, label: `COALESCE(min(a.make || ' ' || a.model), 'Не указана')`, join: ATTRS },
  source: { key: 'e.source', label: `CASE e.source WHEN 'site' THEN 'Сайт' WHEN 'android' THEN 'Android' WHEN 'telegram' THEN 'Telegram' ELSE 'Источник неизвестен (история)' END`, join: '' },
};

export class FutureDateError extends Error {}

/** Отчёты строятся не более чем по два сразу; лишние ждут в короткой очереди — так память ограничена, а данные не урезаются. */
const MAX_RUNNING = 2, MAX_WAITING = 20;
let running = 0;
const waiting: (() => void)[] = [];
export class ReportsBusyError extends Error {}
export async function withReportSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) throw new ReportsBusyError();
    await new Promise<void>((r) => waiting.push(r));                       // слот передаётся напрямую, running не меняется
  } else running++;
  try { return await fn(); }
  finally { const next = waiting.shift(); if (next) next(); else running--; }
}

export async function getStats(p: StatsParams, ownerId: number | null) {
  const meta = (await q<{ today: string; since: string | null; method: string | null }>(
    `SELECT ((now() AT TIME ZONE 'Asia/Almaty')::date)::text AS today,
            (SELECT min(day)::text FROM listing_events WHERE source IS NOT NULL) AS since,
            (SELECT ((applied_at AT TIME ZONE 'Asia/Almaty')::date)::text FROM schema_migrations WHERE name = '023_listing_events.sql') AS method`))[0];
  const { from, to } = rangeOf(p, meta.today);
  if (to > meta.today || (from && from > meta.today)) throw new FutureDateError();
  const tracked = !!meta.since && to >= meta.since;
  const args = [from, to, p.section ?? null, ownerId];
  const total = shape((await q(`${BASE} SELECT ${METRICS} FROM ev e ${CONV_JOIN}`, args))[0], tracked);

  const g = GROUP_SQL[ownerId === null ? p.groupBy : 'listing'];
  // арендодателю показываются все его объявления, в том числе без событий и архивные
  const groupSql = ownerId !== null
    ? `${BASE} SELECT ${g.label} AS label, l.status::text AS status, ${METRICS}
         FROM listings l LEFT JOIN ev e ON e.listing_id = l.id ${CONV_JOIN}
        WHERE l.owner_id = $4 AND l.status <> 'draft' AND ($3::text IS NULL OR l.section = $3)
        GROUP BY l.id ORDER BY views DESC, l.id DESC`
    : `${BASE} SELECT ${g.label} AS label, ${METRICS} FROM ev e JOIN listings l ON l.id = e.listing_id ${g.join} ${CONV_JOIN}
        GROUP BY ${g.key}${g === GROUP_SQL.listing || g === GROUP_SQL.owner ? (g === GROUP_SQL.owner ? ', u.id' : '') : g === GROUP_SQL.category || g === GROUP_SQL.city ? ', 1' : ''}
        ORDER BY views DESC, contacts DESC`;
  const rows = (await q<any>(groupSql, args)).map((r) => ({ label: r.label as string, status: (r.status ?? null) as string | null, ...shape(r, tracked) }));

  const byDay = new Map((await q<any>(`${BASE} SELECT e.day::text AS day, ${METRICS} FROM ev e ${CONV_JOIN} GROUP BY e.day ORDER BY e.day`, args)).map((r) => [r.day as string, r]));
  // дни до самой первой записи пустые по определению; от этой даты ряд полный, без обрезания
  const oldest = (await q<{ d: string | null }>('SELECT min(day)::text AS d FROM listing_events'))[0].d ?? to;
  const first = from && from > oldest ? from : oldest;
  const zero: any = Object.fromEntries(['impressions', 'clicks', 'views', 'visitors', 'contacts', 'contacts_unique', 'contacts_unknown', 'whatsapp', 'whatsapp_unique', 'call', 'call_unique', 'telegram', 'telegram_unique', 'whatsapp_unknown', 'call_unknown', 'telegram_unknown', 'conv_base', 'conv_hit'].map((k) => [k, 0]));
  const days: (Metrics & { day: string })[] = [];
  for (let d = to; d >= first; d = addDays(d, -1)) days.push({ day: d, ...shape(byDay.get(d) ?? zero, !!meta.since && d >= meta.since) });

  const long = !from || Date.parse(to) - Date.parse(from) >= 30 * 864e5;
  return { from, to, trackingSince: meta.since, notes: notesOf(meta.method, long, total.visitors === null), total, rows, days };
}
export type Report = Awaited<ReturnType<typeof getStats>>;

const COLS: [keyof Metrics, string][] = [
  ['impressions', 'Показы'], ['clicks', 'Переходы'], ['views', 'Просмотры'], ['visitors', 'Уникальные посетители'],
  ['contacts', 'Клики всего'], ['contactsUnique', 'Клики уникальные'], ['contactsUnknown', 'Клики без признака уникальности'],
  ['whatsapp', 'WhatsApp всего'], ['whatsappUnique', 'WhatsApp уник.'], ['call', 'Звонок всего'], ['callUnique', 'Звонок уник.'],
  ['telegram', 'Telegram всего'], ['telegramUnique', 'Telegram уник.'], ['conversion', 'Конверсия, %'],
  ['whatsappUnknown', 'WhatsApp без признака уник.'], ['callUnknown', 'Звонок без признака уник.'], ['telegramUnknown', 'Telegram без признака уник.'],
];
/** Книга пишется построчно во временный файл (не держится в памяти). Возвращает путь и функцию удаления. */
export async function toXlsx(r: Report, groupTitle: string): Promise<{ file: string; remove: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'tr-stats-'));
  const remove = () => rm(dir, { recursive: true, force: true });
  try {
    const file = join(dir, 'report.xlsx');
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useStyles: true });
    const sheet = (name: string, first: string) => {
      const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1, xSplit: 1 }] });
      ws.columns = [{ header: first, width: 36 }, ...COLS.map(([, h]) => ({ header: h, width: 16 }))];
      ws.getRow(1).font = { bold: true };
      return ws;
    };
    const add = (ws: ExcelJS.Worksheet, name: string, m: Metrics) => ws.addRow([name, ...COLS.map(([k]) => m[k] ?? 'нет данных')]).commit();
    const sum = sheet('Итого', 'Период');
    add(sum, `${r.from ?? 'всё время'} — ${r.to}`, r.total);
    for (const text of ['', r.trackingSince ? `Показы, переходы и источники собираются с ${r.trackingSince}. История до этой даты неполная.` : 'Показы и переходы ещё не собирались.',
      ...r.notes, 'Нажатие на контакт не означает состоявшееся обращение или аренду.']) sum.addRow([text]).commit();
    sum.commit();
    const rows = sheet(groupTitle, groupTitle);
    for (const x of r.rows) add(rows, x.label, x);
    rows.commit();
    const days = sheet('По дням', 'Дата');
    for (const x of r.days) add(days, x.day, x);
    days.commit();
    await wb.commit();
    return { file, remove };
  } catch (e) { await remove(); throw e; }
}
export const GROUP_TITLE: Record<(typeof GROUPS)[number], string> = { listing: 'По объявлениям', owner: 'По арендодателям', category: 'По категориям', city: 'По городам', make: 'По маркам', model: 'По моделям', source: 'По источникам' };
