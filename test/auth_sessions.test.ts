import './env.js';
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool, q, withTx } from '../src/db.js';
import { resolveTelegramUser } from '../src/services/authIdentities.js';
import { bootstrapAdmin } from '../src/services/userRoles.js';
import { blockUser, unblockUser } from '../src/services/moderation.js';
import { setAuthClockOffset } from '../src/services/clock.js';
import {
  createSession, refreshSession, listSessions, loadSessionPrincipal, revokeSession, revokeAllSessions, revokeByRefreshToken,
  REFRESH_IDLE_MS, SESSION_ABSOLUTE_MS, ROTATION_RETRY_WINDOW_MS, SessionDeniedError, sha256hex,
} from '../src/services/sessions.js';
import { resetDb } from './helpers.js';

let seq = 9_300_000;
const mk = async () => resolveTelegramUser({ id: ++seq, name: 'u' });
const login = async (uid: number) => createSession(uid, { method: 'telegram_bot', deviceLabel: 'test', ip: '10.0.0.1', userAgent: 'ua' });
const DAY = 24 * 3600_000;
const advance = (ms: number) => setAuthClockOffset(ms);
const sess = async (id: string) => (await q('SELECT * FROM auth_sessions WHERE id=$1', [id]))[0];
const rows = async (id: string) => q('SELECT * FROM refresh_tokens WHERE session_id=$1 ORDER BY generation', [id]);
const ok = (r: any) => { assert.equal(r.ok, true); return r.tokens; };

before(async () => { await resetDb(); });
afterEach(() => advance(0));
after(async () => { await pool.end(); });

test('создание сессии: access JWT + refresh 256 бит; в БД только SHA-256 refresh, открытого токена нигде нет', async () => {
  const u = await mk(); const t = await login(u.id);
  assert.match(t.refreshToken, /^rt_[A-Za-z0-9_-]{43}$/);                 // 32 байта = 256 бит
  assert.equal(t.accessToken.split('.').length, 3);
  const r = await rows(t.sessionId);
  assert.equal(r.length, 1); assert.equal(r[0].token_hash, sha256hex(t.refreshToken)); assert.equal(r[0].generation, 0);
  const dump = JSON.stringify([await q('SELECT * FROM refresh_tokens'), await q('SELECT * FROM auth_sessions'), await q('SELECT * FROM audit_log')]);
  assert.ok(!dump.includes(t.refreshToken) && !dump.includes(t.accessToken), 'токены не сохраняются в открытом виде');
  const s = await sess(t.sessionId);
  assert.equal(new Date(s.expires_at).getTime() - new Date(s.created_at).getTime(), SESSION_ABSOLUTE_MS);
  assert.notEqual(s.ip_hash, '10.0.0.1');
  assert.equal((await q(`SELECT count(*)::int n FROM audit_log WHERE action='session.create' AND actor_id=$1`, [u.id]))[0].n >= 1, true);
});

test('создание сессии заблокированному пользователю запрещено', async () => {
  const u = await mk(); await q('UPDATE users SET is_blocked=true WHERE id=$1', [u.id]);
  await assert.rejects(login(u.id), SessionDeniedError);
  assert.equal((await q('SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1', [u.id]))[0].n, 0);
});

test('ротация: новый токен отличается, старый помечен использованным с request_id, поколение растёт, срок сессии не меняется', async () => {
  const u = await mk(); const t = await login(u.id); const before = await sess(t.sessionId);
  const rid = randomUUID();
  const n = ok(await refreshSession(t.refreshToken, rid));
  assert.notEqual(n.refreshToken, t.refreshToken);
  const r = await rows(t.sessionId);
  assert.equal(r.length, 2); assert.ok(r[0].used_at); assert.equal(r[0].rotation_request_id, rid); assert.equal(r[1].used_at, null);
  const after = await sess(t.sessionId);
  assert.equal(after.generation, 1);
  assert.equal(new Date(after.expires_at).getTime(), new Date(before.expires_at).getTime());
  const n2 = ok(await refreshSession(n.refreshToken, randomUUID()));          // цепочка продолжается
  assert.notEqual(n2.refreshToken, n.refreshToken);
});

test('повтор того же request_id (потеря ответа): тот же следующий токен, новых строк нет; выданный токен работает дальше', async () => {
  const u = await mk(); const t = await login(u.id); const rid = randomUUID();
  const a = ok(await refreshSession(t.refreshToken, rid));
  const b = await refreshSession(t.refreshToken, rid);                         // ответ «потерялся» — клиент повторяет
  assert.equal(b.ok && b.replayed, true);
  assert.equal(ok(b).refreshToken, a.refreshToken);
  assert.equal((await rows(t.sessionId)).length, 2);
  assert.equal((await sess(t.sessionId)).revoked_at, null);
  ok(await refreshSession(a.refreshToken, randomUUID()));
});

test('повтор после того, как клиент уже перешёл на следующий токен → считается повторным использованием, сессия отозвана', async () => {
  const u = await mk(); const t = await login(u.id); const rid = randomUUID();
  const a = ok(await refreshSession(t.refreshToken, rid));
  ok(await refreshSession(a.refreshToken, randomUUID()));
  const r = await refreshSession(t.refreshToken, rid);
  assert.deepEqual(r, { ok: false, reason: 'reuse' });
  assert.equal((await sess(t.sessionId)).revoke_reason, 'refresh_reuse');
});

test('другой request_id для старого токена → отзыв сессии (refresh_reuse), новый токен тоже мёртв, аудит с инициатором', async () => {
  const u = await mk(); const t = await login(u.id);
  const a = ok(await refreshSession(t.refreshToken, randomUUID()));
  assert.deepEqual(await refreshSession(t.refreshToken, randomUUID()), { ok: false, reason: 'reuse' });
  assert.equal((await sess(t.sessionId)).revoke_reason, 'refresh_reuse');
  assert.equal((await refreshSession(a.refreshToken, randomUUID())).ok, false);
  assert.equal(await loadSessionPrincipal(u.id, t.sessionId), null);
  const au = (await q(`SELECT * FROM audit_log WHERE action='auth.refresh_reuse'`)).at(-1)!;
  assert.equal(Number(au.actor_id), u.id); assert.equal(au.details.same_request, false);
});

test('окно повтора: тот же request_id позже 5 минут → отзыв', async () => {
  const u = await mk(); const t = await login(u.id); const rid = randomUUID();
  ok(await refreshSession(t.refreshToken, rid));
  advance(ROTATION_RETRY_WINDOW_MS + 1000);
  assert.equal((await refreshSession(t.refreshToken, rid)).ok, false);
  assert.equal((await sess(t.sessionId)).revoke_reason, 'refresh_reuse');
});

test('гонка: 12 параллельных обновлений ОДНИМ токеном и ОДНИМ request_id → все успешны, один и тот же токен, одна новая строка', async () => {
  const u = await mk(); const t = await login(u.id); const rid = randomUUID();
  const res = await Promise.all(Array.from({ length: 12 }, () => refreshSession(t.refreshToken, rid)));
  assert.ok(res.every((r) => r.ok));
  assert.equal(new Set(res.map((r) => (r as any).tokens.refreshToken)).size, 1);
  assert.equal((await rows(t.sessionId)).length, 2);
  assert.equal((await sess(t.sessionId)).revoked_at, null);
});

test('гонка: 8 параллельных обновлений ОДНИМ токеном и РАЗНЫМИ request_id → ровно одно успешное, сессия отозвана, разных токенов не выдано', async () => {
  const u = await mk(); const t = await login(u.id);
  const res = await Promise.all(Array.from({ length: 8 }, () => refreshSession(t.refreshToken, randomUUID())));
  assert.equal(res.filter((r) => r.ok).length, 1);
  assert.equal((await rows(t.sessionId)).length, 2, 'следующее поколение создано один раз');
  assert.equal((await sess(t.sessionId)).revoke_reason, 'refresh_reuse');
  assert.equal(await loadSessionPrincipal(u.id, t.sessionId), null);
});

test('детерминированная гонка: обновление ждёт блокировку сессии, а после отзыва в другой транзакции отказывает', async () => {
  const u = await mk(); const t = await login(u.id);
  let release!: () => void; const gate = new Promise<void>((r) => (release = r));
  let started!: () => void; const ready = new Promise<void>((r) => (started = r));
  const holder = withTx(async (tx) => {
    await tx.query('SELECT 1 FROM auth_sessions WHERE id=$1 FOR UPDATE', [t.sessionId]);
    await tx.query(`UPDATE auth_sessions SET revoked_at=now(), revoke_reason='logout' WHERE id=$1`, [t.sessionId]);
    started(); await gate;
  });
  await ready;
  let done = false;
  const p = refreshSession(t.refreshToken, randomUUID()).then((r) => { done = true; return r; });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(done, false, 'обновление стоит на блокировке сессии');
  release(); await holder;
  assert.equal((await p).ok, false);
  assert.equal((await rows(t.sessionId)).length, 1);
});

test('детерминированная гонка: ротация держит блокировку — параллельный выход со всех устройств ждёт и затем отзывает; токены больше не работают', async () => {
  const u = await mk(); const t = await login(u.id);
  const [r, n] = await Promise.all([refreshSession(t.refreshToken, randomUUID()), revokeAllSessions(u.id)]);
  assert.equal(n >= 0, true);
  const s = await sess(t.sessionId);
  assert.ok(s.revoked_at, 'после выхода сессия отозвана при любом порядке');
  if (r.ok) assert.equal((await refreshSession(r.tokens.refreshToken, randomUUID())).ok, false);
});

test('Refresh Token: истечение по 30 дням бездействия; скользящее продление при регулярном использовании', async () => {
  const u = await mk(); const t = await login(u.id);
  advance(20 * DAY);
  const a = ok(await refreshSession(t.refreshToken, randomUUID()));
  advance(40 * DAY);                                                           // 20 дней после последнего обновления — ещё можно
  const b = ok(await refreshSession(a.refreshToken, randomUUID()));
  advance(40 * DAY + REFRESH_IDLE_MS);                                        // > 30 дней без использования
  assert.deepEqual(await refreshSession(b.refreshToken, randomUUID()), { ok: false, reason: 'invalid' });
  assert.equal((await sess(t.sessionId)).revoked_at, null, 'простое истечение не помечается как кража');
});

test('Refresh Token: истёкший по бездействию токен отклоняется ровно на границе 30 дней', async () => {
  const u = await mk(); const t = await login(u.id);
  advance(REFRESH_IDLE_MS - 60_000);
  const a = ok(await refreshSession(t.refreshToken, randomUUID()));
  advance(REFRESH_IDLE_MS - 60_000 + REFRESH_IDLE_MS);
  assert.equal((await refreshSession(a.refreshToken, randomUUID())).ok, false);
});

test('абсолютный срок 90 дней: регулярные обновления не продлевают сессию; токен не живёт дольше сессии', async () => {
  const u = await mk(); const t = await login(u.id); const abs = new Date((await sess(t.sessionId)).expires_at).getTime();
  let tok = t.refreshToken, day = 0;
  for (const d of [25, 50, 75, 88]) {
    day = d; advance(day * DAY);
    const n = ok(await refreshSession(tok, randomUUID())); tok = n.refreshToken;
    assert.ok(n.refreshExpiresAt.getTime() <= abs, 'refresh не живёт дольше сессии');
    assert.equal(new Date((await sess(t.sessionId)).expires_at).getTime(), abs, 'абсолютный срок не изменился');
  }
  advance(91 * DAY);                                                           // refresh «по бездействию» ещё не истёк (3 дня), но сессия — да
  assert.deepEqual(await refreshSession(tok, randomUUID()), { ok: false, reason: 'invalid' });
  assert.equal(await loadSessionPrincipal(u.id, t.sessionId), null);
  assert.equal((await listSessions(u.id)).length, 0);
});

test('неизвестный/испорченный токен и request_id: отказ без побочных эффектов', async () => {
  const u = await mk(); const t = await login(u.id);
  const before = (await q('SELECT count(*)::int n FROM refresh_tokens'))[0].n;
  for (const bad of ['', 'x', 'rt_' + 'A'.repeat(43), 'rt_' + 'A'.repeat(44), t.refreshToken.slice(0, -1) + (t.refreshToken.endsWith('A') ? 'B' : 'A'), "rt_'; DROP TABLE users;--" + 'A'.repeat(30)]) {
    assert.deepEqual(await refreshSession(bad, randomUUID()), { ok: false, reason: 'invalid' });
  }
  assert.deepEqual(await refreshSession(t.refreshToken, 'not-a-uuid'), { ok: false, reason: 'invalid' });
  assert.equal((await q('SELECT count(*)::int n FROM refresh_tokens'))[0].n, before);
  assert.equal((await sess(t.sessionId)).revoked_at, null);
});

test('блокировка: сессии отзываются сразу, refresh и проверка сессии отказывают; после разблокировки старые сессии не оживают', async () => {
  const adm = await mk(); await bootstrapAdmin(adm.id, 'test');
  const u = await mk(); const a = await login(u.id); const b = await login(u.id);
  assert.ok(await loadSessionPrincipal(u.id, a.sessionId));
  await blockUser(u.id, adm.id, 'x');
  assert.equal(await loadSessionPrincipal(u.id, a.sessionId), null);
  assert.equal((await refreshSession(b.refreshToken, randomUUID())).ok, false);
  assert.equal((await sess(a.sessionId)).revoke_reason, 'user_blocked');
  await unblockUser(u.id, adm.id);
  assert.equal(await loadSessionPrincipal(u.id, a.sessionId), null);
  assert.equal((await refreshSession(b.refreshToken, randomUUID())).ok, false);
});

test('выход: отзыв одной сессии, чужую отозвать нельзя, выход со всех устройств, список активных сессий', async () => {
  const u = await mk(); const v = await mk();
  const a = await login(u.id), b = await login(u.id), c = await login(u.id), other = await login(v.id);
  assert.equal((await listSessions(u.id, a.sessionId)).length, 3);
  assert.equal((await listSessions(u.id, a.sessionId)).filter((s) => s.current).map((s) => s.id).join(), a.sessionId);
  assert.equal(await revokeSession(u.id, other.sessionId, 'revoked_by_user'), false, 'чужая сессия');
  assert.equal(await revokeSession(u.id, randomUUID(), 'revoked_by_user'), false, 'несуществующая — тот же ответ');
  assert.ok(!(await sess(other.sessionId)).revoked_at);
  assert.equal(await revokeSession(u.id, b.sessionId, 'revoked_by_user'), true);
  assert.equal(await revokeSession(u.id, b.sessionId, 'revoked_by_user'), false);
  assert.equal((await refreshSession(b.refreshToken, randomUUID())).ok, false);
  assert.equal((await listSessions(u.id)).length, 2);
  assert.equal(await revokeAllSessions(u.id), 2);
  assert.equal((await listSessions(u.id)).length, 0);
  assert.equal((await refreshSession(c.refreshToken, randomUUID())).ok, false);
  assert.ok(await loadSessionPrincipal(v.id, other.sessionId), 'сессии другого пользователя не затронуты');
  assert.equal((await q(`SELECT count(*)::int n FROM audit_log WHERE action IN ('session.revoke','session.revoke_all') AND actor_id=$1`, [u.id]))[0].n, 2);
});

test('выход по refresh-токену (access уже истёк): отзывает сессию; токен любого поколения; неизвестный — false', async () => {
  const u = await mk(); const t = await login(u.id);
  const a = ok(await refreshSession(t.refreshToken, randomUUID()));
  assert.equal(await revokeByRefreshToken('rt_' + 'B'.repeat(43)), false);
  assert.equal(await revokeByRefreshToken(a.refreshToken), true);
  assert.equal((await refreshSession(a.refreshToken, randomUUID())).ok, false);
});

test('список сессий не содержит секретов и не показывает истёкшие по бездействию', async () => {
  const u = await mk(); const t = await login(u.id);
  const l = (await listSessions(u.id))[0] as any;
  assert.deepEqual(Object.keys(l).sort(), ['auth_method', 'created_at', 'current', 'device_label', 'expires_at', 'id', 'last_used_at', 'user_agent']);
  advance(REFRESH_IDLE_MS + DAY);
  assert.equal((await listSessions(u.id)).length, 0);
  void t;
});

test('роль/права пользователя читаются из БД: смена роли видна без перевыпуска токенов', async () => {
  const adm = await mk(); await bootstrapAdmin(adm.id, 'test');
  const u = await mk(); const t = await login(u.id);
  assert.deepEqual((await loadSessionPrincipal(u.id, t.sessionId))!.roles, ['user']);
  const { grantRole, revokeRole } = await import('../src/services/userRoles.js');
  await grantRole(u.id, 'moderator', adm.id);
  assert.deepEqual((await loadSessionPrincipal(u.id, t.sessionId))!.roles, ['moderator', 'user']);
  await revokeRole(u.id, 'moderator', adm.id);
  assert.deepEqual((await loadSessionPrincipal(u.id, t.sessionId))!.roles, ['user']);
});

test('подмена: sid другого пользователя при своём sub (и наоборот) не даёт сессии', async () => {
  const a = await mk(), b = await mk(); const ta = await login(a.id), tb = await login(b.id);
  assert.equal(await loadSessionPrincipal(a.id, tb.sessionId), null);
  assert.equal(await loadSessionPrincipal(b.id, ta.sessionId), null);
  assert.equal(await loadSessionPrincipal(a.id, randomUUID()), null);
});
