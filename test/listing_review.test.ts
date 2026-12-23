import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { changeOwnerStatus, createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { contactKeyboard } from '../src/services/channel.js';
import ExcelJS from 'exceljs';
import { FutureDateError, getStats, StatsQuery, toXlsx, withReportSlot } from '../src/services/listingStats.js';
import { createSession } from '../src/services/sessions.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const app = buildServer();
let owner: any, id: number;
const UA = 'Mozilla/5.0 (Linux; Android 14) Chrome/130.0 Mobile';
const go = (path: string, ua = UA, method: 'GET' | 'HEAD' = 'GET') => app.inject({ method, url: path, headers: { 'user-agent': ua } });
const count = async (sql: string) => (await q<{ n: number }>(sql))[0].n;

before(async () => {
  await resetDb();
  owner = await upsertTelegramUser({ id: 930001, username: 'rv', name: 'R' });
  id = await createCarListing(owner.id, car({}) as any);
  await approveListing(id, (await makeAdmin()).user.id);
  await q(`UPDATE listings SET contact_phone='+77010000009', contact_telegram='rv_owner' WHERE id=$1`, [id]);
});
after(async () => { await app.close(); await pool.end(); });

test('кнопки канала: по флагу ведут через /api/go, без флага — прямые', () => {
  const l = { id, status: 'active', contact_phone: '+77010000009', contact_telegram: 'rv_owner', slug: 'x' };
  const urls = () => (contactKeyboard(l)!.inline_keyboard as any[]).flat().map((b) => b.url);
  assert.deepEqual(urls().slice(0, 2), ['https://t.me/rv_owner', 'https://wa.me/77010000009']);
  config.channelTrackedLinks = true;
  try { assert.deepEqual(urls().slice(0, 2), [`${config.siteUrl}/api/go/${id}/telegram`, `${config.siteUrl}/api/go/${id}/whatsapp`]); }
  finally { config.channelTrackedLinks = false; }
});

test('/api/go: перенаправляет и считает один раз, источник telegram', async () => {
  for (const [kind, url] of [['whatsapp', 'https://wa.me/77010000009'], ['telegram', 'https://t.me/rv_owner']]) {
    const r = await go(`/api/go/${id}/${kind}`);
    assert.equal(r.statusCode, 302); assert.equal(r.headers.location, url);
  }
  await go(`/api/go/${id}/whatsapp`);                                   // двойное нажатие
  assert.equal(await count(`SELECT count(*)::int n FROM listing_events WHERE type='contact' AND source='telegram'`), 2);
});

test('/api/go: боты, HEAD, чужие значения и сданное авто контакт не получают и не считаются', async () => {
  const before = await count('SELECT count(*)::int n FROM contact_events');
  const card = `${config.siteUrl}/car/?id=${id}&src=tg`;
  assert.equal((await go(`/api/go/${id}/whatsapp`, 'TelegramBot (like TwitterBot)')).headers.location, card);
  assert.equal((await go(`/api/go/${id}/whatsapp`, UA, 'HEAD')).headers.location, card);
  assert.equal((await go(`/api/go/${id}/call`)).headers.location, `${config.siteUrl}/cars/?src=tg`);
  await changeOwnerStatus(id, owner.id, 'rented');
  assert.equal((await go(`/api/go/${id}/whatsapp`)).headers.location, card);
  await changeOwnerStatus(id, owner.id, 'active');
  assert.equal(await count('SELECT count(*)::int n FROM contact_events'), before);
});

test('отчёт не обрезается: больше 1000 объявлений и 400 дней', async () => {
  await q(`INSERT INTO listings (owner_id, category_id, city_id, title, status, price_day)
           SELECT $1, category_id, city_id, 't'||g, 'active', 1000 FROM listings, generate_series(1,1005) g WHERE listings.id=$2`, [owner.id, id]);
  await q(`INSERT INTO listing_events (listing_id, owner_id, type, visitor_hash, source, day)
           SELECT l.id, l.owner_id, 'view', 'v', 'site', date '2025-01-01' FROM listings l WHERE l.title LIKE 't%'`);
  const own = await getStats(StatsQuery.parse({ period: 'all' }), owner.id);
  assert.equal(own.rows.length, 1006);
  assert.equal(own.days.at(-1)!.day, '2025-01-01');
  assert.ok(own.days.length > 700);
  assert.equal(own.days.reduce((n, d) => n + d.views, 0), own.total.views);
  assert.equal((await getStats(StatsQuery.parse({ period: 'all' }), null)).rows.length, 1006);
  const old = await getStats(StatsQuery.parse({ period: 'custom', from: '0001-01-01', to: '2025-01-02' }), owner.id);
  assert.equal(old.days.length, 2);                                     // пустые века не разворачиваются
});

test('уникальные по каналу без исторических данных — «нет данных», а не ноль', async () => {
  await q(`INSERT INTO listing_events (listing_id, owner_id, type, channel, day) VALUES ($1,$2,'contact','call','2026-01-05')`, [id, owner.id]);
  const t = (await getStats(StatsQuery.parse({ period: 'all' }), owner.id)).total;
  assert.equal(t.callUnique, null); assert.equal(t.callUnknown, 1);
  assert.equal(t.whatsappUnique, 1);
  assert.equal(t.contactsUnique, 2);
});

test('даты в будущем отклоняются; сегодня — нет', async () => {
  const today = (await q<{ d: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Almaty')::date)::text d`))[0].d;
  await assert.rejects(getStats(StatsQuery.parse({ period: 'custom', from: today, to: '2999-01-01' }), owner.id), FutureDateError);
  await assert.rejects(getStats(StatsQuery.parse({ period: 'custom', from: '2999-01-01', to: '2999-01-02' }), null), FutureDateError);
  await getStats(StatsQuery.parse({ period: 'custom', from: today, to: today }), owner.id);
  const token = (await createSession(owner.id, { method: 'telegram_bot' })).accessToken;
  for (const u of ['/api/web/me/stats', '/api/web/me/stats.xlsx'])
    assert.equal((await app.inject({ url: `${u}?period=custom&from=2026-01-01&to=2999-01-01`, headers: { cookie: `tr_at=${token}` } })).statusCode, 400);
});

test('Excel без обрезания, отчёты по очереди: не более двух сразу', async () => {
  const r = await getStats(StatsQuery.parse({ period: 'all' }), owner.id);
  const book = await toXlsx(r, 'По объявлениям');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(book.file); await book.remove();
  assert.equal(wb.getWorksheet('По объявлениям')!.rowCount, r.rows.length + 1);
  assert.equal(wb.getWorksheet('По дням')!.rowCount, r.days.length + 1);
  let now = 0, max = 0;
  const done = await Promise.all(Array.from({ length: 8 }, (_, i) => withReportSlot(async () => { max = Math.max(max, ++now); await new Promise((ok) => setTimeout(ok, 5)); now--; return i; })));
  assert.deepEqual([max, done.length], [2, 8]);
  const many = Array.from({ length: 23 }, () => withReportSlot(() => new Promise<void>((ok) => setTimeout(ok, 2))));
  const res = await Promise.allSettled(many);
  assert.equal(res.filter((x) => x.status === 'rejected').length, 1);
});
