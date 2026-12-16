import './env.js';
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { pool, q } from '../src/db.js';
import { buildServer } from '../src/api/server.js';
import { resolveTelegramUser } from '../src/services/authIdentities.js';
import { bootstrapAdmin, grantRole, revokeRole } from '../src/services/userRoles.js';
import { createSession } from '../src/services/sessions.js';
import { createCarListing } from '../src/services/listings.js';
import { setAuthClockOffset } from '../src/services/clock.js';
import { blockUser } from '../src/services/moderation.js';
import { car, makeAdmin, resetDb } from './helpers.js';

const app = buildServer();
let seq = 9_600_000, ipn = 1;
const mk = async () => resolveTelegramUser({ id: ++seq, name: 'u' });
const login = async (uid: number) => createSession(uid, { method: 'telegram_bot', deviceLabel: 'dev', ip: '10.1.1.1' });
const ip = () => `10.77.${Math.floor(ipn / 250)}.${(ipn++ % 250) + 1}`;
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const call = (method: string, url: string, o: { token?: string; payload?: any; ip?: string } = {}) =>
  app.inject({ method: method as any, url, headers: o.token ? bearer(o.token) : {}, payload: o.payload, remoteAddress: o.ip ?? ip() });
const refresh = (token: string, rid = randomUUID(), addr?: string) => call('POST', '/api/auth/refresh', { payload: { refresh_token: token, request_id: rid }, ip: addr });
const DAY = 24 * 3600_000;

before(async () => { await resetDb(); });
afterEach(() => setAuthClockOffset(0));
after(async () => { await app.close(); await pool.end(); });

test('POST /api/auth/refresh: 200 с новой парой токенов, Cache-Control: no-store; новый access работает на /api/me', async () => {
  const u = await mk(); const t = await login(u.id);
  const r = await refresh(t.refreshToken);
  assert.equal(r.statusCode, 200); assert.equal(r.headers['cache-control'], 'no-store');
  const b = r.json();
  assert.equal(b.token_type, 'Bearer'); assert.equal(b.expires_in, 900);
  assert.notEqual(b.refresh_token, t.refreshToken);
  const me = await call('GET', '/api/me', { token: b.access_token });
  assert.equal(me.statusCode, 200); assert.equal(me.json().id, u.id);
  assert.deepEqual(me.json().roles, ['user']); assert.equal(me.json().identities[0].provider, 'telegram');
});

test('refresh: любая причина отказа даёт один и тот же ответ (неизвестный, испорченный, отозванный, повторно использованный, истёкший)', async () => {
  const u = await mk(); const t = await login(u.id);
  const reused = await login(u.id), revoked = await login(u.id), idle = await login(u.id);
  await refresh(reused.refreshToken); const second = await refresh(reused.refreshToken);   // второй раз с другим request_id = reuse
  await call('POST', '/api/auth/logout', { token: revoked.accessToken });
  const bodies: string[] = [];
  bodies.push((await refresh('rt_' + 'Z'.repeat(43))).body, (await refresh('garbage')).body, (await refresh(revoked.refreshToken)).body, second.body);
  setAuthClockOffset(31 * DAY); bodies.push((await refresh(idle.refreshToken)).body); setAuthClockOffset(0);
  assert.equal(second.statusCode, 401);
  for (const b of bodies) assert.equal(b, '{"error":"invalid_token"}');
  void t;
});

test('потеря HTTP-ответа после успешной ротации: повтор того же запроса даёт ТОТ ЖЕ токен; клиент продолжает с ним', async () => {
  const u = await mk(); const t = await login(u.id); const rid = randomUUID();
  const first = await refresh(t.refreshToken, rid);                              // «ответ потерян»
  const retry = await refresh(t.refreshToken, rid);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().refresh_token, first.json().refresh_token);
  assert.equal((await q('SELECT count(*)::int n FROM refresh_tokens rt JOIN auth_sessions s ON s.id=rt.session_id WHERE s.user_id=$1', [u.id]))[0].n, 2);
  const next = await refresh(retry.json().refresh_token);
  assert.equal(next.statusCode, 200);
  assert.equal((await refresh(t.refreshToken, rid)).statusCode, 401, 'после ухода клиента вперёд повтор старого — повторное использование');
  assert.equal((await refresh(next.json().refresh_token)).statusCode, 401, 'сессия отозвана');
});

test('потеря ответа + повтор с НОВЫМ request_id → это повторное использование: сессия отозвана', async () => {
  const u = await mk(); const t = await login(u.id);
  const first = await refresh(t.refreshToken);
  assert.equal((await refresh(t.refreshToken)).statusCode, 401);
  assert.equal((await refresh(first.json().refresh_token)).statusCode, 401);
});

test('HTTP-гонка: 10 параллельных запросов с одним токеном и одним request_id → все 200 и одинаковый токен', async () => {
  const u = await mk(); const t = await login(u.id); const rid = randomUUID();
  const rs = await Promise.all(Array.from({ length: 10 }, () => refresh(t.refreshToken, rid)));
  assert.ok(rs.every((r) => r.statusCode === 200));
  assert.equal(new Set(rs.map((r) => r.json().refresh_token)).size, 1);
});

test('HTTP-гонка: 6 параллельных запросов с одним токеном и разными request_id → один 200, остальные 401, сессия отозвана', async () => {
  const u = await mk(); const t = await login(u.id);
  const rs = await Promise.all(Array.from({ length: 6 }, () => refresh(t.refreshToken)));
  assert.equal(rs.filter((r) => r.statusCode === 200).length, 1);
  assert.equal(rs.filter((r) => r.statusCode === 401).length, 5);
  const win = rs.find((r) => r.statusCode === 200)!.json();
  assert.equal((await call('GET', '/api/me', { token: win.access_token })).statusCode, 401, 'отозванная сессия: даже свежий access не действует');
});

test('истечение Access Token: 15 минут; после — 401; refresh выдаёт новый рабочий', async () => {
  const u = await mk(); const t = await login(u.id);
  assert.equal((await call('GET', '/api/me', { token: t.accessToken })).statusCode, 200);
  setAuthClockOffset(16 * 60_000);
  assert.equal((await call('GET', '/api/me', { token: t.accessToken })).statusCode, 401);
  const r = await refresh(t.refreshToken);
  assert.equal(r.statusCode, 200);
  assert.equal((await call('GET', '/api/me', { token: r.json().access_token })).statusCode, 200);
});

test('истечение Refresh (30 дней) и абсолютного срока (90 дней) через HTTP', async () => {
  const u = await mk(); const a = await login(u.id), b = await login(u.id);
  setAuthClockOffset(31 * DAY); assert.equal((await refresh(a.refreshToken)).statusCode, 401);
  setAuthClockOffset(0);
  let tok = b.refreshToken;
  for (const d of [29, 58, 87]) { setAuthClockOffset(d * DAY); const r = await refresh(tok); assert.equal(r.statusCode, 200, `день ${d}`); tok = r.json().refresh_token; }
  setAuthClockOffset(91 * DAY); assert.equal((await refresh(tok)).statusCode, 401, 'абсолютный срок исчерпан, хотя бездействия не было 30 дней');
});

test('блокировка пользователя при ещё действующем Access Token: доступ закрыт немедленно, refresh тоже', async () => {
  const adm = await mk(); await bootstrapAdmin(adm.id, 't');
  const u = await mk(); const t = await login(u.id);
  assert.equal((await call('GET', '/api/me', { token: t.accessToken })).statusCode, 200);
  await blockUser(u.id, adm.id, 'x');
  assert.equal((await call('GET', '/api/me', { token: t.accessToken })).statusCode, 401);
  assert.equal((await call('GET', '/api/auth/sessions', { token: t.accessToken })).statusCode, 401);
  assert.equal((await refresh(t.refreshToken)).statusCode, 401);
  // даже если бы сессия осталась «живой» (триггер обойдён), проверка is_blocked срабатывает на каждом запросе
  const u2 = await mk(); const t2 = await login(u2.id);
  await q(`ALTER TABLE users DISABLE TRIGGER users_block_revokes_sessions`);
  try {
    await q('UPDATE users SET is_blocked=true WHERE id=$1', [u2.id]);
    assert.equal((await q('SELECT revoked_at FROM auth_sessions WHERE id=$1', [t2.sessionId]))[0].revoked_at, null);
    assert.equal((await call('GET', '/api/me', { token: t2.accessToken })).statusCode, 401);
  } finally { await q(`ALTER TABLE users ENABLE TRIGGER users_block_revokes_sessions`); }
});

test('изменение роли без перевыпуска JWT: /api/me и доступ к модерации меняются сразу; роль из токена не берётся', async () => {
  const adm = await mk(); await bootstrapAdmin(adm.id, 't');
  const u = await mk(); const t = await login(u.id);
  assert.equal((await call('GET', '/api/admin/pending', { token: t.accessToken })).statusCode, 403);
  await grantRole(u.id, 'moderator', adm.id);
  assert.deepEqual((await call('GET', '/api/me', { token: t.accessToken })).json().roles, ['moderator', 'user']);
  assert.equal((await call('GET', '/api/admin/pending', { token: t.accessToken })).statusCode, 200);
  await revokeRole(u.id, 'moderator', adm.id);
  assert.equal((await call('GET', '/api/admin/pending', { token: t.accessToken })).statusCode, 403);
});

test('матрица прав: user → 403 везде; moderator → очередь/одобрение/отклонение, но не статистика/аудит/блокировка пользователей; admin → всё; trx_ работает как раньше', async () => {
  const adm = await mk(); await bootstrapAdmin(adm.id, 't'); const at = await login(adm.id);
  const mod = await mk(); await grantRole(mod.id, 'moderator', adm.id); const mt = await login(mod.id);
  const usr = await mk(); const ut = await login(usr.id);
  const owner = await mk(); const lid = await createCarListing(owner.id, car());
  const legacy = await makeAdmin(790001);
  const routes: [string, string, number][] = [   // метод, URL, ожидается для moderator (200/403)
    ['GET', '/api/admin/pending', 200], ['GET', '/api/admin/stats', 403], ['GET', '/api/admin/audit', 403], ['GET', '/api/admin/channel-jobs', 403],
    ['POST', `/api/admin/users/${owner.id}/block`, 403], ['POST', `/api/admin/users/${owner.id}/unblock`, 403], ['POST', '/api/admin/channel-jobs/1/retry', 403],
  ];
  for (const [m, url, modExpect] of routes) {
    assert.equal((await call(m, url, { token: ut.accessToken, payload: { reason: 'xxx' } })).statusCode, 403, `user ${url}`);
    assert.equal((await call(m, url, { token: mt.accessToken, payload: { reason: 'xxx' } })).statusCode, modExpect, `moderator ${url}`);
  }
  assert.equal((await call('GET', '/api/admin/stats', { token: at.accessToken })).statusCode, 200);
  assert.equal((await call('GET', '/api/admin/audit', { token: at.accessToken })).statusCode, 200);
  assert.equal((await call('GET', '/api/admin/stats', { token: legacy.token })).statusCode, 200, 'trx_ работает');
  assert.equal((await call('POST', `/api/admin/listings/${lid}/reject`, { token: ut.accessToken, payload: { reason: 'xxx' } })).statusCode, 403);
  assert.equal((await call('POST', `/api/admin/listings/${lid}/reject`, { token: mt.accessToken, payload: { reason: 'не подходит' } })).statusCode, 200);
  const a = (await q(`SELECT actor_id FROM audit_log WHERE entity_id=$1 AND action LIKE '%reject%' ORDER BY id DESC LIMIT 1`, [lid]))[0];
  assert.equal(Number(a.actor_id), mod.id, 'в аудите — id модератора из сессии');
});

test('подмена sid и sub: токен с верной подписью, но sid чужой сессии / несуществующий sub → 401', async () => {
  const a = await mk(), b = await mk(); const ta = await login(a.id), tb = await login(b.id);
  const sign = (sub: number, sid: string) => { const iat = Math.floor(Date.now() / 1000); return new SignJWT({ sid, kid: 'test-k1' }).setProtectedHeader({ alg: 'HS256', kid: 'test-k1' }).setSubject(String(sub)).setIssuer('taxirent').setAudience('taxirent-api').setIssuedAt(iat).setExpirationTime(iat + 900).sign(new TextEncoder().encode('a'.repeat(40))); };
  assert.equal((await call('GET', '/api/me', { token: await sign(a.id, ta.sessionId) })).statusCode, 200, 'контроль: корректный токен проходит');
  assert.equal((await call('GET', '/api/me', { token: await sign(a.id, tb.sessionId) })).statusCode, 401, 'sub=A, sid=сессия B');
  assert.equal((await call('GET', '/api/me', { token: await sign(b.id, ta.sessionId) })).statusCode, 401, 'sub=B, sid=сессия A');
  assert.equal((await call('GET', '/api/me', { token: await sign(999999999, ta.sessionId) })).statusCode, 401);
  assert.equal((await call('GET', '/api/me', { token: await sign(a.id, randomUUID()) })).statusCode, 401);
  assert.equal((await call('GET', '/api/me', { token: ta.accessToken.slice(0, -3) + 'xyz' })).statusCode, 401);
});

test('выход из текущей сессии: access и refresh перестают работать, другие сессии пользователя живы', async () => {
  const u = await mk(); const a = await login(u.id), b = await login(u.id);
  assert.equal((await call('POST', '/api/auth/logout', { token: a.accessToken })).statusCode, 200);
  assert.equal((await call('GET', '/api/me', { token: a.accessToken })).statusCode, 401);
  assert.equal((await refresh(a.refreshToken)).statusCode, 401);
  assert.equal((await call('GET', '/api/me', { token: b.accessToken })).statusCode, 200);
});

test('выход по refresh_token, когда Access Token уже истёк; одинаковый ответ для неизвестного токена', async () => {
  const u = await mk(); const a = await login(u.id);
  setAuthClockOffset(20 * 60_000);
  const r = await call('POST', '/api/auth/logout', { payload: { refresh_token: a.refreshToken } });
  assert.equal(r.statusCode, 200);
  const unknown = await call('POST', '/api/auth/logout', { payload: { refresh_token: 'rt_' + 'Q'.repeat(43) } });
  assert.equal(unknown.statusCode, 200); assert.equal(unknown.body, r.body);
  setAuthClockOffset(0);
  assert.equal((await refresh(a.refreshToken)).statusCode, 401);
  assert.equal((await call('POST', '/api/auth/logout', { payload: {} })).statusCode, 401);
});

test('выход со всех устройств, список сессий, отзыв отдельной сессии; чужая и несуществующая — одинаковый 404', async () => {
  const u = await mk(), v = await mk();
  const a = await login(u.id), b = await login(u.id), c = await login(u.id), other = await login(v.id);
  const list = (await call('GET', '/api/auth/sessions', { token: a.accessToken })).json().items;
  assert.equal(list.length, 3); assert.equal(list.filter((s: any) => s.current)[0].id, a.sessionId);
  assert.ok(!JSON.stringify(list).includes('ip_hash') && !JSON.stringify(list).includes('refresh'));
  const foreign = await call('DELETE', `/api/auth/sessions/${other.sessionId}`, { token: a.accessToken });
  const missing = await call('DELETE', `/api/auth/sessions/${randomUUID()}`, { token: a.accessToken });
  const junk = await call('DELETE', '/api/auth/sessions/not-a-uuid', { token: a.accessToken });
  assert.deepEqual([foreign.statusCode, missing.statusCode, junk.statusCode], [404, 404, 404]);
  assert.equal(foreign.body, missing.body);
  assert.equal((await call('GET', '/api/me', { token: other.accessToken })).statusCode, 200, 'чужая сессия не затронута');
  assert.equal((await call('DELETE', `/api/auth/sessions/${b.sessionId}`, { token: a.accessToken })).statusCode, 200);
  assert.equal((await call('GET', '/api/me', { token: b.accessToken })).statusCode, 401);
  const all = await call('POST', '/api/auth/logout-all', { token: a.accessToken });
  assert.equal(all.statusCode, 200); assert.equal(all.json().revoked, 2);
  for (const t of [a, c]) { assert.equal((await call('GET', '/api/me', { token: t.accessToken })).statusCode, 401); assert.equal((await refresh(t.refreshToken)).statusCode, 401); }
  assert.equal((await call('GET', '/api/me', { token: other.accessToken })).statusCode, 200);
});

test('trx_-токен не годится для пользовательских эндпоинтов сессий; без токена — 401', async () => {
  const adm = await makeAdmin(790002);
  assert.equal((await call('GET', '/api/me', { token: adm.token })).statusCode, 401);
  assert.equal((await call('GET', '/api/auth/sessions')).statusCode, 401);
  assert.equal((await call('POST', '/api/auth/logout-all')).statusCode, 401);
});

test('перебор: после 10 неудачных обновлений с одного IP даже верный токен получает 429; другой IP не затронут', async () => {
  const u = await mk(); const t = await login(u.id); const bad = '10.200.0.5';
  for (let i = 0; i < 10; i++) assert.equal((await refresh('rt_' + 'Y'.repeat(43), randomUUID(), bad)).statusCode, 401);
  assert.equal((await refresh(t.refreshToken, randomUUID(), bad)).statusCode, 429);
  assert.equal((await refresh(t.refreshToken, randomUUID(), '10.200.0.6')).statusCode, 200);
});

test('токены не попадают в логи и в тексты ошибок', async () => {
  const u = await mk(); const t = await login(u.id);
  const seen: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig) as (keyof typeof orig)[]) console[k] = (...a: any[]) => { seen.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x) ?? String(x))).join(' ')); };
  let bodies = '';
  try {
    const rid = randomUUID();
    await refresh(t.refreshToken, rid);             // успешный ответ законно содержит токены — проверяем только ответы с ошибками
    bodies += (await refresh(t.refreshToken, randomUUID())).body;            // reuse
    bodies += (await call('GET', '/api/me', { token: t.accessToken })).body;
    bodies += (await call('POST', '/api/auth/refresh', { payload: 'not json' })).body;
    bodies += (await call('POST', '/api/auth/refresh', { payload: { refresh_token: t.refreshToken } })).body;
  } finally { Object.assign(console, orig); }
  const log = seen.join('\n');
  for (const secret of [t.refreshToken, t.accessToken]) { assert.ok(!log.includes(secret), 'токен в логе'); assert.ok(!bodies.includes(secret), 'токен в теле ошибки'); }
});

test('Cache-Control: no-store на всех ответах сессионных эндпоинтов', async () => {
  const u = await mk(); const t = await login(u.id);
  for (const r of [await call('GET', '/api/me', { token: t.accessToken }), await call('GET', '/api/auth/sessions', { token: t.accessToken }), await call('GET', '/api/me'), await refresh('bad')]) assert.equal(r.headers['cache-control'], 'no-store');
});
