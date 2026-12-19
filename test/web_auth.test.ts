import './env.js';
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q } from '../src/db.js';
import { config } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import { confirmChallengeByBot } from '../src/services/telegramLogin.js';
import { upsertTelegramUser, createCarListing } from '../src/services/listings.js';
import { approveListing, blockUser } from '../src/services/moderation.js';
import { setAuthClockOffset } from '../src/services/clock.js';
import { revokeAllSessions } from '../src/services/sessions.js';
import Fastify from 'fastify';
import { serializeCookie, rotationRequestId, csrfOk, setSessionCookies, clearSessionCookies, setPollCookie, clearPollCookie } from '../src/api/webAuth.js';
import { car, makeAdmin, resetDb } from './helpers.js';

config.botToken = '123456:FAKE_TOKEN_FOR_TESTS'; config.botUsername = 'taxirent_test_bot';
const app = buildServer();
const ORIGIN = 'https://taxirent.test';
let ipn = 1, tgSeq = 9_800_000;
const ip = () => `10.88.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;

/** Мини-«браузер» с хранилищем cookie (учитывает Max-Age=0 как удаление). */
class Browser {
  jar = new Map<string, string>(); addr = ip();
  cookieHeader(path: string) {
    return [...this.jar.entries()].filter(([k]) => !(k === 'tr_rt' || k.startsWith('tr_pc_')) || path.startsWith('/api/web/auth')).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  /** Как call, но Set-Cookie применяется позже (apply): моделирует ответ, дошедший до браузера после более новых запросов. */
  async callLater(method: string, url: string, o: { payload?: any; headers?: Record<string, string>; csrf?: boolean } = {}) {
    const headers: Record<string, string> = { ...(o.csrf === false ? {} : { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin' }), ...(o.headers ?? {}) };
    const ck = this.cookieHeader(url); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'POST' ? (o.payload ?? {}) : undefined, remoteAddress: this.addr });
    return { r, apply: () => this.applyCookies(r) };
  }
  applyCookies(r: any) {
    const sc = r.headers['set-cookie']; for (const c of ([] as string[]).concat(sc ?? [])) {
      const [kv, ...attrs] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (attrs.some((a) => /^\s*Max-Age=0$/i.test(a)) || v === '') this.jar.delete(k); else this.jar.set(k, v);
    }
  }
  async call(method: string, url: string, o: { payload?: any; headers?: Record<string, string>; csrf?: boolean } = {}) {
    const headers: Record<string, string> = { ...(o.csrf === false ? {} : { origin: ORIGIN, 'x-requested-with': 'taxirent-web', 'sec-fetch-site': 'same-origin' }), ...(o.headers ?? {}) };
    const ck = this.cookieHeader(url); if (ck) headers.cookie = ck;
    const r = await app.inject({ method: method as any, url, headers, payload: method === 'POST' ? (o.payload ?? {}) : undefined, remoteAddress: this.addr });
    const sc = r.headers['set-cookie']; for (const c of ([] as string[]).concat(sc ?? [])) {
      const [kv, ...attrs] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (attrs.some((a) => /^\s*Max-Age=0$/i.test(a)) || v === '') this.jar.delete(k); else this.jar.set(k, v);
    }
    return r;
  }
  async startLogin() { const r = await this.call('POST', '/api/web/auth/challenge'); return { r, b: r.json() }; }
  poll = (id: string) => this.call('POST', `/api/web/auth/challenge/${id}/poll`);
  async login(tg: number, name = 'Тест Пользователь') {
    await upsertTelegramUser({ id: tg, username: 'u' + tg, name });
    const { b } = await this.startLogin();
    assert.equal((await confirmChallengeByBot(b.challenge_id, tg, b.match_number)).result, 'confirmed');
    const p = await this.poll(b.challenge_id); assert.equal(p.json().status, 'ok');
    return b;
  }
}
const newTg = () => ++tgSeq;
const setCookies = (r: any) => ([] as string[]).concat(r.headers['set-cookie'] ?? []);

before(async () => { await resetDb(); });
afterEach(() => setAuthClockOffset(0));
after(async () => { await app.close(); await pool.end(); });

test('1/21: новый пользователь входит через бота; cookie HttpOnly, токены не в теле ответа, no-store', async () => {
  const br = new Browser(); const tg = newTg();
  const { r, b } = await br.startLogin();
  assert.equal(r.statusCode, 201); assert.equal(r.headers['cache-control'], 'no-store');
  assert.ok(!('poll_secret' in b) && !JSON.stringify(b).includes('secret'), 'секрет опроса не отдаётся JavaScript');
  assert.match(b.deep_link, /^https:\/\/t\.me\/taxirent_test_bot\?start=/); assert.equal(typeof b.match_number, 'number'); assert.equal(b.expires_in, 300);
  assert.equal((await br.poll(b.challenge_id)).json().status, 'pending');
  await upsertTelegramUser({ id: tg, username: 'newbie', name: 'Новичок' });
  await confirmChallengeByBot(b.challenge_id, tg, b.match_number);
  const p = await br.poll(b.challenge_id);
  assert.deepEqual(p.json(), { status: 'ok' });
  assert.ok(!/access|refresh|rt_|eyJ/.test(p.body), 'в теле нет токенов');
  const cs = setCookies(p);
  const at = cs.find((c) => c.startsWith('tr_at='))!, rt = cs.find((c) => c.startsWith('tr_rt='))!, hint = cs.find((c) => c.startsWith('tr_s='))!;
  for (const c of [at, rt]) assert.match(c, /HttpOnly/); assert.match(at, /Path=\/api;/); assert.match(rt, /Path=\/api\/web\/auth;/);
  assert.match(at + rt, /SameSite=Strict/); assert.ok(!/Domain=/i.test(at + rt));
  assert.ok(!/HttpOnly/.test(hint) && /tr_s=1/.test(hint), 'подсказка tr_s не секрет');
  const s = (await br.call('GET', '/api/web/session')).json();
  assert.equal(s.authenticated, true); assert.equal(s.user.name, 'Новичок'); assert.equal(JSON.stringify(s).includes('phone'), false);
});

test('production-флаги cookie: Secure + HttpOnly + SameSite=Strict + Path, без Domain', () => {
  const c = serializeCookie('tr_at', 'x', { path: '/api', maxAgeSec: 900, secure: true });
  assert.equal(c, 'tr_at=x; Path=/api; SameSite=Strict; Max-Age=900; HttpOnly; Secure');
});

test('2/3/4/5: существующий владелец из бота входит БЕЗ дубликата и видит своё объявление; чужого не видит; аноним — 401', async () => {
  const admin = await makeAdmin(); const tg = newTg();
  const owner = await upsertTelegramUser({ id: tg, username: 'own', name: 'Владелец' });
  const id = await createCarListing(owner.id, car({ model: 'camry', contactPhone: '+77010000001' })); await approveListing(id, admin.user.id);
  const other = await upsertTelegramUser({ id: newTg(), username: 'oth', name: 'Другой' });
  await createCarListing(other.id, car({ model: 'foreign' }));
  const usersBefore = (await q('SELECT count(*)::int n FROM users'))[0].n, listBefore = (await q('SELECT count(*)::int n FROM listings'))[0].n;
  const br = new Browser(); await br.login(tg, 'Владелец');
  assert.equal((await q('SELECT count(*)::int n FROM users'))[0].n, usersBefore, 'новый пользователь не создан');
  assert.equal((await q('SELECT count(*)::int n FROM listings'))[0].n, listBefore, 'объявление не дублируется');
  const L = (await br.call('GET', '/api/web/me/listings')).json();
  assert.equal(L.total, 1); assert.equal(L.items[0].id, id); assert.equal(L.items[0].status_label, 'Свободна'); assert.equal(L.items[0].public_url, `/car/?id=${id}`);
  const dto = JSON.stringify(L); for (const bad of ['owner_id', 'contact', '77010000001', 'tg_', 'telegram', 'foreign']) assert.ok(!dto.includes(bad), bad);
  assert.deepEqual(Object.keys(L.items[0]).sort(), ['actions', 'channel_url', 'city', 'id', 'make', 'model', 'needs_review', 'photo_url', 'price_day', 'price_month', 'price_week', 'public_url', 'reject_reason', 'status', 'status_label', 'title', 'updated_at', 'version', 'views', 'year']);
  const anon = new Browser();
  for (const u of ['/api/web/me', '/api/web/me/listings', '/api/web/me/photos/1']) assert.equal((await anon.call('GET', u)).statusCode, 401);
  assert.equal((await anon.call('GET', '/api/web/session')).json().authenticated, false);
  assert.equal((await anon.call('GET', '/api/web/me/listings?owner_id=' + owner.id)).statusCode, 401);
  const me = (await br.call('GET', '/api/web/me?owner_id=' + other.id)).json();
  assert.deepEqual(Object.keys(me).sort(), ['initials', 'name', 'phone', 'providers']); assert.deepEqual(me.providers, ['telegram']);
  const L2 = (await br.call('GET', `/api/web/me/listings?owner_id=${other.id}`)).json();     // owner_id клиента игнорируется
  assert.equal(L2.items.every((x: any) => x.id === id), true);
});

test('статусы на русском, фото неопубликованных — защищённая выдача владельцу; пагинация ограничена', async () => {
  const tg = newTg(); const owner = await upsertTelegramUser({ id: tg, username: 'st', name: 'Ст' });
  const ids: Record<string, number> = {};
  for (const st of ['pending', 'active', 'rented', 'paused', 'rejected', 'blocked']) { ids[st] = await createCarListing(owner.id, car({ model: st })); await q(`UPDATE listings SET status=$2 WHERE id=$1`, [ids[st], st]); await q(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'F',0)`, [ids[st]]); }
  const arch = await createCarListing(owner.id, car({ model: 'arch' })); await q(`UPDATE listings SET status='archived' WHERE id=$1`, [arch]);
  const br = new Browser(); await br.login(tg);
  const L = (await br.call('GET', '/api/web/me/listings')).json();
  const by = Object.fromEntries(L.items.map((x: any) => [x.status, x]));
  assert.deepEqual(Object.fromEntries(Object.entries(by).map(([k, v]: any) => [k, v.status_label])), { pending: 'На модерации', active: 'Свободна', rented: 'Занята', paused: 'На паузе', rejected: 'Отклонено', blocked: 'Заблокировано' });
  assert.equal(L.total, 6, 'архивные не показываются');
  assert.match(by.active.photo_url, /^\/api\/photos\/\d+$/); assert.match(by.pending.photo_url, /^\/api\/web\/me\/photos\/\d+$/);
  assert.equal(by.pending.public_url, null); assert.equal(by.rejected.public_url, null);
  const P = (await br.call('GET', '/api/web/me/listings?limit=2&offset=0')).json();
  assert.equal(P.items.length, 2); assert.equal(P.next_offset, 2); assert.equal((await br.call('GET', '/api/web/me/listings?limit=9999')).json().items.length, 6);
  const last = (await br.call('GET', '/api/web/me/listings?limit=4&offset=4')).json(); assert.equal(last.next_offset, null);
  // чужое фото владельцу недоступно (404 без раскрытия), без сессии — 401
  const alien = await upsertTelegramUser({ id: newTg(), username: 'al', name: 'Al' }); const aid = await createCarListing(alien.id, car({ model: 'al' }));
  const ph = (await q<{ id: number }>(`INSERT INTO photos (listing_id, tg_file_id, position) VALUES ($1,'G',0) RETURNING id`, [aid]))[0].id;
  const r = await br.call('GET', `/api/web/me/photos/${ph}`); assert.equal(r.statusCode, 404);
});

test('6/7/8/9: отказ в Telegram, неверное число, истечение, повторное использование challenge', async () => {
  const tg = newTg(); await upsertTelegramUser({ id: tg, username: 'x', name: 'X' });
  let br = new Browser(); let { b } = await br.startLogin();
  await confirmChallengeByBot(b.challenge_id, tg, 'deny');
  assert.equal((await br.poll(b.challenge_id)).json().status, 'denied'); assert.equal((await br.call('GET', '/api/web/session')).json().authenticated, false);
  br = new Browser(); ({ b } = await br.startLogin());
  await confirmChallengeByBot(b.challenge_id, tg, (b.match_number % 80) + 11 === b.match_number ? 12 : (b.match_number % 80) + 11);
  assert.equal((await br.poll(b.challenge_id)).json().status, 'denied');
  br = new Browser(); ({ b } = await br.startLogin());
  setAuthClockOffset(6 * 60_000);
  assert.equal((await br.poll(b.challenge_id)).json().status, 'expired'); setAuthClockOffset(0);
  br = new Browser(); ({ b } = await br.startLogin());
  await confirmChallengeByBot(b.challenge_id, tg, b.match_number);
  assert.equal((await br.poll(b.challenge_id)).json().status, 'ok');
  const other = new Browser(); other.jar.set('tr_pc_' + b.challenge_id, 'x'.repeat(43));                       // чужой браузер без cookie опроса
  assert.equal((await other.poll(b.challenge_id)).statusCode, 404);
  assert.equal((await new Browser().poll(b.challenge_id)).statusCode, 404);
  assert.equal((await br.poll(b.challenge_id)).statusCode, 404, 'после успеха cookie опроса удалён: повторно challenge не используется');
});

test('10: отмена входа и запоздалый опрос — сессия не выдаётся; новый вход замещает прежний', async () => {
  const tg = newTg(); await upsertTelegramUser({ id: tg, username: 'c', name: 'C' });
  const br = new Browser(); const { b } = await br.startLogin();
  const stale = br.jar.get('tr_pc_' + b.challenge_id)!;
  await confirmChallengeByBot(b.challenge_id, tg, b.match_number);                                       // подтверждено уже после «Отменить»? сначала отмена:
  assert.equal((await br.call('POST', `/api/web/auth/challenge/${b.challenge_id}/cancel`)).json().ok, true);
  br.jar.set('tr_pc_' + b.challenge_id, stale);                                                                            // запоздавший опрос со старым cookie
  const late = await br.poll(b.challenge_id);
  assert.notEqual(late.json().status, 'ok'); assert.ok(!setCookies(late).some((c) => c.startsWith('tr_at=') && !/Max-Age=0/.test(c)));
  assert.equal((await br.call('GET', '/api/web/session')).json().authenticated, false);
  // повторное начало входа: прежний challenge закрыт, опрос по нему ничего не выдаёт
  const br2 = new Browser(); const first = (await br2.startLogin()).b; const second = (await br2.startLogin()).b;
  await confirmChallengeByBot(first.challenge_id, tg, first.match_number);
  assert.equal((await br2.poll(first.challenge_id)).statusCode, 404);
  assert.equal((await br2.poll(second.challenge_id)).json().status, 'pending');
  // отмена после того, как опрос успел выдать сессию: сессия отзывается (cookie сессии отмена не трогает — см. тест гонок)
  const br3 = new Browser(); const c3 = (await br3.startLogin()).b; const pc3 = br3.jar.get('tr_pc_' + c3.challenge_id)!;
  await confirmChallengeByBot(c3.challenge_id, tg, c3.match_number);
  assert.equal((await br3.poll(c3.challenge_id)).json().status, 'ok');
  const sess = br3.cookieHeader('/api');
  br3.jar.set('tr_pc_' + c3.challenge_id, pc3);
  await br3.call('POST', `/api/web/auth/challenge/${c3.challenge_id}/cancel`);
  const probe = await app.inject({ method: 'GET', url: '/api/web/session', headers: { cookie: sess }, remoteAddress: ip() });
  assert.equal(probe.json().authenticated, false, 'выданная сессия отозвана');
});

test('11: два одновременных входа в разных браузерах — два независимых аккаунта-сессии, без дубликатов пользователей', async () => {
  const a = newTg(), b2 = newTg(); const u1 = new Browser(), u2 = new Browser();
  await Promise.all([u1.login(a, 'Первый'), u2.login(b2, 'Второй')]);
  assert.equal((await u1.call('GET', '/api/web/session')).json().user.name, 'Первый'); assert.equal((await u2.call('GET', '/api/web/session')).json().user.name, 'Второй');
  const cnt = async (t: number) => (await q(`SELECT count(*)::int n FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(t)]))[0].n;
  assert.equal(await cnt(a), 1); assert.equal(await cnt(b2), 1);
  const br = new Browser(); const { b } = await br.startLogin();                                          // параллельные опросы одного входа: одна сессия
  await upsertTelegramUser({ id: a, username: 'a', name: 'Первый' }); await confirmChallengeByBot(b.challenge_id, a, b.match_number);
  const rs = await Promise.all([1, 2, 3, 4].map(() => br.poll(b.challenge_id)));
  assert.ok(rs.every((r) => r.json().status === 'ok' || r.statusCode === 404));
  assert.equal((await q(`SELECT count(*)::int n FROM auth_sessions WHERE user_id=(SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1) AND revoked_at IS NULL AND created_at > now() - interval '1 minute'`, [String(a)]))[0].n >= 1, true);
});

test('12/14/15: перезагрузка (cookie), истечение access и refresh; параллельный refresh «вкладок» не отзывает сессию', async () => {
  const br = new Browser(); await br.login(newTg(), 'Реф');
  assert.equal((await br.call('GET', '/api/web/session')).json().authenticated, true);             // «перезагрузка»: тот же cookie
  br.jar.delete('tr_at');                                                                           // access истёк
  assert.equal((await br.call('GET', '/api/web/session')).json().authenticated, false);
  assert.equal((await br.call('GET', '/api/web/me/listings')).statusCode, 401);
  const oldRt = br.jar.get('tr_rt')!;
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => br.call('POST', '/api/web/auth/refresh')));   // пять вкладок одновременно с одним cookie
  assert.deepEqual(rs.map((r) => r.statusCode), [200, 200, 200, 200, 200]);
  assert.notEqual(br.jar.get('tr_rt'), oldRt);
  assert.equal((await br.call('GET', '/api/web/session')).json().authenticated, true, 'сессия жива, ложного отзыва нет');
  const rt2 = br.jar.get('tr_rt')!;
  assert.equal((await br.call('POST', '/api/web/auth/refresh')).statusCode, 200); assert.notEqual(br.jar.get('tr_rt'), rt2);
  assert.equal(rotationRequestId('rt_a'), rotationRequestId('rt_a')); assert.notEqual(rotationRequestId('rt_a'), rotationRequestId('rt_b'));
  // без refresh-cookie — 401 без цикла, cookie очищены
  const anon = new Browser(); const r = await anon.call('POST', '/api/web/auth/refresh'); assert.equal(r.statusCode, 401);
  // испорченный refresh — 401 и очистка
  const bad = new Browser(); bad.jar.set('tr_rt', 'rt_' + 'Z'.repeat(43)); bad.jar.set('tr_s', '1');
  assert.equal((await bad.call('POST', '/api/web/auth/refresh')).statusCode, 401); assert.equal(bad.jar.has('tr_rt'), false); assert.equal(bad.jar.has('tr_s'), false);
});

test('16/17: выход отзывает серверную сессию и чистит cookie; отзыв на сервере делает сессию недействительной; сбой отзыва — не успех', async () => {
  const br = new Browser(); await br.login(newTg(), 'Выход');
  const copy = { at: br.jar.get('tr_at')!, rt: br.jar.get('tr_rt')! };
  const r = await br.call('POST', '/api/web/auth/logout');
  assert.equal(r.statusCode, 200); assert.ok(setCookies(r).every((c) => /Max-Age=0/.test(c))); assert.equal(br.jar.has('tr_at') || br.jar.has('tr_rt') || br.jar.has('tr_s'), false);
  const stolen = await app.inject({ method: 'GET', url: '/api/web/me', headers: { cookie: `tr_at=${copy.at}` }, remoteAddress: ip() });
  assert.equal(stolen.statusCode, 401, 'старый access после выхода недействителен');
  const rr = await app.inject({ method: 'POST', url: '/api/web/auth/refresh', headers: { origin: ORIGIN, 'x-requested-with': 'taxirent-web', cookie: `tr_rt=${copy.rt}` }, payload: {}, remoteAddress: ip() });
  assert.equal(rr.statusCode, 401);
  // отзыв другой сессией/админом
  const b2 = new Browser(); const tg = newTg(); await b2.login(tg);
  const uid = (await q<{ user_id: number }>(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0].user_id;
  await revokeAllSessions(uid);
  assert.equal((await b2.call('GET', '/api/web/me/listings')).statusCode, 401);
  // сбой БД при отзыве: 503, cookie НЕ очищены
  const b3 = new Browser(); await b3.login(newTg());
  const orig = pool.query.bind(pool); const saved = (pool as any).connect;
  (pool as any).connect = async () => { throw new Error('db down'); };
  const bad = await b3.call('POST', '/api/web/auth/logout');
  (pool as any).connect = saved; void orig;
  assert.equal(bad.statusCode, 503); assert.equal(bad.json().error, 'logout_failed'); assert.ok(b3.jar.has('tr_rt'), 'cookie остались: выход не считается выполненным');
  assert.equal((await b3.call('POST', '/api/web/auth/logout')).statusCode, 200);
});

test('18: заблокированный пользователь не входит и теряет доступ немедленно', async () => {
  const admin = await makeAdmin(); const tg = newTg();
  const br = new Browser(); await br.login(tg, 'Блок');
  const uid = (await q<{ user_id: number }>(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(tg)]))[0].user_id;
  await blockUser(uid, admin.user.id, 'тест блокировки');
  assert.equal((await br.call('GET', '/api/web/me/listings')).statusCode, 401);
  assert.equal((await br.call('POST', '/api/web/auth/refresh')).statusCode, 401);
  const b2 = new Browser(); const { b } = await b2.startLogin(); await confirmChallengeByBot(b.challenge_id, tg, b.match_number).catch(() => {});
  const p = await b2.poll(b.challenge_id); assert.notEqual(p.json().status, 'ok'); assert.equal(b2.jar.has('tr_at'), false);
});

test('19: CSRF — без доверенного Origin, с чужим Origin, без заголовка, кросс-сайтовый Sec-Fetch-Site отклоняются; GET не меняет состояние; нет CORS', async () => {
  const br = new Browser(); await br.login(newTg());
  for (const u of ['/api/web/auth/refresh', '/api/web/auth/logout', '/api/web/auth/challenge']) {
    assert.equal((await br.call('POST', u, { csrf: false })).statusCode, 403, u + ' без Origin');
    assert.equal((await br.call('POST', u, { csrf: false, headers: { origin: 'https://evil.example', 'x-requested-with': 'taxirent-web' } })).statusCode, 403);
    assert.equal((await br.call('POST', u, { csrf: false, headers: { origin: ORIGIN } })).statusCode, 403, 'без заголовка');
    assert.equal((await br.call('POST', u, { headers: { 'sec-fetch-site': 'cross-site' } })).statusCode, 403);
  }
  assert.equal((await br.call('GET', '/api/web/session')).json().authenticated, true, 'сессия цела после отклонённых запросов');
  const pre = await app.inject({ method: 'OPTIONS', url: '/api/web/me/listings', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' }, remoteAddress: ip() });
  assert.ok(!pre.headers['access-control-allow-origin'], 'CORS для приватных маршрутов не включён');
  const g = await br.call('GET', '/api/web/me/listings', { headers: { origin: 'https://evil.example' } });
  assert.ok(!g.headers['access-control-allow-origin']);
  for (const u of ['/api/web/session', '/api/web/me', '/api/web/me/listings']) assert.equal((await br.call('GET', u)).headers['cache-control'], 'no-store', u);
  assert.equal(csrfOk({ headers: { origin: ORIGIN, 'x-requested-with': 'taxirent-web' } } as any), true);
});

test('19b: Android WebView подменяет X-Requested-With именем пакета — вход работает благодаря X-TaxiRent-Client; защита Origin/Sec-Fetch-Site не ослаблена', async () => {
  const ok = (h: Record<string, string>) => csrfOk({ headers: h } as any);
  const wv = { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-requested-with': 'kz.taxirent.app' };
  assert.equal(ok(wv), false, 'только подменённый заголовок: отказ (причина сбоя в приложении)');
  assert.equal(ok({ ...wv, 'x-taxirent-client': 'web' }), true, 'WebView с клиентским заголовком');
  assert.equal(ok({ ...wv, 'x-taxirent-client': 'web', origin: 'https://evil.example' }), false, 'чужой Origin');
  assert.equal(ok({ ...wv, 'x-taxirent-client': 'web', 'sec-fetch-site': 'cross-site' }), false, 'кросс-сайт');
  const { origin: _o, ...noOrigin } = { ...wv, 'x-taxirent-client': 'web' }; assert.equal(ok(noOrigin), false, 'без Origin');
  assert.equal(ok({ origin: ORIGIN, 'x-taxirent-client': 'app' }), false, 'неверное значение');
});

test('Bearer-API для приложений: /api/me/listings только по JWT, тот же DTO; cookie-доступ к нему не даёт', async () => {
  const tg = newTg(); const owner = await upsertTelegramUser({ id: tg, username: 'api', name: 'Api' }); const id = await createCarListing(owner.id, car({ model: 'apicar' }));
  const { createSession } = await import('../src/services/sessions.js');
  const t = await createSession(owner.id, { method: 'telegram_bot', ip: '10.1.1.1' });
  const r = await app.inject({ method: 'GET', url: '/api/me/listings', headers: { authorization: `Bearer ${t.accessToken}` }, remoteAddress: ip() });
  assert.equal(r.statusCode, 200); assert.equal(r.json().items[0].id, id); assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal((await app.inject({ method: 'GET', url: '/api/me/listings', remoteAddress: ip() })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/me/listings', headers: { cookie: `tr_at=${t.accessToken}` }, remoteAddress: ip() })).statusCode, 401);
});

test('23: вход на сайте не затрагивает незавершённый черновик объявления в боте', async () => {
  const tg = newTg(); await upsertTelegramUser({ id: tg, username: 'dr', name: 'Dr' });
  await q(`INSERT INTO bot_state (tg_id, step, data) VALUES ($1,'photos',$2)`, [tg, { make: 'T', draftId: 'd1', photos: ['A'], photoFrom: 5 }]);
  const before = JSON.stringify((await q(`SELECT step, data FROM bot_state WHERE tg_id=$1`, [tg]))[0]);
  const br = new Browser(); await br.login(tg, 'Dr'); await br.call('POST', '/api/web/auth/logout'); await br.login(tg, 'Dr');
  assert.equal(JSON.stringify((await q(`SELECT step, data FROM bot_state WHERE tg_id=$1`, [tg]))[0]), before);
});

test('24: недоступность Telegram-входа не ломает публичный каталог', async () => {
  const saved = config.botUsername; config.botUsername = '';
  const br = new Browser();
  const r = await br.call('POST', '/api/web/auth/challenge'); assert.equal(r.statusCode, 503);
  assert.equal((await app.inject({ method: 'GET', url: '/api/listings', remoteAddress: ip() })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/meta', remoteAddress: ip() })).statusCode, 200);
  config.botUsername = saved;
});

test('гонки: запоздавшие ответы отмены и опроса прежней попытки не трогают cookie текущей попытки и её сессии', async () => {
  const a = newTg(), bb = newTg(); await upsertTelegramUser({ id: a, username: 'ra', name: 'Первый Вход' }); await upsertTelegramUser({ id: bb, username: 'rb', name: 'Второй Вход' });
  const cancelUrl = (id: string) => `/api/web/auth/challenge/${id}/cancel`;
  const finish = async (br: Browser, b: any, tg: number) => {
    assert.equal((await confirmChallengeByBot(b.challenge_id, tg, b.match_number)).result, 'confirmed');
    assert.equal((await br.poll(b.challenge_id)).json().status, 'ok');
  };
  // R1: ответ отмены A применяется ПОСЛЕ создания попытки B
  { const br = new Browser(); const A = (await br.startLogin()).b;
    const cancelA = await br.callLater('POST', cancelUrl(A.challenge_id));
    const B = (await br.startLogin()).b; cancelA.apply();
    assert.ok(br.jar.has('tr_pc_' + B.challenge_id), 'cookie попытки B уцелела после позднего ответа отмены A');
    assert.equal((await br.poll(B.challenge_id)).json().status, 'pending');
    await finish(br, B, bb);                                                                            // B подтверждается и опрашивается повторно
    assert.equal((await br.call('GET', '/api/web/session')).json().user.name, 'Второй Вход'); }
  // R2: запоздавший ответ опроса A (denied → раньше стирал cookie) после создания B
  { const br = new Browser(); const A = (await br.startLogin()).b;
    const cancelA = await br.callLater('POST', cancelUrl(A.challenge_id));
    const pollA = await br.callLater('POST', `/api/web/auth/challenge/${A.challenge_id}/poll`);       // сервер уже видит A отменённой
    assert.equal(pollA.r.json().status, 'denied');
    const B = (await br.startLogin()).b; cancelA.apply(); pollA.apply();
    assert.ok(br.jar.has('tr_pc_' + B.challenge_id));
    await finish(br, B, a);
    const s = (await br.call('GET', '/api/web/session')).json(); assert.equal(s.authenticated, true); assert.equal(s.user.name, 'Первый Вход'); }
  // R3: ответ отмены A, пришедший уже ПОСЛЕ успешного нового входа B, не стирает сессию B
  { const br = new Browser(); const A = (await br.startLogin()).b;
    assert.equal((await confirmChallengeByBot(A.challenge_id, a, A.match_number)).result, 'confirmed');
    const pollA = await br.callLater('POST', `/api/web/auth/challenge/${A.challenge_id}/poll`);       // сервер выдал сессию A, ответ до браузера не дошёл (клиент его оборвал)
    assert.equal(pollA.r.json().status, 'ok');
    const cancelA = await br.callLater('POST', cancelUrl(A.challenge_id));                           // отмена на сервере отзывает выданную сессию A
    const B = (await br.startLogin()).b; await finish(br, B, bb);
    cancelA.apply();                                                                                // самый поздний ответ
    for (const k of ['tr_at', 'tr_rt', 'tr_s']) assert.ok(br.jar.has(k), `cookie ${k} сессии B на месте`);
    const s = (await br.call('GET', '/api/web/session')).json(); assert.equal(s.authenticated, true); assert.equal(s.user.name, 'Второй Вход');
    assert.equal((await q(`SELECT count(*)::int n FROM auth_sessions s JOIN auth_challenges c ON c.session_id=s.id WHERE c.id=$1 AND s.revoked_at IS NOT NULL`, [A.challenge_id]))[0].n, 1, 'сессия A отозвана сервером');
    assert.equal((await br.call('POST', '/api/web/auth/refresh')).statusCode, 200, 'refresh сессии B работает'); }
  // R4: запоздавший ответ СОЗДАНИЯ попытки A после создания B не подменяет cookie B (у каждой попытки своя cookie)
  { const br = new Browser(); const A = await br.callLater('POST', '/api/web/auth/challenge');
    const B = (await br.startLogin()).b; A.apply();
    assert.ok(br.jar.has('tr_pc_' + B.challenge_id) && br.jar.has('tr_pc_' + A.r.json().challenge_id));
    await finish(br, B, a);
    assert.equal((await br.call('GET', '/api/web/session')).json().user.name, 'Первый Вход'); }
  // R5: чужой или подделанный идентификатор не подходит; выход стирает cookie всех попыток
  { const br = new Browser(); const A = (await br.startLogin()).b; const B = (await br.startLogin()).b;
    br.jar.set('tr_pc_' + A.challenge_id, br.jar.get('tr_pc_' + B.challenge_id)!);                    // секрет другой попытки
    assert.equal((await br.poll(A.challenge_id)).statusCode, 404);
    assert.equal((await br.call('POST', '/api/web/auth/challenge/..%2F..%2Fx/poll')).statusCode, 404);
    assert.equal((await br.call('POST', '/api/web/auth/challenge/bad id/cancel')).json().ok, true);
    await br.call('POST', '/api/web/auth/logout'); assert.ok(![...br.jar.keys()].some((k) => k.startsWith('tr_pc_'))); }
});

// ───── P1: дублирование Set-Cookie (15 заголовков вместо 4 → nginx «upstream sent too big header», 502) ─────
const names = (r: any) => setCookies(r).map((c) => c.split('=')[0]);
const isClear = (c: string) => /Max-Age=0/.test(c);
const noDup = (r: any, what: string) => { const n = names(r); assert.equal(new Set(n).size, n.length, `${what}: имена Set-Cookie не повторяются: ${n.join(',')}`); };
const headBytes = (r: any) => { let n = 0; for (const [k, v] of Object.entries(r.headers)) for (const x of ([] as string[]).concat(v as any)) n += k.length + 2 + String(x).length + 2; return n; };

test('P1: Set-Cookie на каждом эндпоинте — точное число и без повторов имён', async () => {
  const tg = newTg(); await upsertTelegramUser({ id: tg, username: 'sc', name: 'Сет Куки' });
  const br = new Browser();
  // challenge: ровно одна cookie — секрет этой попытки
  const ch = await br.startLogin(); const id = ch.b.challenge_id;
  assert.deepEqual(names(ch.r), ['tr_pc_' + id]); assert.equal(setCookies(ch.r).length, 1); noDup(ch.r, 'challenge');
  assert.ok(!isClear(setCookies(ch.r)[0]));
  // poll pending / gone: без cookie
  assert.equal(setCookies(await br.poll(id)).length, 0);
  assert.equal(setCookies(await new Browser().poll(id)).length, 0);
  // poll ok: ровно 4 — tr_at, tr_rt, tr_s и стирание tr_pc_<id>
  assert.equal((await confirmChallengeByBot(id, tg, ch.b.match_number)).result, 'confirmed');
  const ok = await br.poll(id);
  assert.equal(ok.json().status, 'ok'); assert.equal(setCookies(ok).length, 4, `ожидалось 4 Set-Cookie, пришло ${setCookies(ok).length}: ${names(ok).join(',')}`);
  assert.deepEqual([...names(ok)].sort(), ['tr_at', 'tr_pc_' + id, 'tr_rt', 'tr_s'].sort()); noDup(ok, 'poll ok');
  assert.deepEqual(setCookies(ok).filter(isClear).map((c) => c.split('=')[0]), ['tr_pc_' + id]);
  for (const c of setCookies(ok).filter((x) => /^tr_(at|rt)=/.test(x))) assert.match(c, /HttpOnly/), assert.match(c, /SameSite=Strict/);
  assert.ok(headBytes(ok) < 3000, `заголовки poll ok слишком велики: ${headBytes(ok)} Б`);
  // session: без cookie; refresh: ровно 3 (tr_at, tr_rt, tr_s)
  assert.equal(setCookies(await br.call('GET', '/api/web/session')).length, 0);
  const rf = await br.call('POST', '/api/web/auth/refresh');
  assert.equal(rf.statusCode, 200); assert.equal(setCookies(rf).length, 3); assert.deepEqual([...names(rf)].sort(), ['tr_at', 'tr_rt', 'tr_s']); noDup(rf, 'refresh');
  assert.ok(!setCookies(rf).some(isClear));
  // logout: ровно 3 стирания
  const lo = await br.call('POST', '/api/web/auth/logout');
  assert.equal(lo.statusCode, 200); assert.equal(setCookies(lo).length, 3); assert.ok(setCookies(lo).every(isClear)); assert.deepEqual([...names(lo)].sort(), ['tr_at', 'tr_rt', 'tr_s']); noDup(lo, 'logout');
  // refresh без сессии: ровно 3 стирания
  const rf2 = await new Browser().call('POST', '/api/web/auth/refresh');
  assert.equal(rf2.statusCode, 401); assert.equal(setCookies(rf2).length, 3); assert.ok(setCookies(rf2).every(isClear)); noDup(rf2, 'refresh 401');
  // повторный вход после выхода: снова ровно 4, без накопления
  const ch2 = await br.startLogin(); assert.equal(setCookies(ch2.r).length, 1);
  await confirmChallengeByBot(ch2.b.challenge_id, tg, ch2.b.match_number);
  const ok2 = await br.poll(ch2.b.challenge_id); assert.equal(ok2.json().status, 'ok'); assert.equal(setCookies(ok2).length, 4); noDup(ok2, 'повторный poll ok');
  assert.equal((await br.call('GET', '/api/web/session')).json().authenticated, true);
  // отмена: ровно одна cookie — стирание секрета ЭТОЙ попытки; отмена без cookie — ни одной
  const ch3 = await br.startLogin(); const cn = await br.call('POST', `/api/web/auth/challenge/${ch3.b.challenge_id}/cancel`);
  assert.equal(setCookies(cn).length, 1); assert.ok(isClear(setCookies(cn)[0])); assert.deepEqual(names(cn), ['tr_pc_' + ch3.b.challenge_id]);
  assert.equal(setCookies(await new Browser().call('POST', `/api/web/auth/challenge/${ch3.b.challenge_id}/cancel`)).length, 0);
  // poll denied: ровно одно стирание
  const ch4 = await br.startLogin();
  await confirmChallengeByBot(ch4.b.challenge_id, tg, (ch4.b.match_number % 80) + 11 === ch4.b.match_number ? 12 : (ch4.b.match_number % 80) + 11);
  const dn = await br.poll(ch4.b.challenge_id); assert.equal(dn.json().status, 'denied'); assert.equal(setCookies(dn).length, 1); assert.ok(isClear(setCookies(dn)[0]));
});

test('P1: повторный вход при нескольких ожидающих попытках — одна новая cookie и по одному стиранию каждой прежней; выход стирает всё', async () => {
  const br = new Browser();
  const a = await br.callLater('POST', '/api/web/auth/challenge'); a.apply();
  const b = await br.callLater('POST', '/api/web/auth/challenge');                                 // cookie A ещё в jar: B стирает A и ставит B
  assert.equal(setCookies(b.r).length, 2); noDup(b.r, 'challenge с прежней попыткой');
  assert.equal(setCookies(b.r).filter(isClear).length, 1); assert.equal(setCookies(b.r).filter((c) => !isClear(c)).length, 1);
  // две ожидающие попытки в jar (ответ B применён позже): следующий challenge стирает обе и ставит одну
  b.apply(); br.jar.set('tr_pc_' + a.r.json().challenge_id, 'x'.repeat(43));                       // применили ответ B (он стёр A), затем «вернули» cookie A: две попытки в jar
  const pendingBefore = [...br.jar.keys()].filter((k) => k.startsWith('tr_pc_')).length; assert.equal(pendingBefore, 2);
  const c = await br.startLogin(); const cn = names(c.r); assert.equal(new Set(cn).size, cn.length);
  assert.equal(setCookies(c.r).filter((x) => !isClear(x)).length, 1, 'одна новая cookie попытки'); assert.equal(setCookies(c.r).filter(isClear).length, pendingBefore, 'по одному стиранию каждой прежней попытки');
  br.jar.set('tr_pc_aaaaaaaa', 'y'.repeat(43)); br.jar.set('tr_pc_bbbbbbbb', 'z'.repeat(43));
  const lo = await br.call('POST', '/api/web/auth/logout'); noDup(lo, 'logout с ожидающими попытками');
  assert.equal(setCookies(lo).length, 3 + 3, 'три cookie сессии + по одному стиранию каждой ожидающей попытки (3: текущая и две добавленные)');
  assert.ok(![...br.jar.keys()].some((k) => k.startsWith('tr_pc_')));
});

test('P1: помощники Set-Cookie не дублируют заголовки при любом числе вызовов в одном ответе; поздняя запись с тем же именем и Path замещает раннюю', async () => {
  const f = Fastify();
  f.get('/many', async (_req, reply) => {
    const t = { accessToken: 'A'.repeat(600), accessExpiresIn: 900, refreshToken: 'R'.repeat(80), refreshExpiresAt: new Date(Date.now() + 86_400_000) };
    setSessionCookies(reply, t); clearSessionCookies(reply); setSessionCookies(reply, t);       // установка → стирание → установка: итог по одной записи на имя
    setPollCookie(reply, 'abcdefgh', 'S', 300); clearPollCookie(reply, 'abcdefgh'); clearPollCookie(reply, 'ijklmnop');
    return { ok: true };
  });
  const r = await f.inject({ method: 'GET', url: '/many' }); const sc = setCookies(r);
  assert.equal(sc.length, 5, sc.map((c) => c.split(';')[0].slice(0, 12)).join(' | ')); noDup(r, 'много вызовов');
  assert.ok(sc.find((c) => c.startsWith('tr_at='))!.includes('A'.repeat(600)), 'последняя установка tr_at победила стирание');
  assert.ok(isClear(sc.find((c) => c.startsWith('tr_pc_abcdefgh='))!), 'стирание после установки победило');
  assert.ok(headBytes(r) < 2500, `размер заголовков ${headBytes(r)} Б`);
  await f.close();
});

test('лимит запросов входа: больше 10 за 10 минут с одного адреса — 429', async () => {
  const br = new Browser(); let last = 0;
  for (let i = 0; i < 12; i++) last = (await br.call('POST', '/api/web/auth/challenge')).statusCode;
  assert.equal(last, 429);
});
