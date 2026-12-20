import './env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { setMailTransportForTests } from '../src/services/mailer.js';
import { unblockUser } from '../src/services/moderation.js';
import { closeReport, eraseUser, processDeletionRequests, requestAccountDeletion, listReports } from '../src/services/compliance.js';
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
const delTok = async (br: Browser) => (await br.call('POST', '/api/web/me/delete-account/prepare')).json().token as string;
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

test('P4: удаление аккаунта — запрос закрывает вход, архивирует объявления, снимает пост; стирание обезличивает и удаляет только свои файлы', async () => {
  const u = await emailUser(); const keep = await emailUser('+7 701 222 33 44');
  const a = lid(await mk(u)); const b = lid(await mk(u)); const other = lid(await mk(keep, { contact_phone: '+7 701 222 33 44' }));
  await q(`UPDATE listings SET status='active', published_at=now(), description='звоните 8 700 000 00 00' WHERE id=ANY($1)`, [[a, b, other]]);
  await q('DELETE FROM channel_jobs');
  assert.equal((await u.br.call('POST', '/api/web/me/delete-account', { payload: {} })).statusCode, 422, 'без подтверждения нельзя');
  assert.equal((await new Browser().call('POST', '/api/web/me/delete-account', { payload: { confirm: true } })).statusCode, 401);
  const r = await u.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true, token: await delTok(u.br) } }); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().already, false);
  assert.equal((await u.br.call('GET', '/api/web/me')).statusCode, 401, 'сессия больше не действует');
  assert.deepEqual((await q(`SELECT status FROM listings WHERE owner_id=$1`, [u.uid])).map((x: any) => x.status), ['archived', 'archived']);
  assert.equal((await q(`SELECT status FROM listings WHERE id=$1`, [other]))[0].status, 'active', 'чужие объявления не затронуты');
  assert.deepEqual((await q(`SELECT listing_id FROM channel_jobs ORDER BY 1`)).map((x: any) => Number(x.listing_id)), [a, b], 'посты в канале сняты через очередь');
  assert.equal((await requestAccountDeletion(u.uid)).already, true, 'повтор идемпотентен');
  const adm = (await makeAdmin()).user.id;
  assert.equal(await unblockUser(u.uid, adm), false, 'аккаунт с запросом удаления разблокировать нельзя');

  // файлы: свои удаляются, чужие и общие — нет
  const mine = (await q(`SELECT storage_key, thumb_key, listing_id FROM photos WHERE listing_id=ANY($1)`, [[a, b]])) as any[];
  const theirs = (await q(`SELECT storage_key, thumb_key FROM photos WHERE listing_id=$1`, [other])) as any[];
  assert.equal(mine.length, 2); assert.equal(theirs.length, 1);
  const sharedKey = mine[0].storage_key as string;
  await q(`INSERT INTO photos (listing_id, storage_key, thumb_key, position, sha256, bytes, thumb_sha256, thumb_bytes) SELECT $1, storage_key, thumb_key, 5, sha256, bytes, thumb_sha256, thumb_bytes FROM photos WHERE listing_id=$2 AND storage_key=$3`, [other, mine[0].listing_id, sharedKey]);   // чужая запись ссылается на тот же файл
  const foreignKey = theirs[0].storage_key as string;
  await q(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1,'photo_remove','listing',$2,$3)`, [u.uid, a, { keys: [foreignKey] }]);   // «подложенный» путь чужого файла
  const staged = await stageSvc(u.uid, uuid(900), 1, 77); assert.equal(staged.length, 1);
  const keepStaged = await stageSvc(keep.uid, uuid(901), 1, 78); assert.equal(keepStaged.length, 1);
  const filesBefore = files().filter((f) => f.endsWith('.webp')).length;
  const stKeep = (await q('SELECT storage_key FROM photo_staging WHERE user_id=$1', [keep.uid]))[0].storage_key as string;
  await q(`UPDATE users SET name='Иван Иванов', phone='+77001234567' WHERE id=$1`, [u.uid]);
  await q(`INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1,$2)`, [u.uid, keep.uid]);

  assert.equal(await eraseUser(u.uid, adm), 'deferred', 'пока пост в канале не снят (задача в очереди) — откладывается');
  await q(`DELETE FROM channel_jobs`);                                                           // очередь отработала
  assert.equal(await eraseUser(u.uid, adm), 'erased'); assert.equal(await eraseUser(u.uid, adm), 'already');
  const all = files().map((f) => f.slice(root.length + 1));
  assert.ok(all.includes(sharedKey), 'файл, на который ссылается чужая запись, сохранён');
  assert.ok(all.includes(foreignKey), 'файл чужого объявления не удалён даже по подложенному ключу');
  assert.ok(all.includes(stKeep), 'черновик другого пользователя цел');
  assert.ok(all.includes(mine[1].storage_key) === false && all.includes(mine[1].thumb_key) === false, 'собственные файлы удалены');
  assert.ok(files().filter((f) => f.includes('/st/') && f.includes(`/${u.uid}/`)).length === 0, 'черновики пользователя удалены');
  assert.ok(files().filter((f) => f.endsWith('.webp')).length < filesBefore);
  assert.equal((await q('SELECT count(*)::int n FROM photos WHERE listing_id=ANY($1)', [[a, b]]))[0].n, 0);
  const x = (await q('SELECT name, phone, fleet_name FROM users WHERE id=$1', [u.uid]))[0]; assert.deepEqual(x, { name: null, phone: null, fleet_name: null });
  assert.equal((await q('SELECT count(*)::int n FROM auth_identities WHERE user_id=$1', [u.uid]))[0].n, 0);
  assert.equal((await q('SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1', [u.uid]))[0].n, 0);
  assert.equal((await q('SELECT count(*)::int n FROM user_blocks'))[0].n, 0);
  assert.equal((await q(`SELECT count(*)::int n FROM listings WHERE owner_id=$1 AND (contact_phone IS NOT NULL OR description IS NOT NULL OR fleet_terms IS NOT NULL)`, [u.uid]))[0].n, 0, 'в объявлениях нет текстов и контактов');
  assert.equal((await q(`SELECT count(*)::int n FROM listings WHERE owner_id=$1 AND status='archived'`, [u.uid]))[0].n, 2, 'обезличенные архивные записи остались');
  assert.equal((await q(`SELECT description FROM listings WHERE id=$1`, [other]))[0].description, 'звоните 8 700 000 00 00', 'чужое объявление не тронуто');
  assert.equal((await q('SELECT count(*)::int n FROM auth_identities WHERE user_id=$1', [keep.uid]))[0].n, 1, 'данные других пользователей целы');
  assert.equal((await q(`SELECT count(*)::int n FROM user_consents WHERE user_id=$1`, [u.uid]))[0].n, 1, 'доказательство согласия сохранено');
  const au = (await q(`SELECT details FROM audit_log WHERE action='erase_user' AND entity_id=$1`, [u.uid]))[0].details; assert.ok(au.files_removed >= 4 && au.files_kept >= 2); assert.equal(au.forced, false);
  await assert.rejects(eraseUser(keep.uid, adm), /не найден/);
});

test('P4b: автоисполнение — после льготного периода; пост в канале откладывает, через 14 дней — принудительно', async () => {
  const u = await emailUser(); const a = lid(await mk(u));
  await q(`UPDATE listings SET status='active' WHERE id=$1`, [a]);
  await requestAccountDeletion(u.uid);
  assert.deepEqual(await processDeletionRequests(), { erased: 0, deferred: 0, failed: 0 }, 'льготный период не прошёл');
  await q(`UPDATE account_deletion_requests SET requested_at = now() - interval '2 hours' WHERE user_id=$1`, [u.uid]);
  await q(`INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1, -100, 7, true)`, [a]);
  assert.deepEqual(await processDeletionRequests(), { erased: 0, deferred: 1, failed: 0 }, 'пост ещё в канале');
  await q(`DELETE FROM channel_posts`); await q(`DELETE FROM channel_jobs`);
  assert.deepEqual(await processDeletionRequests(), { erased: 1, deferred: 0, failed: 0 });
  assert.deepEqual(await processDeletionRequests(), { erased: 0, deferred: 0, failed: 0 }, 'повтор ничего не делает');
  assert.equal((await q(`SELECT erased_by FROM account_deletion_requests WHERE user_id=$1`, [u.uid]))[0].erased_by, null);
  // принудительно через 14 дней
  const w = await emailUser('+7 702 333 44 55'); const c = lid(await mk(w, { contact_phone: '+7 702 333 44 55' }));
  await requestAccountDeletion(w.uid); await q(`INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1, -100, 8, true)`, [c]);
  await q(`UPDATE account_deletion_requests SET requested_at = now() - interval '15 days' WHERE user_id=$1`, [w.uid]);
  assert.equal((await processDeletionRequests()).erased, 1);
  assert.equal((await q(`SELECT details FROM audit_log WHERE action='erase_user' AND entity_id=$1`, [w.uid]))[0].details.forced, true);
});

test('P4c: скрыть арендодателя — только для себя; каталог, карточка, контакты; снять; чужую запись снять нельзя', async () => {
  const owner = await emailUser(); const v = await emailUser('+7 701 222 33 44'); const w = await emailUser('+7 702 333 44 55');
  const id = lid(await mk(owner)); await q(`UPDATE listings SET status='active', published_at=now() WHERE id=$1`, [id]);
  const get = (br: Browser, url: string) => br.call('GET', url);
  const post = (br: Browser, payload: any) => br.call('POST', '/api/web/me/blocks', { payload });
  assert.equal((await post(new Browser(), { listing_id: id })).statusCode, 401);
  assert.equal((await post(v.br, { listing_id: id }, )).statusCode, 201);
  assert.equal((await post(owner.br, { listing_id: id })).statusCode, 422, 'себя скрыть нельзя');
  assert.equal((await post(v.br, { listing_id: 999999 })).statusCode, 404);
  assert.equal((await post(v.br, { listing_id: 'x' })).statusCode, 422);
  assert.equal((await post(v.br, { listing_id: id })).statusCode, 200, 'повтор идемпотентен');
  assert.equal((await get(v.br, '/api/listings')).json().total, 0, 'в каталоге у скрывшего пусто');
  assert.equal((await get(v.br, `/api/listings/${id}`)).statusCode, 404);
  assert.equal((await v.br.call('POST', `/api/listings/${id}/contact`, { payload: { kind: 'call' } })).statusCode, 404, 'контакт скрытого недоступен');
  assert.equal((await get(w.br, '/api/listings')).json().total, 1, 'другим пользователям видно');
  assert.equal((await get(new Browser(), '/api/listings')).json().total, 1, 'гостю видно');
  assert.equal((await get(w.br, `/api/listings/${id}`)).statusCode, 200);
  assert.equal((await w.br.call('POST', `/api/listings/${id}/contact`, { payload: { kind: 'call' } })).statusCode, 200);
  const list = (await get(v.br, '/api/web/me/blocks')).json().items; assert.equal(list.length, 1); assert.ok(!JSON.stringify(list).includes('owner_id'));
  assert.equal((await w.br.call('DELETE', `/api/web/me/blocks/${list[0].id}`)).statusCode, 404, 'чужую запись снять нельзя');
  assert.equal((await v.br.call('DELETE', `/api/web/me/blocks/${list[0].id}`)).statusCode, 200);
  assert.equal((await get(v.br, '/api/listings')).json().total, 1, 'после снятия объявление снова видно');
  assert.equal((await get(v.br, `/api/listings/${id}`)).statusCode, 200);
});

test('P5: администратор не может удалить аккаунт через кабинет', async () => {
  const u = await emailUser(); await q(`INSERT INTO user_roles (user_id, role) VALUES ($1,'admin') ON CONFLICT DO NOTHING`, [u.uid]);
  const r = await u.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true, token: await delTok(u.br) } }); assert.equal(r.statusCode, 409, r.body);
  assert.equal((await q('SELECT is_blocked FROM users WHERE id=$1', [u.uid]))[0].is_blocked, false);
});

test('P6: юридические страницы на месте, ссылки в подвале, согласие и жалоба подключены в клиенте', async () => {
  const { readFileSync } = await import('node:fs');
  const page = (p: string) => readFileSync(`site/${p}/index.html`, 'utf8');
  for (const p of ['privacy', 'terms', 'delete-account']) {
    const html = page(p); assert.match(html, /<h1>/); assert.ok(html.includes('/assets/js/doc.js?v='));
    for (const l of ['/privacy/', '/terms/', '/delete-account/']) assert.ok(html.includes(`href="${l}"`), `${p}: ссылка ${l} в подвале`);
  }
  assert.match(page('delete-account'), /30 дней/); for (const n of ['privacy', 'terms', 'delete-account', 'cars']) assert.match(page(n), /taxirent\.kz@gmail\.com/, n); assert.match(page('privacy'), /18 лет/);
  for (const p of ['', 'cars', 'car', 'account', 'place']) assert.ok(readFileSync(p ? `site/${p}/index.html` : 'site/index.html', 'utf8').includes('href="/delete-account/"'), `подвал ${p || 'главная'}`);
  const place = readFileSync('site/assets/js/place.js', 'utf8'); assert.ok(place.includes('accept_terms: true') && place.includes('!S.agree'));
  assert.ok(readFileSync('site/assets/js/car.js', 'utf8').includes('reportBlock('));
  assert.ok(readFileSync('site/assets/js/cabinet.js', 'utf8').includes('/api/web/me/delete-account'));
});


// ───── блокеры аудита a4fffd4 ─────
test('P7: подтверждение удаления привязано к аккаунту и сессии; без метки, чужая, просроченная, после смены сессии — не удаляет', async () => {
  const a = await emailUser(); const b = await emailUser('+7 701 555 66 77');
  const tokA = await delTok(a.br);
  assert.equal((await a.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true } })).statusCode, 409, 'без метки');
  assert.equal((await a.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true, token: 'x.y' } })).statusCode, 409, 'мусор');
  assert.equal((await b.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true, token: tokA } })).statusCode, 409, 'метка другого аккаунта');
  assert.equal((await new Browser().call('POST', '/api/web/me/delete-account/prepare')).statusCode, 401);
  // смена сессии в той же «вкладке»: новый вход другим аккаунтом, старая метка
  const cookiesA = new Map(a.br.jar); a.br.jar = new Map(b.br.jar);                 // вкладка теперь под аккаунтом B
  assert.equal((await a.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true, token: tokA } })).statusCode, 409, 'метка A не удаляет B после смены сессии');
  assert.equal((await q('SELECT count(*)::int n FROM account_deletion_requests WHERE user_id=ANY($1)', [[a.uid, b.uid]]))[0].n, 0);
  a.br.jar = cookiesA;
  // просроченная
  const { issueDeletionConfirmation, checkDeletionConfirmation } = await import('../src/services/compliance.js');
  const old = issueDeletionConfirmation(a.uid, 'sess', Date.now() - 11 * 60_000).token;
  assert.equal(checkDeletionConfirmation(old, a.uid, 'sess'), false); assert.equal(checkDeletionConfirmation(issueDeletionConfirmation(a.uid, 'sess').token, a.uid, 'sess'), true);
  assert.equal(checkDeletionConfirmation(issueDeletionConfirmation(a.uid, 'sess').token, a.uid, 'other'), false);
  assert.equal((await a.br.call('POST', '/api/web/me/delete-account', { payload: { confirm: true, token: tokA } })).statusCode, 200, 'своя метка в своей сессии работает');
});

test('P8: запрос удаления отзывает сессии и токены явно (держится и без is_blocked — откат на прежний сервер)', async () => {
  const u = await emailUser();
  assert.ok((await q('SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL', [u.uid]))[0].n >= 1);
  await requestAccountDeletion(u.uid);
  assert.equal((await q('SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL', [u.uid]))[0].n, 0);
  await q('UPDATE users SET is_blocked=false WHERE id=$1', [u.uid]);                 // даже случайная разблокировка не оживляет старую сессию
  assert.equal((await u.br.call('GET', '/api/web/me')).statusCode, 401);
});

test('P9: ошибка удаления файла — erased_at не ставится, данные и ключи остаются, повтор добивает', async () => {
  const u = await emailUser(); const a = lid(await mk(u));
  await q(`UPDATE listings SET status='active' WHERE id=$1`, [a]); await q('DELETE FROM channel_jobs');
  await requestAccountDeletion(u.uid); await q('DELETE FROM channel_jobs');
  const adm = (await makeAdmin()).user.id;
  const keys = (await q('SELECT storage_key FROM photos WHERE listing_id=$1', [a])).map((x: any) => x.storage_key as string);
  assert.ok(keys.length >= 1);
  const { photoStorage } = await import('../src/services/photoStorage.js');
  const st: any = photoStorage(); const realDelete = st.delete.bind(st);
  st.delete = async () => { throw new Error('io'); };
  try {
    assert.equal(await eraseUser(u.uid, adm), 'files_failed');
    assert.equal((await q('SELECT erased_at FROM account_deletion_requests WHERE user_id=$1', [u.uid]))[0].erased_at, null, 'erased_at не выставлен');
    assert.equal((await q('SELECT count(*)::int n FROM photos WHERE listing_id=$1', [a]))[0].n, keys.length, 'строки с ключами сохранены для повтора');
    assert.deepEqual(await processDeletionRequests(), { erased: 0, deferred: 0, failed: 0 }, 'льготный период ещё идёт');
  } finally { st.delete = realDelete; }
  assert.equal(await eraseUser(u.uid, adm), 'erased', 'после починки хранилища повтор завершает очистку');
  assert.ok(!files().some((f) => keys.some((k) => f.endsWith(k))), 'файлов не осталось');
  assert.ok((await q('SELECT erased_at FROM account_deletion_requests WHERE user_id=$1', [u.uid]))[0].erased_at);
});

test('P10: принудительное стирание не теряет ссылку на пост канала: запись остаётся, пост ставится в очередь снятия, админ уведомлён', async () => {
  const u = await emailUser(); const a = lid(await mk(u));
  await q(`UPDATE listings SET status='active' WHERE id=$1`, [a]);
  await requestAccountDeletion(u.uid); await q('DELETE FROM channel_jobs');
  await q(`INSERT INTO channel_posts (listing_id, chat_id, message_id, has_photo) VALUES ($1, -100, 7, true)`, [a]);
  await q(`UPDATE account_deletion_requests SET requested_at = now() - interval '15 days' WHERE user_id=$1`, [u.uid]);
  await makeAdmin(700777);
  sent.length = 0;
  assert.equal((await processDeletionRequests(20, fakeApi)).erased, 1);
  assert.equal((await q('SELECT count(*)::int n FROM channel_posts WHERE listing_id=$1', [a]))[0].n, 1, 'ссылка на пост сохранена');
  assert.equal((await q('SELECT count(*)::int n FROM channel_jobs WHERE listing_id=$1', [a]))[0].n, 1, 'снятие поста в очереди');
  assert.deepEqual((await q(`SELECT details FROM audit_log WHERE action='erase_user' AND entity_id=$1`, [u.uid]))[0].details.channel_posts_pending, [a]);
  assert.equal((await q('SELECT description, contact_phone FROM listings WHERE id=$1', [a]))[0].description, null, 'объявление обезличено');
  assert.ok(sent.some((m) => m.method === 'sendMessage' && m.args[0] === 700777 && /Пост канала остался/.test(String(m.args[1]))), 'администратору отправлено уведомление');
});

test('P11: пока идёт резервное копирование (метка в корне медиа), файлы не удаляются; устаревшая метка не блокирует', async () => {
  const u = await emailUser(); const a = lid(await mk(u));
  await q(`UPDATE listings SET status='active' WHERE id=$1`, [a]); await requestAccountDeletion(u.uid); await q('DELETE FROM channel_jobs');
  const adm = (await makeAdmin()).user.id; const lock = join(root, '.backup-in-progress');
  const { writeFileSync, utimesSync, unlinkSync } = await import('node:fs');
  writeFileSync(lock, ''); const before = files().length;
  assert.equal(await eraseUser(u.uid, adm), 'deferred', 'идёт бэкап — откладываем');
  assert.equal(files().length, before, 'ни один файл не тронут');
  const old = new Date(Date.now() - 4 * 3600_000); utimesSync(lock, old, old);
  assert.equal(await eraseUser(u.uid, adm), 'erased', 'метка старше 3 часов — оборванный бэкап не блокирует навсегда');
  try { unlinkSync(lock); } catch { /* уже нет */ }
  const sh = readFileSync('deploy/work/backup-set.sh', 'utf8'); assert.match(sh, /\.backup-in-progress/); assert.match(sh, /rm -f "\$MEDIA_LOCK"/);
});

test('P12: тестовое объявление (SEO_EXCLUDE_LISTING_IDS) скрыто из публичного API, каталога и карточки; реальное — нет', async () => {
  const u = await emailUser(); const a = lid(await mk(u)); const b = lid(await mk(u));
  await q(`UPDATE listings SET status='active', published_at=now() WHERE id=ANY($1)`, [[a, b]]);
  const prev = config.seoExcludeListingIds;
  try {
    (config as any).seoExcludeListingIds = [a];
    assert.equal((await app.inject({ method: 'GET', url: `/api/listings/${a}` })).statusCode, 404); assert.equal((await app.inject({ method: 'GET', url: `/api/listings/${b}` })).statusCode, 200);
    const items = (await app.inject({ method: 'GET', url: '/api/listings' })).json().items.map((x: any) => x.id);
    assert.ok(!items.includes(a) && items.includes(b));
    assert.equal((await app.inject({ method: 'GET', url: `/car/?id=${a}` })).statusCode, 404);
  } finally { (config as any).seoExcludeListingIds = prev; }
});

test('P15: исключённое объявление закрыто на ВСЕХ публичных поверхностях: фото, миниатюра, просмотры, контакт, избранное, справочник марок; владелец и админ его видят', async () => {
  const L = await import('../src/services/listings.js');
  const u = await emailUser(); const a = lid(await mk(u)); const b = lid(await mk(u));
  await q(`UPDATE listings SET status='active', published_at=now(), contact_phone='+77011112233' WHERE id=ANY($1)`, [[a, b]]);
  const pa = (await q(`SELECT id FROM photos WHERE listing_id=$1 ORDER BY id LIMIT 1`, [a]))[0].id, pb = (await q(`SELECT id FROM photos WHERE listing_id=$1 ORDER BY id LIMIT 1`, [b]))[0].id;
  const prev = config.seoExcludeListingIds;
  try {
    (config as any).seoExcludeListingIds = [a];
    assert.equal(await L.getPhoto(pa), null, 'фото исключённого'); assert.ok(await L.getPhoto(pb), 'фото обычного отдаётся');
    assert.ok(await L.getPhoto(pa, true), 'админка (any=true) видит фото исключённого');
    assert.ok(await L.getOwnPhoto(pa, u.uid), 'владелец видит своё фото');
    assert.equal((await app.inject({ method: 'GET', url: `/api/photos/${pa}` })).statusCode, 404); assert.equal((await app.inject({ method: 'GET', url: `/api/photos/${pa}/thumb` })).statusCode, 404);
    assert.equal(await L.recordView(a, '1.2.3.4', 'Mozilla/5.0 test-browser'), false, 'просмотр исключённого не считается'); assert.equal(await L.recordView(b, '1.2.3.4', 'Mozilla/5.0 test-browser'), true);
    assert.equal(await L.getContactLink(a, { kind: 'whatsapp' }), null, 'контакт исключённого не выдаётся'); assert.ok(await L.getContactLink(b, { kind: 'whatsapp' }));
    assert.equal((await app.inject({ method: 'POST', url: `/api/listings/${a}/contact`, payload: { kind: 'call' } })).statusCode, 404);
    assert.equal(await L.addFavorite(u.uid, a), false); assert.equal(await L.addFavorite(u.uid, b), true);
    await q('INSERT INTO favorites (user_id, listing_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [u.uid, a]);
    assert.deepEqual((await L.listFavorites(u.uid)).map((x: any) => Number(x.id)), [b], 'в избранном исключённого нет');
    const nBefore = (await L.getMeta()).makes.reduce((s: number, m: any) => s + m.n, 0); assert.equal(nBefore, 1, 'справочник марок считает только неисключённые');
    const own = await L.getOwnListing(a, u.uid); assert.ok(own, 'владелец видит объявление в кабинете');
  } finally { (config as any).seoExcludeListingIds = prev; }
});

test('P13: trustProxy — один прыжок: IP берётся из последней записи X-Forwarded-For (дописанной nginx), подделка клиента не действует', async () => {
  const { default: Fastify } = await import('fastify');
  const mk1 = (tp: any) => { const f = Fastify({ trustProxy: tp }); f.get('/ip', async (r) => ({ ip: r.ip })); return f; };
  const one = mk1('loopback,linklocal,uniquelocal');
  const r = await one.inject({ method: 'GET', url: '/ip', remoteAddress: '172.18.0.1', headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' } });   // клиент прислал 6.6.6.6, nginx дописал настоящий 203.0.113.9
  assert.equal(r.json().ip, '203.0.113.9');
  const all = mk1(true); assert.equal((await all.inject({ method: 'GET', url: '/ip', remoteAddress: '172.18.0.1', headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' } })).json().ip, '6.6.6.6', 'прежняя настройка (true) принимала подделку — это и исправлено');
  const src = readFileSync('src/config.ts', 'utf8'); assert.match(src, /TRUST_PROXY === 'true' \? 'loopback,linklocal,uniquelocal'/);
  const cfgTp = (await import('../src/config.js')).config.trustProxy; assert.ok(cfgTp === false || cfgTp !== true, 'в конфигурации нет «доверять всем»');
});

test('P14: Android — валидация URI файлового диалога: только content://, лимит, ClipData сохранён', async () => {
  const j = readFileSync('android/app/src/main/java/kz/taxirent/app/MainActivity.java', 'utf8');
  assert.match(j, /"content"\.equals\(u\.getScheme\(\)\)/); assert.match(j, /MAX_FILES = 10/);
  assert.match(j, /getClipData\(\)[\s\S]{0,200}getItemAt/); assert.match(j, /safeUris\(out, ownPackage\)/); assert.match(j, /safeUris\(java\.util\.Arrays\.asList\(pr\), getPackageName\(\)\)/);
});
