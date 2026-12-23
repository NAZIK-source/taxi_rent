import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { setMailTransportForTests } from '../src/services/mailer.js';
import { approveListing, blockUser } from '../src/services/moderation.js';
import { runMaintenance } from '../src/services/maintenance.js';
import { cleanupStaging, STAGING_USER_MAX, UPLOADS_PER_HOUR, uploadStaged, deleteStaged, StagingError } from '../src/services/photoStaging.js';
import { createWebListing, CREATES_PER_HOUR, WebListingError } from '../src/services/webListing.js';
import { makeAdmin, resetDb } from './helpers.js';

const root = mkdtempSync(join(tmpdir(), 'web-listing-'));
process.env.PHOTO_STORAGE_DIR = root;
delete process.env.WEB_LISTINGS_ENABLED;
config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot'; config.emailLogin = true;
const sent: { method: string; args: any[] }[] = [];
const fakeBot: any = { api: new Proxy({}, { get: (_t, m: string) => async (...args: any[]) => { sent.push({ method: m, args }); return { message_id: 5, chat: { id: -100 } }; } }) };
const app = buildServer(fakeBot);
const ORIGIN = 'https://taxirent.test';
let ipn = 1, mailSeq = 0;
const outbox: { to: string; text: string }[] = [];
setMailTransportForTests({ send: async (m) => { outbox.push(m as any); } });
const codeTo = (to: string) => /\b(\d{6})\b/.exec([...outbox].reverse().find((x) => x.to === to)!.text)![1];
const files = (dir = root): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const clean = () => { for (const e of readdirSync(root)) rmSync(join(root, e), { recursive: true, force: true }); };
const img = (c: number, w = 400, h = 300) => sharp({ create: { width: w, height: h, channels: 3, background: { r: c, g: 255 - c, b: 90 } } }).jpeg().toBuffer();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

class Browser {
  jar = new Map<string, string>(); addr = `10.88.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;
  cookieHeader(path: string) { return [...this.jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || path.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; '); }
  async call(method: string, url: string, o: { payload?: any; headers?: Record<string, string>; csrf?: boolean } = {}) {
    const headers: Record<string, string> = { ...(o.csrf === false ? {} : { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin' }), ...(o.headers ?? {}) };
    const ck = this.cookieHeader(url); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'GET' ? undefined : (o.payload ?? {}), remoteAddress: this.addr });
    for (const c of ([] as string[]).concat(r.headers['set-cookie'] ?? [])) {
      const [kv, ...attrs] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (attrs.some((a) => /^\s*Max-Age=0$/i.test(a)) || v === '') this.jar.delete(k); else this.jar.set(k, v);
    }
    return r;
  }
  upload = (draft: string, data: Buffer, type = 'image/jpeg', o: { csrf?: boolean } = {}) => this.call('POST', `/api/web/me/staged-photos?draft=${draft}`, { payload: data, headers: { 'content-type': type }, csrf: o.csrf });
}
/** Новый аккаунт ТОЛЬКО по email (Telegram не привязан) с контактным телефоном. */
async function emailUser(phone: string | null = '+7 700 123 45 67') {
  const br = new Browser(); const email = `w${++mailSeq}@example.com`;
  const s = await br.call('POST', '/api/web/auth/email/start', { payload: { email } }); assert.equal(s.statusCode, 201, s.body);
  const id = s.json().attempt_id;
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/verify`, { payload: { code: codeTo(email) } })).statusCode, 200);
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/create`)).statusCode, 200);
  if (phone) assert.equal((await br.call('POST', '/api/web/me/registration/contact', { payload: { phone } })).statusCode, 200);
  const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].user_id as number;
  return { br, uid };
}
const body = (draft: string, ids: number[], o: object = {}) => ({ draft_id: draft, accept_terms: true, make: 'toyota', model: 'camry', year: 2021, price_day: 25000, deposit: 50000, mileage_unlimited: true, photo_ids: ids, contact_phone: '+7 700 123 45 67', ...o });
const stage = async (u: { br: Browser }, draft: string, n: number, seed = 0) => {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) { const r = await u.br.upload(draft, await img(seed + i * 40 + 10)); assert.equal(r.statusCode, 201, r.body); ids.push(r.json().photo.id); }
  return ids;
};

before(async () => { await resetDb(); });
beforeEach(async () => { clean(); await q('TRUNCATE photo_staging, listings RESTART IDENTITY CASCADE'); outbox.length = 0; sent.length = 0; await q('DELETE FROM auth_throttle'); process.env.WEB_LISTINGS_ENABLED = '1'; });
after(async () => { setMailTransportForTests(null); await app.close(); await pool.end(); rmSync(root, { recursive: true, force: true }); });

test('W1: по умолчанию выключено (флаг), без хранилища тоже; ничего не пишется', async () => {
  const u = await emailUser();
  delete process.env.WEB_LISTINGS_ENABLED;
  const r = await u.br.upload(uuid(1), await img(10)); assert.equal(r.statusCode, 503); assert.equal(r.json().error, 'disabled');
  const c = await u.br.call('POST', '/api/web/me/listings', { payload: body(uuid(1), [1]) }); assert.equal(c.statusCode, 503);
  assert.equal(files().length, 0); assert.equal((await q('SELECT count(*)::int n FROM photo_staging'))[0].n, 0);
  process.env.WEB_LISTINGS_ENABLED = '1'; const saved = process.env.PHOTO_STORAGE_DIR; process.env.PHOTO_STORAGE_DIR = '';
  assert.equal((await u.br.upload(uuid(1), await img(10))).statusCode, 503, 'без PHOTO_STORAGE_DIR — отключено');
  process.env.PHOTO_STORAGE_DIR = saved;
});

test('W2: загрузка: аккаунт без Telegram; обработка WebP без метаданных; дубль идемпотентен; лимит 3; предпросмотр только владельцу', async () => {
  const u = await emailUser(); const d = uuid(2);
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE user_id=$1 AND provider='telegram'`, [u.uid]))[0].n, 0);
  const exif = await sharp({ create: { width: 500, height: 300, channels: 3, background: '#336699' } }).withMetadata({ exif: { IFD0: { Copyright: 'SECRET-OWNER' } } }).jpeg().toBuffer();
  const r1 = await u.br.upload(d, exif); assert.equal(r1.statusCode, 201, r1.body);
  const p1 = r1.json().photo; assert.equal(r1.json().duplicate, false); assert.match(p1.url, /^\/api\/web\/me\/staged-photos\/\d+$/);
  assert.equal(r1.headers['cache-control'], 'no-store');
  const row = (await q('SELECT * FROM photo_staging WHERE id=$1', [p1.id]))[0];
  assert.equal(row.user_id, u.uid); assert.match(row.storage_key, /^st\/\d+\/\d+-[0-9a-f]{8}-full\.webp$/);
  const full = readFileSync(join(root, row.storage_key)); assert.equal(createHash('sha256').update(full).digest('hex'), row.sha256);
  assert.ok(!full.includes(Buffer.from('SECRET-OWNER')), 'метаданные удалены'); assert.equal(full.subarray(8, 12).toString(), 'WEBP');
  assert.ok(new Date(row.expires_at).getTime() - Date.now() > 23.9 * 3600_000 && new Date(row.expires_at).getTime() - Date.now() <= 24 * 3600_000, 'TTL 24 часа');
  const dup = await u.br.upload(d, exif); assert.equal(dup.statusCode, 200); assert.equal(dup.json().duplicate, true); assert.equal(dup.json().photo.id, p1.id);
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging'))[0].n, 1); assert.equal(files().length, 2, 'дубль не оставил файлов');
  await stage(u, d, 2, 100);
  const over = await u.br.upload(d, await img(222)); assert.equal(over.statusCode, 409); assert.equal(over.json().error, 'draft_full');
  assert.equal(files().length, 6, 'лишний файл не записан');
  const thumb = await u.br.call('GET', p1.url); assert.equal(thumb.statusCode, 200); assert.equal(thumb.headers['content-type'], 'image/webp'); assert.match(String(thumb.headers['cache-control']), /no-store/);
  const other = await emailUser('+7 701 000 00 11');
  assert.equal((await other.br.call('GET', p1.url)).statusCode, 404, 'чужой предпросмотр недоступен');
  assert.equal((await other.br.call('DELETE', p1.url + '?draft=' + d)).statusCode, 404, 'чужую загрузку удалить нельзя');
  assert.equal((await new Browser().call('GET', p1.url)).statusCode, 401);
  const lst = (await u.br.call('GET', `/api/web/me/staged-photos?draft=${d}`)).json(); assert.equal(lst.photos.length, 3);
  assert.equal((await u.br.call('DELETE', p1.url + '?draft=' + d)).statusCode, 200); assert.equal(files().length, 4); assert.equal((await q('SELECT count(*)::int n FROM photo_staging'))[0].n, 2);
  assert.equal((await u.br.upload(d, await img(222))).statusCode, 201, 'после удаления место освободилось');
});

test('W3: отказы загрузки: CSRF, сессия, формат, размер, «бомба» по пикселям, битый файл', async () => {
  const u = await emailUser(); const d = uuid(3);
  assert.equal((await u.br.upload(d, await img(1), 'image/jpeg', { csrf: false })).statusCode, 403);
  assert.equal((await new Browser().upload(d, await img(1))).statusCode, 401);
  assert.equal((await u.br.upload(d, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml')).statusCode, 415, 'SVG не принимается');
  const fake = await u.br.upload(d, Buffer.from('это не картинка, но заголовок jpeg'), 'image/jpeg'); assert.equal(fake.statusCode, 415); assert.equal(fake.json().error, 'format');
  assert.equal((await u.br.upload(d, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]), 'image/jpeg')).statusCode, 422, 'битый JPEG');
  const big = await sharp({ create: { width: 6000, height: 5000, channels: 3, background: '#fff' } }).png({ compressionLevel: 9 }).toBuffer();
  const px = await u.br.upload(d, big, 'image/png'); assert.equal(px.statusCode, 422); assert.equal(px.json().error, 'pixels');
  const huge = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(11 * 1024 * 1024)]);
  assert.equal((await u.br.upload(d, huge)).statusCode, 413, 'более 10 МБ — отказ до обработки');
  assert.equal((await u.br.upload('не-uuid', await img(1))).statusCode, 422);
  assert.equal((await u.br.call('POST', '/api/web/me/staged-photos', { payload: await img(1), headers: { 'content-type': 'image/jpeg' } })).statusCode, 422, 'без черновика');
  assert.equal(files().length, 0); assert.equal((await q('SELECT count(*)::int n FROM photo_staging'))[0].n, 0);
});

test('W4: создание объявления: pending, владелец из сессии, фото на диске, модерация, идемпотентность', async () => {
  const u = await emailUser(); const d = uuid(4); const admin = await makeAdmin(700077);
  const ids = await stage(u, d, 2, 20);
  const noCsrf = await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids), csrf: false }); assert.equal(noCsrf.statusCode, 403);
  assert.equal((await new Browser().call('POST', '/api/web/me/listings', { payload: body(d, ids) })).statusCode, 401);
  assert.equal((await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids, { owner_id: 1 }) })).statusCode, 422, 'owner_id из тела не принимается');
  assert.equal((await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids, { status: 'active' }) })).statusCode, 422, 'статус из тела не принимается');
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 0);
  const r = await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids, { description: 'Чистая машина', taxi_apps: ['yandex_go'], gearbox: 'auto' }) });
  assert.equal(r.statusCode, 201, r.body); const j = r.json(); assert.equal(j.created, true); assert.equal(j.listing.status, 'pending'); assert.equal(j.listing.status_label, 'На модерации');
  const l = (await q('SELECT l.*, s.kind FROM listings l JOIN listing_sources s ON s.listing_id=l.id WHERE l.id=$1', [j.listing.id]))[0];
  assert.equal(l.owner_id, u.uid); assert.equal(l.status, 'pending'); assert.equal(l.kind, 'web'); assert.equal(l.contact_phone, '+77001234567'); assert.equal(l.idempotency_key, `web:${d}`);
  const ph = await q('SELECT * FROM photos WHERE listing_id=$1 ORDER BY position', [l.id]); assert.equal(ph.length, 2);
  for (const p of ph) {
    assert.equal(p.tg_file_id, null); assert.match(p.storage_key, new RegExp(`^ph/${l.id}/${p.id}-[0-9a-f]{8}-full\\.webp$`));
    assert.equal(createHash('sha256').update(readFileSync(join(root, p.storage_key))).digest('hex'), p.sha256);
    assert.equal(createHash('sha256').update(readFileSync(join(root, p.thumb_key))).digest('hex'), p.thumb_sha256);
  }
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE claimed_listing_id=$1 AND claimed_at IS NOT NULL', [l.id]))[0].n, 2);
  // модерация: админу ушло уведомление с фото (байты с диска), кнопки одобрить/отклонить
  await new Promise((res) => setTimeout(res, 50));
  const mg = sent.find((c) => c.method === 'sendMediaGroup'); assert.ok(mg, 'модератору ушли ВСЕ фото (альбом)'); assert.equal(mg!.args[1].length, 2, 'оба фото в альбоме'); assert.ok(mg!.args[1].every((m: any) => m.type === 'photo' && m.media && typeof m.media === 'object'), 'фото переданы байтами');
  const n = sent.find((c) => c.method === 'sendMessage' && /Одобрить|✅/.test(JSON.stringify(c.args))); assert.ok(n, 'сообщение с кнопками модерации'); assert.match(String(n!.args[1]), new RegExp(`#${l.id}`));
  // pending: публично недоступно, владельцу — доступно; после одобрения — публично WebP с диска
  assert.equal((await app.inject({ method: 'GET', url: `/api/photos/${ph[0].id}` })).statusCode, 404);
  const mine = await u.br.call('GET', `/api/web/me/photos/${ph[0].id}`); assert.equal(mine.statusCode, 200); assert.equal(mine.headers['content-type'], 'image/webp');
  assert.equal((await approveListing(l.id, admin.user.id)), true);
  const pub = await app.inject({ method: 'GET', url: `/api/photos/${ph[0].id}` }); assert.equal(pub.statusCode, 200); assert.equal(pub.headers['content-type'], 'image/webp');
  // повтор того же запроса: тот же результат, без дубля, без новых фото и уведомлений
  sent.length = 0;
  const again = await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids) }); assert.equal(again.statusCode, 200); assert.equal(again.json().created, false); assert.equal(again.json().listing.id, l.id);
  assert.equal((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [u.uid]))[0].n, 1); assert.equal((await q('SELECT count(*)::int n FROM photos'))[0].n, 2);
  await new Promise((res) => setTimeout(res, 30)); assert.equal(sent.length, 0);
  assert.equal((await q('SELECT status::text s FROM listings WHERE id=$1', [l.id]))[0].s, 'active', 'повтор не вернул статус на модерацию');
  assert.ok(files().filter((f) => f.includes('/ph/')).length === 4);
});

test('W5: параллельные одинаковые запросы создают ровно одно объявление', async () => {
  const u = await emailUser(); const d = uuid(5); const ids = await stage(u, d, 2, 30);
  const rs = await Promise.all(Array.from({ length: 6 }, () => u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids) })));
  assert.ok(rs.every((r) => r.statusCode === 200 || r.statusCode === 201), rs.map((r) => r.statusCode).join());
  assert.equal(new Set(rs.map((r) => r.json().listing.id)).size, 1); assert.equal(rs.filter((r) => r.statusCode === 201).length, 1);
  assert.equal((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [u.uid]))[0].n, 1);
  assert.equal((await q('SELECT count(*)::int n FROM photos'))[0].n >= 2, true);
  const f = (await q('SELECT count(*)::int n FROM photos p JOIN listings l ON l.id=p.listing_id WHERE l.owner_id=$1', [u.uid]))[0].n; assert.equal(f, 2);
});

test('W6: проверки: фото обязательны, чужие/просроченные/повторные id, права, контакт, блокировка', async () => {
  const u = await emailUser(); const v = await emailUser('+7 701 555 66 77'); const d = uuid(6);
  const own = await stage(u, d, 1, 50); const foreign = await stage(v, uuid(7), 1, 90);
  const post = (b: any, who = u) => who.br.call('POST', '/api/web/me/listings', { payload: b });
  const r0 = await post(body(d, [])); assert.equal(r0.statusCode, 422); assert.equal(r0.json().error, 'photos_required');
  const rf = await post(body(d, [...own, ...foreign])); assert.equal(rf.statusCode, 409); assert.equal(rf.json().error, 'photos_gone');
  assert.equal((await post(body(d, [own[0], own[0]]))).statusCode, 409, 'один id дважды');
  assert.equal((await post(body(d, [999999]))).statusCode, 409);
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 0); assert.equal(files().filter((f) => f.includes('/ph/')).length, 0, 'при отказе окончательных файлов нет');
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE claimed_at IS NOT NULL'))[0].n, 0);
  const bad = await post(body(d, own, { year: 1800 })); assert.equal(bad.statusCode, 422);
  assert.equal((await post(body(d, own, { price_day: undefined }))).statusCode, 422, 'нужна хотя бы одна цена');
  assert.equal((await post(body(d, own, { gearbox: 'cvt' }))).statusCode, 422);
  assert.equal((await post(body(d, own, { city: 'nowhere' }))).statusCode, 422);
  assert.equal((await post({ ...body(d, own), photo_ids: [1, 2, 3, 4] })).statusCode, 422, 'больше 3 фото');
  assert.equal((await post({ ...body(d, own), draft_id: 'x' })).statusCode, 422);
  await q(`UPDATE photo_staging SET expires_at = now() - interval '1 minute' WHERE id=$1`, [own[0]]);
  assert.equal((await post(body(d, own))).json().error, 'photos_gone', 'просроченная загрузка не используется');
  await q(`UPDATE photo_staging SET expires_at = now() + interval '1 hour' WHERE id=$1`, [own[0]]);
  // контакт: пользователь Telegram без телефона
  const ctx = await emailUser(null); const regr = await post(body(uuid(8), own), ctx); assert.equal(regr.statusCode, 403, 'кабинет закрыт до контакта (regression)');
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 0);
  // успех + повторное использование тех же загрузок для другого объявления невозможно
  assert.equal((await post(body(d, own))).statusCode, 201);
  assert.equal((await post(body(uuid(9), own))).json().error, 'photos_gone', 'потраченные загрузки второй раз не берутся');
  assert.equal((await post(body(uuid(10), foreign))).json().error, 'photos_gone');
  await blockUser(v.uid, (await makeAdmin(700078)).user.id, 'тест');
  const bl = await post(body(uuid(11), foreign), v); assert.ok([401, 403].includes(bl.statusCode), 'заблокированный пользователь не создаёт: ' + bl.statusCode);
});

test('W7: сбой при привязке откатывает всё: объявления нет, окончательные файлы удалены, загрузки целы', async () => {
  const u = await emailUser(); const d = uuid(12); const ids = await stage(u, d, 2, 60);
  const second = (await q('SELECT thumb_key FROM photo_staging WHERE id=$1', [ids[1]]))[0].thumb_key;
  unlinkSync(join(root, second));                              // повреждение временного файла второй фотографии (первая уже скопирована)
  const r = await u.br.call('POST', '/api/web/me/listings', { payload: body(d, ids) });
  assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'photos_gone');
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 0); assert.equal((await q('SELECT count(*)::int n FROM photos'))[0].n, 0);
  assert.equal(files().filter((f) => f.includes('/ph/')).length, 0, 'файлы первой фотографии убраны');
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE claimed_at IS NULL'))[0].n, 2, 'загрузки не потрачены');
  assert.equal((await q(`SELECT count(*)::int n FROM listing_sources`))[0].n, 0);
});

test('W8: лимиты: загрузок в час, неиспользованных на пользователя, объявлений в час и в ожидании', async () => {
  const u = await emailUser(); const one = await img(77);
  for (let i = 0; i < UPLOADS_PER_HOUR; i++) { const r = await uploadStaged(u.uid, uuid(20), await img(300 + i * 7)); assert.equal(r.photo.draft_id, uuid(20)); await deleteStaged(u.uid, uuid(20), r.photo.id); }
  const next = await img(777);
  await assert.rejects(() => uploadStaged(u.uid, uuid(20), next), (e: any) => e instanceof StagingError && e.code === 'rate');
  assert.equal((await u.br.upload(uuid(20), next)).statusCode, 429);
  await q('DELETE FROM auth_throttle'); await q('DELETE FROM photo_staging');
  const w = await emailUser('+7 702 111 22 33');
  for (let d = 0; d < 3; d++) for (let i = 0; i < 3; i++) await uploadStaged(w.uid, uuid(30 + d), await img(10 + d * 50 + i * 15));
  const lastImg = await img(5);
  await assert.rejects(() => uploadStaged(w.uid, uuid(40), lastImg), (e: any) => e instanceof StagingError && e.code === 'quota');
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1', [w.uid]))[0].n, STAGING_USER_MAX);
  // объявлений в час
  await q('DELETE FROM auth_throttle'); await q('DELETE FROM photo_staging'); clean();
  const x = await emailUser('+7 703 111 22 33'); let made = 0;
  for (let i = 0; i < CREATES_PER_HOUR + 1; i++) {
    const d = uuid(100 + i);
    const p = (await uploadStaged(x.uid, d, await img(i * 20 + 5))).photo.id;
    try { await createWebListing(x.uid, body(d, [p], { contact_phone: '+7 703 111 22 33' })); made++; } catch (e) { assert.ok(e instanceof WebListingError); assert.ok(['rate', 'too_many_pending'].includes(e.code), e.code); }
    await q(`DELETE FROM auth_throttle WHERE key LIKE 'stg-up:%'`);
  }
  assert.equal(made, CREATES_PER_HOUR, 'не более 10 объявлений в час и в ожидании');
});

test('W9: очистка: просроченные и потраченные загрузки удаляются вместе с файлами; окончательные фото не затрагиваются', async () => {
  clean(); await q('DELETE FROM photo_staging'); await q('DELETE FROM auth_throttle');
  const u = await emailUser('+7 704 111 22 33'); const keep = await stage(u, uuid(50), 1, 5); const old = await stage(u, uuid(51), 2, 80); const used = await stage(u, uuid(52), 1, 150);
  const lr = await u.br.call('POST', '/api/web/me/listings', { payload: body(uuid(52), used, { contact_phone: '+7 704 111 22 33' }) }); assert.equal(lr.statusCode, 201, lr.body);
  await q(`UPDATE photo_staging SET expires_at = now() - interval '1 second' WHERE id = ANY($1::bigint[])`, [old]);
  await q(`UPDATE photo_staging SET claimed_at = now() - interval '2 hours' WHERE id = ANY($1::bigint[])`, [used]);
  const before = files().length; assert.equal(before, 4 * 2 + 2);
  const res = await runMaintenance(); assert.equal(res.staging, 3);
  assert.equal((await q('SELECT count(*)::int n FROM photo_staging'))[0].n, 1); assert.equal((await q('SELECT id FROM photo_staging'))[0].id, keep[0]);
  assert.equal(files().filter((f) => f.includes('/st/')).length, 2); assert.equal(files().filter((f) => f.includes('/ph/')).length, 2, 'окончательные файлы целы');
  assert.equal((await cleanupStaging()).removed, 0);
  const pid = (await q('SELECT id FROM photos'))[0].id; assert.equal((await u.br.call('GET', `/api/web/me/photos/${pid}`)).statusCode, 200);
});

test('W10: миграция 016 и откат: только таблица photo_staging, фото и объявления на месте', async () => {
    const t = (await q(`SELECT to_regclass('public.photo_staging') AS t`))[0].t; assert.ok(t);
  const down = readFileSync(new URL('../db/rollback/016_down.sql', import.meta.url), 'utf8');
  assert.match(down, /DROP TABLE IF EXISTS photo_staging/); assert.doesNotMatch(down, /DELETE FROM photos|DROP TABLE IF EXISTS photos\b|ALTER TABLE photos|listings/);
});

test('W11: нет контактного телефона (аккаунт Telegram без номера) — объявление не создаётся, фото не тратятся', async () => {
  const u = await emailUser(); const ids = await stage(u, uuid(60), 1, 70);
  await q(`DELETE FROM user_contacts WHERE user_id=$1`, [u.uid]);
  await assert.rejects(() => createWebListing(u.uid, body(uuid(60), ids)), (e: any) => e instanceof WebListingError && e.code === 'contact_required');
  const r = await u.br.call('POST', '/api/web/me/listings', { payload: body(uuid(60), ids) }); assert.equal(r.statusCode, 409); assert.equal(r.json().error, 'contact_required');
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 0); assert.equal((await q('SELECT count(*)::int n FROM photo_staging WHERE claimed_at IS NULL'))[0].n, 1);
});

test('спецтехника: размещение и правка через сайт с фото; на модерации, в такси не видно', async () => {
  const u = await emailUser();
  const payload = (draft: string, ids: number[], o: object = {}) => ({ draft_id: draft, accept_terms: true, category: 'excavator', make: 'JCB', model: '3CX', year: 2019, city: 'almaty',
    price_shift: 90000, specs: { bucketM3: 1 }, photo_ids: ids, contact_phone: '+7 700 123 45 67', ...o });
  const d1 = uuid(901);
  const r = await u.br.call('POST', '/api/web/me/special', { payload: payload(d1, await stage(u, d1, 1)) });
  assert.equal(r.statusCode, 201, r.body);
  const id = r.json().id;
  const d2 = uuid(902);
  const e = await u.br.call('PUT', `/api/web/me/special/${id}`, { payload: payload(d2, await stage(u, d2, 1, 7), { price_shift: 95000 }) });
  assert.equal(e.statusCode, 200, e.body);
  const list = (await u.br.call('GET', '/api/web/me/special')).json();
  assert.deepEqual([list.items.length, list.items[0].price_shift, list.items[0].photo_ids.length, list.items[0].status], [1, 95000, 2, 'pending']);
  assert.equal((await u.br.call('GET', '/api/web/me/listings')).json().items.length, 0);
  const other = await emailUser('+7 700 555 55 55');
  assert.equal((await other.br.call('PUT', `/api/web/me/special/${id}`, { payload: payload(uuid(903), [], { contact_phone: '+7 700 555 55 55' }) })).statusCode, 404);
});

test('спецтехника: черновик админа → подтверждение арендодателем → модерация → каталог; закрытый раздел виден только админу', async () => {
  const u = await emailUser(); const a = await emailUser('+7 700 999 99 99'); const anon = new Browser();
  await q(`UPDATE users SET role='admin' WHERE id=$1`, [a.uid]);
  const payload = (draft: string, ids: number[], o: object = {}) => ({ draft_id: draft, accept_terms: true, category: 'excavator', make: 'JCB', model: '3CX', year: 2019, city: 'almaty',
    price_shift: 90000, specs: { bucketM3: 1 }, photo_ids: ids, ...o });
  const d = uuid(911);
  const c = await a.br.call('POST', `/api/web/admin/users/${u.uid}/special`, { payload: payload(d, await stage(a, d, 2)) });
  assert.equal(c.statusCode, 201, c.body);
  const id = c.json().id;
  assert.equal((await u.br.call('POST', `/api/web/admin/users/${u.uid}/special`, { payload: payload(uuid(912), []) })).statusCode, 403);
  const form = (await a.br.call('GET', `/api/web/admin/special-drafts/${id}`)).json().listing;
  const up = await a.br.call('PUT', `/api/web/admin/special-drafts/${id}`, { payload: payload(uuid(913), [], { keep_ids: [form.photo_ids[1]], price_shift: 95000 }) });
  assert.equal(up.statusCode, 200, up.body);
  const own = (await u.br.call('GET', '/api/web/me/special')).json().items[0];
  assert.deepEqual([own.status, own.price_shift, own.photo_ids], ['draft', 95000, [form.photo_ids[1]]]);
  const s = await u.br.call('POST', `/api/web/me/listings/${id}/submit`, { payload: { version: own.version, accept_terms: true } });
  assert.equal(s.statusCode, 200, s.body);
  await approveListing(id, a.uid);
  assert.equal((await anon.call('GET', '/api/special/listings')).statusCode, 404);
  assert.equal((await anon.call('GET', `/api/special/listings/${id}`)).statusCode, 404);
  assert.equal((await u.br.call('GET', '/api/special/listings')).statusCode, 404);
  assert.equal((await anon.call('GET', `/api/special/admin-photos/${form.photo_ids[1]}`)).statusCode, 404);
  const prev = await a.br.call('GET', '/api/special/listings?category=excavator&unit=shift&priceMax=100000&spec_bucketM3=1&q=jcb');
  assert.equal(prev.statusCode, 200, prev.body);
  assert.equal(prev.json().total, 1);
  assert.doesNotMatch(prev.body, /7001234567|contact_phone|owner_id/);
  assert.equal((await a.br.call('GET', '/api/special/listings?unit=hour')).json().total, 0);
  assert.doesNotMatch((await anon.call('GET', '/sitemap.xml')).body, new RegExp(`/special/|\\?id=${id}<`), 'закрытый раздел не в sitemap');
  config.specialPublic = true;
  try {
    assert.equal((await anon.call('GET', `/api/special/listings/${id}`)).statusCode, 200);
    const map = (await anon.call('GET', '/sitemap.xml')).body;
    assert.match(map, new RegExp(`/special/\\?id=${id}<`));
    assert.doesNotMatch(map, new RegExp(`/car/\\?id=${id}<`));
  } finally { config.specialPublic = false; }
});
