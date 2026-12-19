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
import { unblockUser } from '../src/services/moderation.js';
import { closeReport, eraseUser, requestAccountDeletion, listReports } from '../src/services/compliance.js';
import { LocalPhotoStorage } from '../src/services/photoStorage.js';
import { uploadStaged } from '../src/services/photoStaging.js';
import { makeAdmin, resetDb } from './helpers.js';

// Требования Google Play: согласие с правилами, жалобы, запрос удаления аккаунта. Telegram и почта — имитация, БД — только тестовая.
const root = mkdtempSync(join(tmpdir(), 'play-compliance-'));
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
  assert.equal((await br.call('POST', `/api/web/auth/email/${id}/create`)).statusCode, 200);
  if (phone) assert.equal((await br.call('POST', '/api/web/me/registration/contact', { payload: { phone } })).statusCode, 200);
  const uid = (await q(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1`, [email]))[0].user_id as number;
  return { br, uid };
}
const stageSvc = async (uid: number, draft: string, n: number, seed: number) => { const ids: number[] = []; for (let i = 0; i < n; i++) ids.push((await uploadStaged(uid, draft, await img(seed + i * 11))).photo.id); return ids; };
const resetThrottle = () => q(`DELETE FROM auth_throttle`);
before(async () => { await resetDb(); });
beforeEach(async () => { clean(); await q('TRUNCATE photo_staging, listings RESTART IDENTITY CASCADE'); await resetThrottle(); sent.length = 0; process.env.WEB_LISTINGS_ENABLED = '1'; });

let seq = 0;
async function mk(u: { br: Browser; uid: number }, o: object = {}, terms = true) {
  const d = uuid(++seq); const ids = await stageSvc(u.uid, d, 1, 20 + seq * 3);
  const b: any = body(d, ids, o); if (!terms) delete b.accept_terms;
  return u.br.call('POST', '/api/web/me/listings', { payload: b });
}
const lid = (r: any) => r.json().listing.id as number;

test('P1: размещение без согласия с правилами отклоняется, с согласием — создаётся и фиксирует согласие', async () => {
  const u = await emailUser();
  const no = await mk(u, {}, false); assert.equal(no.statusCode, 422); assert.equal(no.json().field, 'accept_terms');
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, 0);
  const f = await mk(u, { accept_terms: false }); assert.equal(f.statusCode, 422, 'false не считается согласием');
  const ok = await mk(u); assert.equal(ok.statusCode, 201, ok.body);
  const c = await q(`SELECT doc, version FROM user_consents WHERE user_id=$1`, [u.uid]);
  assert.deepEqual(c.map((x: any) => x.doc), ['terms']);
  assert.equal((await mk(u)).statusCode, 201); assert.equal((await q(`SELECT count(*)::int n FROM user_consents WHERE user_id=$1`, [u.uid]))[0].n, 1, 'повторное согласие той же версии не плодит строки');
});

test('P2: жалобы на объявление и пользователя; дубль, самообращение, права, лимит; закрытие модератором', async () => {
  const owner = await emailUser(); const v = await emailUser('+7 701 222 33 44');
  const id = lid(await mk(owner));
  const post = (br: Browser, payload: any, headers?: Record<string, string>) => br.call('POST', '/api/web/reports', { payload, headers });
  assert.equal((await post(new Browser(), { listing_id: id, reason: 'fraud' })).statusCode, 401, 'без входа нельзя');
  assert.equal((await post(v.br, { listing_id: id, reason: 'fraud' }, { 'x-requested-with': '', origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' })).statusCode, 403, 'CSRF');
  assert.equal((await post(v.br, { listing_id: id, reason: 'bogus' })).statusCode, 422);
  assert.equal((await post(v.br, { listing_id: id, reason: 'other' })).statusCode, 422, '«Другое» требует описания');
  assert.equal((await post(v.br, { reason: 'fraud' })).statusCode, 422, 'нужна цель');
  assert.equal((await post(v.br, { listing_id: id, user_id: owner.uid, reason: 'fraud' })).statusCode, 422, 'только одна цель');
  assert.equal((await post(owner.br, { listing_id: id, reason: 'fraud' })).statusCode, 422, 'на своё объявление нельзя');
  assert.equal((await post(owner.br, { user_id: owner.uid, reason: 'spam' })).statusCode, 422, 'на себя нельзя');
  assert.equal((await post(v.br, { listing_id: 99999, reason: 'fraud' })).statusCode, 404);
  const a = await post(v.br, { listing_id: id, reason: 'fraud', details: 'просит предоплату' }); assert.equal(a.statusCode, 201, a.body);
  const dup = await post(v.br, { listing_id: id, reason: 'spam' }); assert.equal(dup.statusCode, 200); assert.equal(dup.json().created, false);
  const b = await post(v.br, { user_id: owner.uid, reason: 'illegal' }); assert.equal(b.statusCode, 201, b.body);
  const w = await emailUser('+7 702 333 44 55'); const ow = await post(w.br, { listing_id: id, owner: true, reason: 'fraud', details: 'обманул' }); assert.equal(ow.statusCode, 201, ow.body);
  assert.equal((await q(`SELECT target_user_id::int t, listing_id FROM reports WHERE details LIKE 'Объявление #%'`))[0].t, owner.uid);
  assert.equal((await post(v.br, { user_id: 424242, reason: 'illegal' })).statusCode, 404);
  const open = await listReports('open'); assert.equal(open.length, 3);
  const adm = (await makeAdmin()).user.id; // модерация — существующая: жалобу закрывает модератор, меры принимаются прежними blockListing/blockUser
  assert.equal(await closeReport(Number((open[0] as any).id), adm, 'resolved'), true);
  assert.equal(await closeReport(Number((open[0] as any).id), adm, 'rejected'), false, 'уже закрыта');
  assert.equal((await listReports('open')).length, 2); assert.equal((await listReports('resolved')).length, 1);
});

test('P3: 10 жалоб в час — предел', async () => {
  const owner = await emailUser(); const v = await emailUser('+7 701 222 33 44');
  const id = lid(await mk(owner));
  for (let i = 0; i < 10; i++) await q(`INSERT INTO reports (listing_id, reporter_id, reason, status) VALUES ($1,$2,'spam','resolved')`, [id, v.uid]);
  const r = await v.br.call('POST', '/api/web/reports', { payload: { listing_id: id, reason: 'fraud' } }); assert.equal(r.statusCode, 429);
});

test('P4: удаление аккаунта — запрос из кабинета закрывает вход, архивирует объявления, снимает пост; стирание обезличивает', async () => {
  const u = await emailUser(); const keep = await emailUser('+7 701 222 33 44');
  const a = lid(await mk(u)); const b = lid(await mk(u)); const other = lid(await mk(keep, { contact_phone: '+7 701 222 33 44' }));
  await q(`UPDATE listings SET status='active', published_at=now() WHERE id=ANY($1)`, [[a, b, other]]);
  await q('DELETE FROM channel_jobs');
  assert.equal((await u.br.call('POST', '/api/web/me/delete-account', { payload: {} })).statusCode, 422, 'без подтверждения нельзя');
  assert.equal((await new Browser().call('POST', '/api/web/me/delete-account', { payload: { confirm: true } })).statusCode, 401);
  const r = await u.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true } }); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().already, false);
  assert.equal((await u.br.call('GET', '/api/web/me')).statusCode, 401, 'сессия больше не действует');
  assert.equal((await u.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true } })).statusCode, 401);
  assert.deepEqual((await q(`SELECT status FROM listings WHERE owner_id=$1`, [u.uid])).map((x: any) => x.status), ['archived', 'archived']);
  assert.equal((await q(`SELECT status FROM listings WHERE id=$1`, [other]))[0].status, 'active', 'чужие объявления не затронуты');
  assert.deepEqual((await q(`SELECT listing_id FROM channel_jobs ORDER BY 1`)).map((x: any) => Number(x.listing_id)), [a, b], 'посты в канале сняты через очередь');
  assert.equal((await requestAccountDeletion(u.uid)).already, true, 'повтор идемпотентен');
  const adm = (await makeAdmin()).user.id;
  assert.equal(await unblockUser(u.uid, adm), false, 'аккаунт с запросом удаления разблокировать нельзя');
  assert.equal((await q('SELECT is_blocked FROM users WHERE id=$1', [u.uid]))[0].is_blocked, true);

  await q(`UPDATE users SET name='Иван Иванов', phone='+77001234567' WHERE id=$1`, [u.uid]);
  assert.equal(await eraseUser(u.uid, adm), true); assert.equal(await eraseUser(u.uid, adm), false);
  const x = (await q('SELECT name, phone, fleet_name FROM users WHERE id=$1', [u.uid]))[0]; assert.deepEqual(x, { name: null, phone: null, fleet_name: null });
  assert.equal((await q('SELECT count(*)::int n FROM auth_identities WHERE user_id=$1', [u.uid]))[0].n, 0);
  assert.equal((await q('SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1', [u.uid]))[0].n, 0);
  assert.equal((await q(`SELECT count(*)::int n FROM listings WHERE owner_id=$1 AND contact_phone IS NOT NULL`, [u.uid]))[0].n, 0);
  assert.equal((await q(`SELECT count(*)::int n FROM listings WHERE owner_id=$1`, [keep.uid]))[0].n, 1);
  assert.equal((await q('SELECT count(*)::int n FROM auth_identities WHERE user_id=$1', [keep.uid]))[0].n, 1, 'данные других пользователей целы');
  assert.ok((await q(`SELECT 1 FROM audit_log WHERE action='erase_user' AND entity_id=$1`, [u.uid])).length === 1);
  await assert.rejects(eraseUser(keep.uid, adm), /не найден/);
});

test('P5: администратор не может удалить аккаунт через кабинет', async () => {
  const u = await emailUser(); await q(`INSERT INTO user_roles (user_id, role) VALUES ($1,'admin') ON CONFLICT DO NOTHING`, [u.uid]);
  const r = await u.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true } }); assert.equal(r.statusCode, 409, r.body);
  assert.equal((await q('SELECT is_blocked FROM users WHERE id=$1', [u.uid]))[0].is_blocked, false);
});

test('P6: юридические страницы на месте, ссылки в подвале, согласие и жалоба подключены в клиенте', async () => {
  const { readFileSync } = await import('node:fs');
  const page = (p: string) => readFileSync(`site/${p}/index.html`, 'utf8');
  for (const p of ['privacy', 'terms', 'delete-account']) {
    const html = page(p); assert.match(html, /<h1>/); assert.ok(html.includes('/assets/js/doc.js?v='));
    for (const l of ['/privacy/', '/terms/', '/delete-account/']) assert.ok(html.includes(`href="${l}"`), `${p}: ссылка ${l} в подвале`);
  }
  assert.match(page('delete-account'), /30 дней/); assert.match(page('privacy'), /18 лет/);
  for (const p of ['', 'cars', 'car', 'account', 'place']) assert.ok(readFileSync(p ? `site/${p}/index.html` : 'site/index.html', 'utf8').includes('href="/delete-account/"'), `подвал ${p || 'главная'}`);
  const place = readFileSync('site/assets/js/place.js', 'utf8'); assert.ok(place.includes('accept_terms: true') && place.includes('!S.agree'));
  assert.ok(readFileSync('site/assets/js/car.js', 'utf8').includes('reportBlock('));
  assert.ok(readFileSync('site/assets/js/cabinet.js', 'utf8').includes('/api/web/me/delete-account'));
});
