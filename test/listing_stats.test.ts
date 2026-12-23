import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { createCarListing, upsertTelegramUser } from '../src/services/listings.js';
import { approveListing } from '../src/services/moderation.js';
import { recordEvents } from '../src/services/listingEvents.js';
import { createSession } from '../src/services/sessions.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const app = buildServer();
let a: any, b: any, admin: any, idA: number, idB: number;
const cookie: Record<string, string> = {};
const get = (url: string, who?: string) => app.inject({ url, headers: who ? { cookie: `tr_at=${cookie[who]}` } : {} });

before(async () => {
  await resetDb();
  a = await upsertTelegramUser({ id: 920001, username: 'st_a', name: 'A' });
  b = await upsertTelegramUser({ id: 920002, username: 'st_b', name: 'B' });
  admin = await makeAdmin();
  for (const [k, id] of [['a', a.id], ['b', b.id], ['admin', admin.user.id]]) cookie[k] = (await createSession(id, { method: 'telegram_bot' })).accessToken;
  idA = await createCarListing(a.id, car({ citySlug: 'almaty' }) as any);
  idB = await createCarListing(b.id, car({ citySlug: 'astana', model: 'rio', make: 'kia' }) as any);
  await approveListing(idA, admin.user.id); await approveListing(idB, admin.user.id);
  const p = { ip: '10.1.1.1', userAgent: 'Mozilla/5.0 Chrome/130' };
  for (const id of [idA, idB]) { await recordEvents('view', [id], p); await recordEvents('contact', [id], p, 'whatsapp'); }
  await q(`INSERT INTO listing_events (listing_id, owner_id, type, channel, day, created_at) VALUES ($1,$2,'contact','call','2026-01-05','2026-01-05')`, [idA, a.id]);
});
after(async () => { await app.close(); await pool.end(); });

test('арендодатель видит только своё, owner_id из запроса игнорируется', async () => {
  const d = (await get(`/api/web/me/stats?period=all&ownerId=${b.id}&groupBy=owner`, 'a')).json();
  assert.equal(d.total.views, 1);
  assert.deepEqual(d.rows.map((r: any) => r.label.split(' ')[0]), [`#${idA}`]);
});

test('доступ: без входа 401, админский отчёт чужим 403', async () => {
  for (const u of ['/api/web/me/stats', '/api/web/me/stats.xlsx', '/api/web/admin/stats', '/api/web/admin/stats.xlsx']) assert.equal((await get(u)).statusCode, 401, u);
  assert.equal((await get('/api/web/admin/stats', 'a')).statusCode, 403);
  assert.equal((await get('/api/web/admin/stats.xlsx', 'a')).statusCode, 403);
});

test('история: неизвестные уникальность, показы и источник не выдумываются', async () => {
  const d = (await get('/api/web/me/stats?period=custom&from=2026-01-01&to=2026-01-10', 'a')).json();
  assert.equal(d.total.contacts, 1);
  assert.equal(d.total.contactsUnique, null);
  assert.equal(d.total.impressions, null);
  assert.equal(d.total.conversion, null);
  const all = (await get('/api/web/admin/stats?period=all&groupBy=source', 'admin')).json();
  assert.ok(all.rows.some((r: any) => r.label.startsWith('Источник неизвестен')));
  assert.equal(all.total.conversion, 100);
});

test('все группировки админа и плохой период', async () => {
  for (const g of ['listing', 'owner', 'category', 'city', 'make', 'model', 'source']) assert.equal((await get(`/api/web/admin/stats?groupBy=${g}`, 'admin')).statusCode, 200, g);
  assert.equal((await get('/api/web/me/stats?period=custom&from=2026-02-31&to=2026-03-01', 'a')).statusCode, 400);
});

test('Excel: читается, только свои объявления', async () => {
  const r = await get('/api/web/me/stats.xlsx?period=all', 'a');
  assert.equal(r.statusCode, 200);
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(r.rawPayload as any);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Итого', 'По объявлениям', 'По дням']);
  assert.equal(wb.getWorksheet('По объявлениям')!.rowCount, 2);
});

test('метка src=tg: источник telegram', async () => {
  await app.inject({ method: 'POST', url: '/api/events/catalog?src=tg', headers: { 'user-agent': 'Mozilla/5.0 Chrome/130' }, payload: { type: 'click', ids: [idA] } });
  assert.equal((await q<any>(`SELECT source FROM listing_events WHERE type='click'`))[0].source, 'telegram');
});
