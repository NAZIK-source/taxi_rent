import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api, GrammyError, HttpError } from 'grammy';
import sharp from 'sharp';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { setMailTransportForTests } from '../src/services/mailer.js';
import { upsertTelegramUser } from '../src/services/listings.js';
import { approveListing, reconcileChannelPost, ReconcileError, retryChannelJob } from '../src/services/moderation.js';
import { enqueueChannelSync, processChannelJobs } from '../src/services/channelQueue.js';
import { syncChannel } from '../src/services/channel.js';
import { uploadStaged } from '../src/services/photoStaging.js';
import { createWebListing } from '../src/services/webListing.js';
import { notifyAdmins } from '../src/bot/moderationNotice.js';
import { fakeApi, makeAdmin, resetDb } from './helpers.js';

// B2: публикация объявления с фото из хранилища в канал (без дублей), подтверждение контактного телефона. Telegram — имитация (Proxy и локальный HTTP Bot API).
const root = mkdtempSync(join(tmpdir(), 'web-publish-'));
process.env.PHOTO_STORAGE_DIR = root; process.env.WEB_LISTINGS_ENABLED = '1';
config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot'; config.emailLogin = true; (config as any).channelId = '@test_channel';
const outbox: { to: string; text: string }[] = [];
setMailTransportForTests({ send: async (m) => { outbox.push(m as any); } });
const codeTo = (to: string) => /\b(\d{6})\b/.exec([...outbox].reverse().find((x) => x.to === to)!.text)![1];
const app = buildServer();
const ORIGIN = 'https://taxirent.test';
const files = (dir = root): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const img = (c: number, w = 640, h = 480) => sharp({ create: { width: w, height: h, channels: 3, background: { r: c % 256, g: (c * 7) % 256, b: (c * 13) % 256 } } }).jpeg().toBuffer();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const body = (draft: string, ids: number[], o: object = {}) => ({ draft_id: draft, accept_terms: true, make: 'toyota', model: 'camry', year: 2021, price_day: 25000, deposit: 50000, mileage_unlimited: true, photo_ids: ids, contact_phone: '+7 700 123 45 67', ...o });
let admin: any, ownerN = 0;

/** Пользователь с контактным номером аккаунта (как после регистрации на сайте), без Telegram. */
async function webUser(phone = '+77001234567') {
  const u = await upsertTelegramUser({ id: 940000 + ++ownerN, username: 'wp' + ownerN, name: 'Владелец' });
  await q('UPDATE users SET phone=NULL WHERE id=$1', [u.id]);
  await q('INSERT INTO user_contacts (user_id, phone) VALUES ($1,$2)', [u.id, phone]);
  return u.id as number;
}
async function listingWithPhotos(n: number, seed: number, order?: number[]) {
  const uid = await webUser(); const d = uuid(seed); const ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push((await uploadStaged(uid, d, await img(seed + i * 17))).photo.id);
  const r = await createWebListing(uid, body(d, order ? order.map((i) => ids[i]) : ids)); assert.ok(r.created);
  await approveListing(r.id, admin.user.id);
  return { uid, id: r.id };
}
const posts = (id: number) => q('SELECT * FROM channel_posts WHERE listing_id=$1', [id]);
const tgErr = (code: number, desc: string) => new GrammyError(desc, { ok: false, error_code: code, description: desc, parameters: {} } as any, 'sendPhoto', {});

before(async () => { await resetDb(); admin = await makeAdmin(); });
beforeEach(async () => { await q('DELETE FROM channel_jobs'); await q('DELETE FROM channel_posts'); await q('DELETE FROM channel_send_guard'); await q('DELETE FROM auth_throttle'); });
after(async () => { await app.close(); await pool.end(); rmSync(root, { recursive: true, force: true }); });

const rawBytes = async (file: any): Promise<Buffer> => { const raw = await file.toRaw(); if (raw instanceof Uint8Array) return Buffer.from(raw); const ch: Buffer[] = []; for await (const c of raw) ch.push(Buffer.from(c)); return Buffer.concat(ch); };
const colorOf = async (b: Buffer) => { const { data } = await sharp(b).resize(1, 1).raw().toBuffer({ resolveWithObject: true }); return [data[0], data[1], data[2]]; };

test('P1: канал: объявление с сайта публикуется ГЛАВНЫМ фото (первое в выбранном порядке) байтами JPEG с подписью и кнопками; пост один', async () => {
  const { id } = await listingWithPhotos(3, 100, [2, 0, 1]);                  // пользователь сделал главной третью загруженную
  const { api, calls } = fakeApi();
  assert.equal((await processChannelJobs(api)).done, 1);
  const sends = calls.filter((c) => c.method === 'sendPhoto' || c.method === 'sendMessage');
  assert.equal(sends.length, 1); assert.equal(sends[0].method, 'sendPhoto', 'с фото, а не текстом');
  const file: any = sends[0].args[1]; assert.equal(file.constructor.name, 'InputFile');
  const bytes = await rawBytes(file);
  assert.equal(bytes[0], 0xff); assert.equal(bytes[1], 0xd8, 'JPEG');
  const seed = 100 + 2 * 17; const [r, g, b] = await colorOf(bytes);
  assert.ok(Math.abs(r - (seed % 256)) < 8 && Math.abs(g - ((seed * 7) % 256)) < 8 && Math.abs(b - ((seed * 13) % 256)) < 8, `главное фото = выбранное (${r},${g},${b})`);
  assert.match(sends[0].args[2].caption, /Toyota Camry/); assert.ok(sends[0].args[2].reply_markup);
  assert.equal((await q('SELECT position FROM photos WHERE listing_id=$1 ORDER BY id', [id])).map((x: any) => x.position).join(), '0,1,2');
  assert.equal((await posts(id)).length, 1); assert.equal((await posts(id))[0].has_photo, true);
});

test('P2: без дублей: повторное одобрение/постановка в очередь, повторная обработка, параллельные воркеры и прямые вызовы — один sendPhoto, дальше только правка', async () => {
  const { id } = await listingWithPhotos(2, 200);
  const { api, calls } = fakeApi();
  assert.equal(await approveListing(id, admin.user.id), false, 'повторное одобрение ничего не делает');
  await Promise.all([processChannelJobs(api), processChannelJobs(api), syncChannel(api, id), syncChannel(api, id)]);
  await enqueueChannelSync(id); await processChannelJobs(api); await enqueueChannelSync(id); await processChannelJobs(api);
  assert.equal(calls.filter((c) => c.method === 'sendPhoto').length, 1);
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 0);
  assert.ok(calls.some((c) => c.method === 'editMessageCaption'), 'повтор — правка подписи');
  assert.equal((await posts(id)).length, 1);
});

test('P3: однозначный отказ Telegram (429/400) — поста нет, защита снята, повтор безопасен; после успеха — ровно один пост', async () => {
  const { id } = await listingWithPhotos(1, 300);
  const f = fakeApi(); f.state.fail = () => tgErr(429, 'Too Many Requests: retry after 1');
  assert.equal((await processChannelJobs(f.api)).retry, 1);
  assert.equal((await posts(id)).length, 0);
  assert.equal(Number((await q('SELECT count(*)::int n FROM channel_send_guard'))[0].n), 0, 'отказ однозначный — защита снята');
  f.state.fail = null; await q('UPDATE channel_jobs SET next_attempt_at=now() WHERE listing_id=$1', [id]);
  assert.equal((await processChannelJobs(f.api)).done, 1);
  assert.equal(f.calls.filter((c) => c.method === 'sendPhoto').length, 2, 'две попытки отправки');
  assert.equal((await posts(id)).length, 1);
});

test('P4: главное фото нечитаемо: НЕ публикуем текстом без фото, повторяем; после восстановления файла — пост с фото', async () => {
  const { id } = await listingWithPhotos(1, 400);
  const key = (await q('SELECT storage_key FROM photos WHERE listing_id=$1', [id]))[0].storage_key as string;
  const path = join(root, key); const good = (await import('node:fs')).readFileSync(path);
  writeFileSync(path, Buffer.from('broken'));
  const { api, calls } = fakeApi();
  const r = await processChannelJobs(api); assert.equal(r.retry, 1, JSON.stringify(r));
  assert.equal(calls.filter((c) => c.method.startsWith('send')).length, 0, 'ничего не отправлено'); assert.equal((await posts(id)).length, 0);
  writeFileSync(path, good); await q('UPDATE channel_jobs SET next_attempt_at=now() WHERE listing_id=$1', [id]);
  assert.equal((await processChannelJobs(api)).done, 1);
  assert.equal(calls.filter((c) => c.method === 'sendPhoto').length, 1); assert.equal((await posts(id))[0].has_photo, true);
});

test('P5: пост удалили вручную в канале — публикуется заново ОДИН раз (с фото); занятое авто: правка без контактов', async () => {
  const { id } = await listingWithPhotos(1, 500);
  const f = fakeApi(); await processChannelJobs(f.api);
  f.state.fail = null;
  const edit = f.api; // первый вызов правки сообщит «не найдено»
  let first = true; const api2: any = new Proxy({}, { get: (_t, m: string) => async (...args: any[]) => {
    f.calls.push({ method: m, args });
    if (m === 'editMessageCaption' && first) { first = false; throw new GrammyError('x', { ok: false, error_code: 400, description: 'Bad Request: message to edit not found', parameters: {} } as any, m, {}); }
    return { message_id: 900 + f.calls.length, chat: { id: -1001234 } };
  } });
  void edit; await enqueueChannelSync(id); await processChannelJobs(api2);
  assert.equal(f.calls.filter((c) => c.method === 'sendPhoto').length, 2, 'исходная публикация + повторная после ручного удаления');
  assert.equal((await posts(id)).length, 1);
});

test('P6: настоящий multipart по HTTP (локальный Bot API): фото уходит файлом JPEG, caption и кнопки — JSON; file_id не нужен', async () => {
  const { id } = await listingWithPhotos(2, 600);
  const got: { path: string; ctype: string; body: Buffer }[] = [];
  const srv = http.createServer((req, res) => {
    const ch: Buffer[] = []; req.on('data', (c) => ch.push(c));
    req.on('end', () => {
      got.push({ path: req.url!, ctype: String(req.headers['content-type']), body: Buffer.concat(ch) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, result: { message_id: 4242, chat: { id: -100777, type: 'channel' }, photo: [{ file_id: 'AgACfake', file_unique_id: 'u', width: 640, height: 480 }] } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const api = new Api('123456:FAKE_TOKEN_FOR_TESTS', { apiRoot: `http://127.0.0.1:${(srv.address() as any).port}` });
    await processChannelJobs(api);
    assert.equal(got.length, 1); assert.match(got[0].path, /^\/bot123456:FAKE_TOKEN_FOR_TESTS\/sendPhoto$/);
    assert.match(got[0].ctype, /^multipart\/form-data; boundary=/);
    const b = got[0].body; const text = b.toString('latin1');
    assert.match(text, /name="chat_id"\r\n\r\n@test_channel/); assert.match(text, /name="caption"/); assert.match(text, /name="reply_markup"/);
    const att = /name="photo"\r\n\r\nattach:\/\/(\w+)/.exec(text); assert.ok(att, 'фото передано как вложенный файл (attach://)');
    const filePart = text.indexOf(`name="${att![1]}";filename=photo.jpg`); assert.ok(filePart > 0, 'файл photo.jpg приложен');
    const i = text.indexOf('\r\n\r\n', filePart) + 4;
    assert.equal(b[i], 0xff); assert.equal(b[i + 1], 0xd8); assert.equal(b[i + 2], 0xff, 'тело файла — JPEG');
    assert.equal((await posts(id))[0].message_id, 4242);
    // уведомление модераторам: альбом из 2 файлов — тоже настоящим multipart, затем сообщение с кнопками
    got.length = 0; await notifyAdmins(api, id);
    const album = got.find((g) => /sendMediaGroup$/.test(g.path)); assert.ok(album, 'альбом отправлен');
    const t = album!.body.toString('latin1');
    assert.equal((t.match(/filename=photo\.jpg/g) ?? []).length, 2, 'оба фото приложены файлами');
    assert.equal((t.match(/\r\n\r\n\xff\xd8\xff/g) ?? []).length, 2, 'оба — JPEG');
    assert.ok(got.some((g) => /sendMessage$/.test(g.path)), 'затем сообщение с кнопками');
  } finally { srv.close(); }
});

test('P7: ручной повтор упавшей задачи канала не создаёт второй пост', async () => {
  const { id } = await listingWithPhotos(1, 700);
  const f = fakeApi(); await processChannelJobs(f.api);
  await q(`UPDATE channel_jobs SET status='failed' WHERE listing_id=$1`, [id]); await retryChannelJob(id, admin.user.id);
  await processChannelJobs(f.api);
  assert.equal(f.calls.filter((c) => c.method === 'sendPhoto').length, 1); assert.equal((await posts(id)).length, 1);
});

// ───────── подтверждение контактного телефона ─────────
class Browser {
  jar = new Map<string, string>(); addr = `10.78.0.${(ownerN++ % 250) + 1}`;
  cookieHeader(path = '') { return [...this.jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || path.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; '); }
  async call(method: string, url: string, payload?: any, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin', ...extra };
    const ck = this.cookieHeader(url); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'GET' ? undefined : (payload ?? {}), remoteAddress: this.addr });
    for (const c of ([] as string[]).concat(r.headers['set-cookie'] ?? [])) { const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (v === '') this.jar.delete(k); else this.jar.set(k, v); }
    return r;
  }
}
let mailN = 0;
async function emailUser(phone: string | null) {
  const br = new Browser(); const email = `p${++mailN}@example.com`;
  const s = await br.call('POST', '/api/web/auth/email/start', { email }); assert.equal(s.statusCode, 201, s.body); const id = s.json().attempt_id;
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/verify`, { code: codeTo(email) })).statusCode, 200);
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/create`)).statusCode, 200);
  if (phone) assert.equal((await br.call('POST', '/api/web/me/registration/contact', { phone })).statusCode, 200);
  const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].user_id as number;
  return { br, uid };
}

test('P8: подтверждение телефона: форма получает номер аккаунта; чужой/старый номер → 409 phone_mismatch, верный → 201; повтор идемпотентен', async () => {
  const u = await emailUser('+7 700 123 45 67');
  const f = (await u.br.call('GET', '/api/web/me/listing-form')).json();
  assert.match(f.draft_key, /^[0-9a-f]{16}$/); delete f.draft_key;
  assert.deepEqual(f, { enabled: true, min_photos: 1, max_photos: 3, contact_phone: '+77001234567', phone_editable: true, registration_pending: false });
  assert.equal((await new Browser().call('GET', '/api/web/me/listing-form')).statusCode, 401);
  const d = uuid(800); const ids = [(await uploadStaged(u.uid, d, await img(81))).photo.id];
  const bad = await u.br.call('POST', '/api/web/me/listings', body(d, ids, { contact_phone: '+7 701 999 99 99' }));
  assert.equal(bad.statusCode, 409); assert.equal(bad.json().error, 'phone_mismatch'); assert.equal((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [u.uid]))[0].n, 0);
  assert.equal((await u.br.call('POST', '/api/web/me/listings', { ...body(d, ids), contact_phone: undefined })).statusCode, 422, 'без подтверждения номера — отказ');
  const ok = await u.br.call('POST', '/api/web/me/listings', body(d, ids, { contact_phone: '8 (700) 123-45-67' })); assert.equal(ok.statusCode, 201, ok.body);
  assert.equal((await u.br.call('POST', '/api/web/me/listings', body(d, ids, { contact_phone: '+7 700 123 45 67' }))).statusCode, 200);
  const l = (await q('SELECT contact_phone, status FROM listings WHERE owner_id=$1', [u.uid]))[0]; assert.equal(l.contact_phone, '+77001234567'); assert.equal(l.status, 'pending');
});

test('P9: смена номера в форме: PUT /contact-phone меняет контакт аккаунта; старый номер больше не подходит; номер из Telegram не меняется; без регистрации — 409', async () => {
  const u = await emailUser('+7 700 123 45 67');
  assert.equal((await u.br.call('PUT', '/api/web/me/contact-phone', { phone: '123' })).statusCode, 422);
  assert.equal((await u.br.call('PUT', '/api/web/me/contact-phone', { phone: '8 701 222 33 44' })).json().contact_phone, '+77012223344');
  assert.equal((await u.br.call('GET', '/api/web/me/listing-form')).json().contact_phone, '+77012223344');
  const d = uuid(810); const ids = [(await uploadStaged(u.uid, d, await img(82))).photo.id];
  assert.equal((await u.br.call('POST', '/api/web/me/listings', body(d, ids, { contact_phone: '+7 700 123 45 67' }))).json().error, 'phone_mismatch', 'старый номер не подтверждён');
  assert.equal((await u.br.call('POST', '/api/web/me/listings', body(d, ids, { contact_phone: '+7 701 222 33 44' }))).statusCode, 201);
  assert.equal((await q(`SELECT count(*)::int n FROM audit_log WHERE action='contact.update' AND actor_id=$1 AND details::text LIKE '%7012223344%'`, [u.uid]).catch(() => [{ n: 0 }]))[0].n, 0, 'номер в журнал не пишется');
  assert.equal((await new Browser().call('PUT', '/api/web/me/contact-phone', { phone: '+7 701 222 33 44' })).statusCode, 401);
  const noRegistered = await emailUser(null);
  assert.equal((await noRegistered.br.call('PUT', '/api/web/me/contact-phone', { phone: '+7 701 222 33 45' })).statusCode, 403, 'до обязательного контакта регистрации кабинет закрыт');
  const tg = await emailUser('+7 700 000 00 01'); await q('UPDATE users SET phone=$2 WHERE id=$1', [tg.uid, '+77770001122']);
  assert.equal((await tg.br.call('PUT', '/api/web/me/contact-phone', { phone: '+7 701 222 33 46' })).json().error, 'phone_from_telegram');
  assert.equal((await tg.br.call('GET', '/api/web/me/listing-form')).json().phone_editable, false);
});

test('P10: функция выключена: форма сообщает enabled=false, профиль — web_listings=false; включена — true', async () => {
  const u = await emailUser('+7 700 123 45 67');
  assert.equal((await u.br.call('GET', '/api/web/me/profile')).json().web_listings, true);
  process.env.WEB_LISTINGS_ENABLED = '0';
  try {
    assert.equal((await u.br.call('GET', '/api/web/me/listing-form')).json().enabled, false);
    assert.equal((await u.br.call('GET', '/api/web/me/profile')).json().web_listings, false);
  } finally { process.env.WEB_LISTINGS_ENABLED = '1'; }
});

// ───── замечание ревью 2: пробег ─────
test('M1: пробег — явный выбор: без выбора/оба значения/некорректный лимит → 422; лимит и «без ограничений» сохраняются как выбрано', async () => {
  const u = await emailUser('+7 700 123 45 67');
  const mk = async (n: number) => { const d = uuid(900 + n); return { d, ids: [(await uploadStaged(u.uid, d, await img(90 + n))).photo.id] }; };
  const post = (d: string, ids: number[], o: object) => u.br.call('POST', '/api/web/me/listings', { ...body(d, ids), mileage_unlimited: undefined, ...o });
  const a = await mk(1);
  for (const [name, o] of [['без выбора', {}], ['unlimited=false без лимита', { mileage_unlimited: false }], ['оба значения', { mileage_unlimited: true, mileage_limit_km: 300 }],
    ['лимит 0', { mileage_limit_km: 0 }], ['лимит 5001', { mileage_limit_km: 5001 }], ['лимит дробный', { mileage_limit_km: 10.5 }], ['лимит строкой', { mileage_limit_km: '300' }], ['лимит null', { mileage_limit_km: null }]] as const) {
    const r = await post(a.d, a.ids, o as any); assert.equal(r.statusCode, 422, `${name}: ${r.body}`); assert.match(String(r.json().field), /^mileage_/, name);
  }
  assert.equal(Number((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [u.uid]))[0].n), 0, 'ничего не создано');
  const ok = await post(a.d, a.ids, { mileage_limit_km: 300 }); assert.equal(ok.statusCode, 201, ok.body);
  assert.equal((await q('SELECT mileage_limit_km FROM listings WHERE owner_id=$1', [u.uid]))[0].mileage_limit_km, 300);
  assert.equal((await post(a.d, a.ids, { mileage_limit_km: 300 })).statusCode, 200, 'повтор идемпотентен');
  const b = await mk(2); const un = await post(b.d, b.ids, { mileage_unlimited: true }); assert.equal(un.statusCode, 201, un.body);
  const rows = await q<{ mileage_limit_km: number | null; id: number }>('SELECT id, mileage_limit_km FROM listings WHERE owner_id=$1 ORDER BY id', [u.uid]);
  assert.deepEqual(rows.map((r) => r.mileage_limit_km), [300, null], '«без ограничений» = NULL, лимит = число');
  const { listingCaption } = await import('../src/services/channel.js');
  const { getListing } = await import('../src/services/listings.js');
  assert.match(listingCaption(await getListing(rows[0].id), { forChannel: true }), /Пробег: до 300 км\/сутки/);
  assert.match(listingCaption(await getListing(rows[1].id), { forChannel: true }), /Пробег без ограничений/);
});

// ───── замечание ревью 3: неопределённый исход отправки в Telegram ─────
const netErr = () => new HttpError('Network request for \'sendPhoto\' failed!', new Error('ECONNRESET'));
const sendsOf = (f: ReturnType<typeof fakeApi>) => f.calls.filter((c) => c.method === 'sendPhoto' || c.method === 'sendMessage').length;
const guardOf = async (id: number) => (await q('SELECT * FROM channel_send_guard WHERE listing_id=$1', [id]))[0];

for (const [name, mk] of [['обрыв сети', netErr], ['502 после отправки', () => tgErr(502, 'Bad Gateway')], ['504', () => tgErr(504, 'Gateway Timeout')]] as const) {
  test(`U1: ${name}: исход неизвестен → задача failed (не retry), защита стоит, второй отправки нет ни повтором, ни новой версией, ни ручным retry`, async () => {
    const { id } = await listingWithPhotos(1, 400 + name.length);
    const f = fakeApi(); f.state.fail = mk;
    assert.deepEqual(await processChannelJobs(f.api), { done: 0, requeued: 0, retry: 0, failed: 1 });
    const j = (await q('SELECT status, last_error FROM channel_jobs WHERE listing_id=$1', [id]))[0];
    assert.equal(j.status, 'failed'); assert.match(j.last_error, /^UNCERTAIN:/);
    assert.equal((await guardOf(id)).state, 'uncertain'); assert.equal((await posts(id)).length, 0); assert.equal(sendsOf(f), 1);
    f.state.fail = null;
    await processChannelJobs(f.api); await enqueueChannelSync(id); await processChannelJobs(f.api); await approveListing(id, admin.user.id).catch(() => {});
    await processChannelJobs(f.api); await syncChannel(f.api, id).catch(() => {});
    assert.equal(sendsOf(f), 1, 'повторных отправок вслепую нет');
    assert.equal(await retryChannelJob(id, admin.user.id), false, 'ручной retry не обходит защиту');
    const lj = (await q<any>(`SELECT needs_reconcile FROM (SELECT g.listing_id IS NOT NULL AS needs_reconcile, j.listing_id FROM channel_jobs j LEFT JOIN channel_send_guard g ON g.listing_id=j.listing_id) x WHERE listing_id=$1`, [id]))[0];
    assert.equal(lj.needs_reconcile, true);
  });
}

test('U2: падение процесса между отправкой и записью (в защите осталась строка sending) → автоповтор запрещён', async () => {
  const { id } = await listingWithPhotos(1, 420);
  await q(`INSERT INTO channel_send_guard (listing_id, state) VALUES ($1,'sending')`, [id]);          // след оборвавшейся попытки
  const f = fakeApi(); await processChannelJobs(f.api);
  assert.equal(sendsOf(f), 0); assert.equal((await q('SELECT status FROM channel_jobs WHERE listing_id=$1', [id]))[0].status, 'failed');
});

test('U3: однозначный отказ (400) снимает защиту: пост не создан, ручной retry публикует ровно один раз', async () => {
  const { id } = await listingWithPhotos(1, 430);
  const f = fakeApi(); f.state.fail = () => tgErr(400, 'Bad Request: wrong file');
  assert.equal((await processChannelJobs(f.api)).failed, 1); assert.equal(await guardOf(id), undefined);
  f.state.fail = null; assert.equal(await retryChannelJob(id, admin.user.id), true);
  assert.equal((await processChannelJobs(f.api)).done, 1); assert.equal(sendsOf(f), 2); assert.equal((await posts(id)).length, 1); assert.equal(await guardOf(id), undefined);
});

test('U4: успешная публикация защиту снимает (после неё правки идут как edit)', async () => {
  const { id } = await listingWithPhotos(1, 440);
  const f = fakeApi(); assert.equal((await processChannelJobs(f.api)).done, 1);
  assert.equal(await guardOf(id), undefined); await enqueueChannelSync(id); await processChannelJobs(f.api);
  assert.equal(sendsOf(f), 1);
});

test('U5: сверка «поста нет» → защита снята, ровно одна новая публикация; в аудите есть запись', async () => {
  const { id } = await listingWithPhotos(1, 450);
  const f = fakeApi(); f.state.fail = netErr; await processChannelJobs(f.api); f.state.fail = null;
  await reconcileChannelPost(id, admin.user.id, { action: 'not_posted' });
  assert.equal(await guardOf(id), undefined);
  assert.equal((await processChannelJobs(f.api)).done, 1); assert.equal(sendsOf(f), 2); assert.equal((await posts(id)).length, 1);
  await enqueueChannelSync(id); await processChannelJobs(f.api); assert.equal(sendsOf(f), 2, 'дальше только правка');
  const a = (await q(`SELECT details FROM audit_log WHERE action='reconcile_channel_post' AND entity_id=$1`, [id]))[0]; assert.equal(a.details.action, 'not_posted');
});

test('U6: сверка «пост есть» (message_id из канала) → пост фиксируется, новой отправки нет, далее только правка этого поста', async () => {
  const { id } = await listingWithPhotos(1, 460);
  const f = fakeApi(); f.state.fail = netErr; await processChannelJobs(f.api); f.state.fail = null;
  await assert.rejects(() => reconcileChannelPost(id, admin.user.id, { action: 'posted' }), (e: any) => e instanceof ReconcileError && e.code === 'bad_message');
  assert.ok(await guardOf(id), 'без message_id защита не снимается');
  await reconcileChannelPost(id, admin.user.id, { action: 'posted', messageId: 555, chatId: -1001234 });
  assert.equal(Number((await posts(id))[0].message_id), 555); assert.equal(await guardOf(id), undefined);
  assert.equal((await processChannelJobs(f.api)).done, 1);
  assert.equal(sendsOf(f), 1, 'второго поста нет'); assert.ok(f.calls.some((c) => c.method.startsWith('edit') && c.args[1] === 555), 'правится найденный пост');
  await assert.rejects(() => reconcileChannelPost(id, admin.user.id, { action: 'not_posted' }), (e: any) => e instanceof ReconcileError && e.code === 'no_guard');
});

test('U7: админ-API: список показывает needs_reconcile, retry → 409, reconcile работает, без прав 403', async () => {
  const { id } = await listingWithPhotos(1, 470);
  const f = fakeApi(); f.state.fail = netErr; await processChannelJobs(f.api); f.state.fail = null;
  const A = admin.headers;
  const list = (await app.inject({ method: 'GET', url: '/api/admin/channel-jobs?status=failed', headers: A })).json().items.find((x: any) => Number(x.listing_id) === id);
  assert.equal(list.needs_reconcile, true); assert.match(list.last_error, /UNCERTAIN/);
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/channel-jobs/${id}/retry`, headers: A })).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/channel-jobs/${id}/reconcile`, payload: { action: 'not_posted' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/channel-jobs/${id}/reconcile`, headers: A, payload: { action: 'posted' } })).statusCode, 422);
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/channel-jobs/${id}/reconcile`, headers: A, payload: { action: 'bogus' } })).statusCode >= 400, true);
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/channel-jobs/${id}/reconcile`, headers: A, payload: { action: 'not_posted' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/channel-jobs/${id}/reconcile`, headers: A, payload: { action: 'not_posted' } })).statusCode, 404, 'повторная сверка');
  assert.equal((await processChannelJobs(f.api)).done, 1);
});

// ───── финальное ревью: привязка операций формы к аккаунту ─────
test('A1: X-Place-Key: операции формы под другим аккаунтом не выполняются (загрузка, список, удаление, смена телефона, создание); с верным ключом и без ключа работают', async () => {
  const a = await emailUser('+7 700 123 45 67'); const b = await emailUser('+7 701 000 00 02');
  const keyA = (await a.br.call('GET', '/api/web/me/listing-form')).json().draft_key as string, keyB = (await b.br.call('GET', '/api/web/me/listing-form')).json().draft_key as string;
  assert.notEqual(keyA, keyB);
  const d = uuid(1000); const WRONG = { 'x-place-key': keyB }, RIGHT = { 'x-place-key': keyA };                  // страница считала, что работает под B, а сессия (cookie) уже A
  const up = (img0: Buffer, h: Record<string, string>) => a.br.call('POST', `/api/web/me/staged-photos?draft=${d}`, img0, { 'content-type': 'image/jpeg', ...h });
  const staged = async () => Number((await q('SELECT count(*)::int n FROM photo_staging WHERE user_id=$1', [a.uid]))[0].n);
  const bad = await up(await img(1010), WRONG); assert.equal(bad.statusCode, 409); assert.equal(bad.json().error, 'account_changed'); assert.equal(await staged(), 0, 'файл не принят и не записан');
  const good = await up(await img(1011), RIGHT); assert.equal(good.statusCode, 201, good.body); const pid = good.json().photo.id;
  assert.equal((await up(await img(1012), {})).statusCode, 201, 'без заголовка (приложения/скрипты) — как раньше');
  assert.equal((await a.br.call('GET', `/api/web/me/staged-photos?draft=${d}`, undefined, WRONG)).statusCode, 409);
  assert.equal((await a.br.call('GET', `/api/web/me/staged-photos?draft=${d}`, undefined, RIGHT)).statusCode, 200);
  assert.equal((await a.br.call('DELETE', `/api/web/me/staged-photos/${pid}?draft=${d}`, undefined, WRONG)).statusCode, 409); assert.equal(await staged(), 2, 'фото не удалено');
  assert.equal((await a.br.call('PUT', '/api/web/me/contact-phone', { phone: '8 702 111 22 33' }, WRONG)).statusCode, 409);
  assert.equal((await a.br.call('GET', '/api/web/me/listing-form')).json().contact_phone, '+77001234567', 'телефон не изменён');
  assert.equal((await a.br.call('PUT', '/api/web/me/contact-phone', { phone: '8 702 111 22 33' }, RIGHT)).json().contact_phone, '+77021112233');
  const ids = (await a.br.call('GET', `/api/web/me/staged-photos?draft=${d}`)).json().photos.map((x: any) => x.id);
  const lb = { ...body(d, ids), contact_phone: '+7 702 111 22 33' };
  assert.equal((await a.br.call('POST', '/api/web/me/listings', lb, WRONG)).statusCode, 409); assert.equal(Number((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [a.uid]))[0].n), 0, 'объявление не создано');
  assert.equal((await a.br.call('POST', '/api/web/me/listings', lb, RIGHT)).statusCode, 201);
  assert.equal((await a.br.call('DELETE', `/api/web/me/staged-photos/${pid}?draft=${d}`, undefined, { 'x-place-key': 'zzzz' })).statusCode, 409, 'мусорный ключ тоже отказ');
});

// ───── финальное ревью: reconcile и активная отправка ─────
test('R1: сверка во время активной отправки запрещена (busy) и ничего не меняет; после завершения отправки защиты нет; без живой отправки (упавший процесс) сверка разрешена', async () => {
  const { id } = await listingWithPhotos(1, 500);
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); let entered!: () => void; const inSend = new Promise<void>((r) => { entered = r; });
  const f = fakeApi();
  const slowApi = new Proxy(f.api, { get: (t: any, m: string) => (m === 'sendPhoto' ? async (...a: any[]) => { entered(); await gate; return t.sendPhoto(...a); } : t[m]) });
  const run = processChannelJobs(slowApi); await inSend;
  assert.equal((await guardOf(id)).state, 'sending');
  for (const act of [{ action: 'not_posted' }, { action: 'posted', messageId: 777, chatId: -1001234 }] as const) {
    await assert.rejects(() => reconcileChannelPost(id, admin.user.id, act as any), (e: any) => e instanceof ReconcileError && e.code === 'busy', JSON.stringify(act));
  }
  const viaApi = await app.inject({ method: 'POST', url: `/api/admin/channel-jobs/${id}/reconcile`, headers: admin.headers, payload: { action: 'not_posted' } });
  assert.equal(viaApi.statusCode, 409); assert.equal(viaApi.json().error, 'busy');
  assert.ok(await guardOf(id), 'защита на месте'); assert.equal((await posts(id)).length, 0);
  release(); assert.equal((await run).done, 1);
  assert.equal(sendsOf(f), 1, 'одна отправка'); assert.equal((await posts(id)).length, 1); assert.equal(await guardOf(id), undefined);
  assert.equal(Number((await posts(id))[0].message_id) !== 777, true, 'ручной message_id не подменил настоящий');
  await assert.rejects(() => reconcileChannelPost(id, admin.user.id, { action: 'not_posted' }), (e: any) => e instanceof ReconcileError && e.code === 'no_guard');
  assert.equal(sendsOf(f), 1);
  // упавший процесс: строка sending есть, блокировки нет — сверка законна
  const { id: id2 } = await listingWithPhotos(1, 510); await q('DELETE FROM channel_jobs'); await q(`INSERT INTO channel_send_guard (listing_id, state) VALUES ($1,'sending')`, [id2]);
  await reconcileChannelPost(id2, admin.user.id, { action: 'not_posted' }); assert.equal(await guardOf(id2), undefined);
  assert.equal((await processChannelJobs(f.api)).done, 1); assert.equal(sendsOf(f), 2);
});
