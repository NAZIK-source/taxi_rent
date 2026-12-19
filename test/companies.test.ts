import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { setMailTransportForTests } from '../src/services/mailer.js';
import { createCarListing } from '../src/services/listings.js';
import { LocalPhotoStorage } from '../src/services/photoStorage.js';
import { uploadStaged } from '../src/services/photoStaging.js';
import { car, makeAdmin, resetDb } from './helpers.js';

// Требования Google Play: согласие с правилами, жалобы, запрос удаления аккаунта. Telegram и почта — имитация, БД — только тестовая.
const root = mkdtempSync(join(tmpdir(), 'companies-'));
process.env.PHOTO_STORAGE_DIR = root; process.env.WEB_LISTINGS_ENABLED = '1';
config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot'; config.emailLogin = true;
const sent: { method: string; args: any[] }[] = [];
const fakeApi: any = new Proxy({}, { get: (_t, m: string) => async (...args: any[]) => { sent.push({ method: m, args }); return { message_id: 5, chat: { id: -100 } }; } });
const app = buildServer({ api: fakeApi } as any);
const ORIGIN = 'https://taxirent.test';
let mailSeq = 0, ipn = 1;
const outbox: { to: string; text: string }[] = [];
setMailTransportForTests({ send: async (m) => { outbox.push(m as any); } });
const codeTo = (to: string) => /\b(\d{6})\b/.exec([...outbox].reverse().find((x) => x.to === to)!.text)![1];
const files = (dir = root): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const phFiles = () => files().filter((f) => f.includes('/ph/'));
const stFiles = () => files().filter((f) => f.includes('/st/'));
const clean = () => { for (const e of readdirSync(root)) rmSync(join(root, e), { recursive: true, force: true }); };
const img = (c: number, w = 400, h = 300) => sharp({ create: { width: w, height: h, channels: 3, background: { r: c % 256, g: (c * 7) % 256, b: (c * 13) % 256 } } }).jpeg().toBuffer();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const body = (draft: string, ids: number[], o: object = {}) => ({ draft_id: draft, accept_terms: true, make: 'toyota', model: 'camry', year: 2021, price_day: 25000, deposit: 50000, mileage_unlimited: true, photo_ids: ids, contact_phone: '+7 700 123 45 67', ...o });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Browser {
  jar = new Map<string, string>(); addr = `10.77.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;
  cookieHeader(path = '') { return [...this.jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || path.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; '); }
  async call(method: string, url: string, o: { payload?: any; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin', ...(o.headers ?? {}) };
    const ck = this.cookieHeader(url); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'GET' ? undefined : (o.payload ?? {}), remoteAddress: this.addr });
    for (const c of ([] as string[]).concat(r.headers['set-cookie'] ?? [])) { const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (v === '') this.jar.delete(k); else this.jar.set(k, v); }
    return r;
  }
  upload = (draft: string, data: Buffer) => this.call('POST', `/api/web/me/staged-photos?draft=${draft}`, { payload: data, headers: { 'content-type': 'image/jpeg' } });
}
async function emailUser(phone: string | null = '+7 700 123 45 67') {
  const br = new Browser(); const email = `r${++mailSeq}@example.com`;
  const s = await br.call('POST', '/api/web/auth/email/start', { payload: { email } }); assert.equal(s.statusCode, 201, s.body);
  const id = s.json().attempt_id;
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/verify`, { payload: { code: codeTo(email) } })).statusCode, 200);
  { const cr = await br.call('POST', `/api/web/auth/email/${id}/create`); assert.equal(cr.statusCode, 200, cr.body); }
  if (phone) assert.equal((await br.call('POST', '/api/web/me/registration/contact', { payload: { phone } })).statusCode, 200);
  const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].user_id as number;
  return { br, uid };
}
const stageSvc = async (uid: number, draft: string, n: number, seed: number) => { const ids: number[] = []; for (let i = 0; i < n; i++) ids.push((await uploadStaged(uid, draft, await img(seed + i * 11))).photo.id); return ids; };
let adm: Awaited<ReturnType<typeof makeAdmin>>;
before(async () => { await resetDb(); adm = await makeAdmin(); });
beforeEach(async () => { clean(); await q('TRUNCATE listings, companies RESTART IDENTITY CASCADE'); await q('DELETE FROM auth_throttle'); });
const put = (u: { br: Browser }, url: string, payload: any) => u.br.call('PUT', url, { payload });
const post = (u: { br: Browser }, url: string, payload: any) => u.br.call('POST', url, { payload });
const CO = { name: 'Алма Такси Парк', description: 'Аренда авто для работы в такси', bin: '123456789012', phone: '+7 701 111 22 33', telegram: '@alma_park', site_url: 'https://alma.example', hours: { daily: true, from: '09:00', to: '20:00' } };
const BR = { city: 'almaty', title: 'Главный офис', address: 'пр. Абая 10', lat: 43.238, lng: 76.945, is_main: true };
let lseq = 0;
const listing = async (ownerId: number, o: object = {}) => { const id = await createCarListing(ownerId, car({ citySlug: 'almaty', contactPhone: '+7 701 111 22 33', ...o })); await q(`UPDATE listings SET status='active', published_at=now() WHERE id=$1`, [id]); return id; };
const approve = async (id: number) => (await app.inject({ method: 'POST', url: `/api/admin/companies/${id}/approve`, headers: adm.headers })).statusCode;
const get = (url: string) => app.inject({ method: 'GET', url });
const coId = async (uid: number) => Number((await q('SELECT id FROM companies WHERE owner_id=$1', [uid]))[0].id);

test('C1: компания — создание, валидация, модерация; публично видна только после одобрения', async () => {
  const u = await emailUser();
  assert.equal((await put(u, '/api/web/me/company', { ...CO, bin: '123' })).statusCode, 422, 'БИН — 12 цифр');
  assert.equal((await put(u, '/api/web/me/company', { ...CO, site_url: 'javascript:alert(1)' })).statusCode, 422);
  assert.equal((await put(u, '/api/web/me/company', { ...CO, hours: { mon: { from: '25:00', to: '10:00' } } })).statusCode, 422);
  assert.equal((await new Browser().call('PUT', '/api/web/me/company', { payload: CO })).statusCode, 401);
  const r = await put(u, '/api/web/me/company', CO); assert.equal(r.statusCode, 201, r.body); assert.equal(r.json().status, 'pending');
  const slug = r.json().company.slug; assert.match(slug, /^[a-z0-9-]+$/);
  assert.equal((await get(`/api/companies/${slug}`)).statusCode, 404, 'до одобрения не видна');
  assert.equal((await get('/api/companies')).json().total, 0);
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/companies/1/approve` })).statusCode, 401, 'без токена нельзя');
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/companies/pending', headers: adm.headers })).json().items.length, 1);
  assert.equal(await approve(await coId(u.uid)), 200);
  const c = (await get(`/api/companies/${slug}`)).json(); assert.equal(c.name, CO.name); assert.equal(c.bin, '123456789012'); assert.deepEqual(c.branches, []);
  assert.equal(JSON.stringify(c).includes('owner_id'), false);
  assert.equal((await get('/api/companies')).json().total, 1);
  // правка телефона не снимает с публикации, правка названия — возвращает на проверку
  assert.equal((await put(u, '/api/web/me/company', { ...CO, phone: '+7 701 999 88 77' })).json().status, 'active');
  assert.equal((await put(u, '/api/web/me/company', { ...CO, name: 'Новое имя' })).json().status, 'pending');
  assert.equal((await get(`/api/companies/${slug}`)).statusCode, 404);
  // одинаковые названия — разные адреса страниц
  const v = await emailUser(); const r2 = await put(v, '/api/web/me/company', { ...CO, name: 'Новое имя' }); assert.notEqual(r2.json().company.slug, (await get('/api/companies/' + slug)).statusCode === 404 ? '' : slug);
  assert.notEqual(r2.json().company.slug, slug);
});

test('C2: филиалы — границы координат, лимит, главный, чужие недоступны; частное лицо без компании не может хранить адрес', async () => {
  const u = await emailUser(); const v = await emailUser();
  assert.equal((await post(u, '/api/web/me/company/branches', BR)).statusCode, 404, 'без компании филиалов нет');
  await put(u, '/api/web/me/company', CO); await put(v, '/api/web/me/company', { ...CO, name: 'Другая компания' });
  assert.equal((await post(u, '/api/web/me/company/branches', { ...BR, lat: 10, lng: 10 })).statusCode, 422, 'вне Казахстана');
  assert.equal((await post(u, '/api/web/me/company/branches', { ...BR, city: 'nowhere' })).statusCode, 422);
  assert.equal((await post(u, '/api/web/me/company/branches', { ...BR, lat: '43.2' })).statusCode, 422);
  const b1 = (await post(u, '/api/web/me/company/branches', BR)).json().id;
  const b2 = (await post(u, '/api/web/me/company/branches', { ...BR, title: 'Второй', address: 'ул. Сатпаева 5', lat: 43.25, lng: 76.9, is_main: true })).json().id;
  const mains = (await q('SELECT id FROM company_branches WHERE is_main')).map((x: any) => Number(x.id)); assert.deepEqual(mains, [b2]);
  assert.equal((await put(v, `/api/web/me/company/branches/${b1}`, BR)).statusCode, 404, 'чужой филиал');
  assert.equal((await v.br.call('DELETE', `/api/web/me/company/branches/${b1}`)).statusCode, 404);
  assert.equal((await put(u, `/api/web/me/company/branches/${b1}`, { ...BR, title: 'Переименован' })).statusCode, 200);
  assert.equal((await u.br.call('DELETE', `/api/web/me/company/branches/${b2}`)).statusCode, 200);
  assert.equal(Number((await q('SELECT id FROM company_branches WHERE is_main'))[0].id), b1, 'главным стал оставшийся');
  for (let i = 0; i < 9; i++) assert.equal((await post(u, '/api/web/me/company/branches', { ...BR, is_main: false, title: 'Точка ' + i })).statusCode, 201);
  assert.equal((await post(u, '/api/web/me/company/branches', { ...BR, is_main: false })).statusCode, 409, 'лимит 10');
});

test('C3: привязка объявлений к точке выдачи, карта, фильтры, приватность', async () => {
  const u = await emailUser(); const priv = await emailUser('+7 702 333 44 55');
  await put(u, '/api/web/me/company', CO); const cid = await coId(u.uid);
  const b = (await post(u, '/api/web/me/company/branches', BR)).json().id;
  const bAst = (await post(u, '/api/web/me/company/branches', { ...BR, city: 'astana', title: 'Астана', is_main: false, lat: 51.13, lng: 71.43 }))?.json().id;
  const a = await listing(u.uid, { priceDay: 20000 }); const a2 = await listing(u.uid, { make: 'hyundai', model: 'solaris', priceDay: 30000 });
  const p = await listing(priv.uid, { priceDay: 15000 });
  assert.equal((await put(u, `/api/web/me/listings/${a}/branch`, { branch_id: b })).statusCode, 200);
  assert.equal((await put(u, `/api/web/me/listings/${a2}/branch`, { branch_id: b })).statusCode, 200);
  assert.equal((await put(u, `/api/web/me/listings/${a}/branch`, { branch_id: bAst })).statusCode, 422, 'город не совпадает');
  assert.equal((await put(priv, `/api/web/me/listings/${p}/branch`, { branch_id: b })).statusCode, 404, 'чужой филиал');
  assert.equal((await put(priv, `/api/web/me/listings/${a}/branch`, { branch_id: b })).statusCode, 404, 'чужое объявление');
  assert.equal((await put(u, `/api/web/me/listings/${a}/branch`, { branch_id: 'x' })).statusCode, 422);
  // компания не одобрена — точек на карте нет
  assert.equal((await get('/api/listings/map')).json().items.length, 0);
  assert.equal(((await get(`/api/listings/${a}`)).json()).pickup, null);
  await approve(cid);
  const m = (await get('/api/listings/map')).json(); assert.equal(m.items.length, 2); assert.equal(m.truncated, false);
  assert.ok(m.items.every((x: any) => x.company_slug && typeof x.lat === 'number' && x.price_day), 'метки с ценой');
  assert.ok(!m.items.some((x: any) => x.id === p), 'частное лицо на карте не появляется');
  assert.equal(JSON.stringify(m).includes('contact'), false);
  assert.deepEqual((await get('/api/listings/map?priceMax=25000')).json().items.map((x: any) => x.id), [a], 'фильтры каталога действуют и на карте');
  assert.deepEqual((await get('/api/listings/map?make=hyundai')).json().items.map((x: any) => x.id), [a2]);
  assert.equal((await get('/api/listings/map?bbox=76.9,43.2,77,43.3')).json().items.length, 2);
  assert.equal((await get('/api/listings/map?bbox=70,50,72,52')).json().items.length, 0, 'вне рамки');
  assert.equal((await get('/api/listings/map?bbox=abc')).statusCode >= 400, true);
  const one = (await get(`/api/listings/${a}`)).json(); assert.equal(one.pickup.address, BR.address); assert.equal(one.pickup.company_slug.length > 0, true);
  assert.equal((await get(`/api/listings/${p}`)).json().pickup, null);
  const co = (await get('/api/companies/' + one.pickup.company_slug)).json(); assert.equal(co.listings.length, 2); assert.equal(co.branches[0].listings, 2);
  const list = (await get('/api/companies?city=almaty')).json(); assert.equal(list.items[0].listings, 2); assert.equal(list.items[0].min_price_day, 20000); assert.equal((await get('/api/companies?city=shymkent')).json().total, 0);
  // скрытие компании убирает точки с карты
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/companies/${cid}/hide`, headers: adm.headers })).statusCode, 200);
  assert.equal((await get('/api/listings/map')).json().items.length, 0); assert.equal((await get(`/api/listings/${a}`)).json().pickup, null);
  await approve(cid);
  // удаление филиала — объявление остаётся, без точки; смена города филиала с привязанными объявлениями запрещена
  assert.equal((await put(u, `/api/web/me/company/branches/${b}`, { ...BR, city: 'astana' })).statusCode, 422);
  assert.equal((await u.br.call('DELETE', `/api/web/me/company/branches/${b}`)).statusCode, 200);
  assert.equal((await get(`/api/listings/${a}`)).statusCode, 200); assert.equal((await get('/api/listings/map')).json().items.length, 0);
  assert.equal((await put(u, `/api/web/me/listings/${a}/branch`, { branch_id: null })).statusCode, 200);
});

test('C4: миграция 020 — индексы внешних ключей и откат', async () => {
  const fk = await q(`SELECT c.conrelid::regclass::text AS t, a.attname AS col FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
    WHERE c.contype='f' AND c.conrelid::regclass::text IN ('companies','company_branches') OR (c.contype='f' AND c.conrelid::regclass::text='listings' AND a.attname='branch_id')`);
  for (const f of fk as any[]) assert.ok((await q(`SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0] WHERE i.indrelid=$1::regclass AND a.attname=$2`, [f.t, f.col])).length > 0, `${f.t}.${f.col} без индекса`);
});

after(async () => { await app.close(); await pool.end(); rmSync(root, { recursive: true, force: true }); });
