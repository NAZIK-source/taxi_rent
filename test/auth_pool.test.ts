import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q, withTx } from '../src/db.js';
import { createSession, recoverInitialSession } from '../src/services/sessions.js';
import { confirmChallengeByBot, createChallenge, pollLogin } from '../src/services/telegramLogin.js';
import { resolveTelegramUser } from '../src/services/authIdentities.js';
import { resetDb } from './helpers.js';

/**
 * Пул соединений: пока транзакция pollLogin держит соединение, повторная выдача сессии не должна занимать второе.
 * Иначе при числе параллельных опросов >= pool.max все соединения заняты ожидающими транзакциями (зависание до idle_in_transaction_session_timeout).
 */
let tgSeq = 8_300_000;
const withTimeout = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`зависание: ${what} (> ${ms} мс)`)), ms).unref())]);

/** Считает вызовы pool.connect во время fn (каждый withTx = один вызов). */
async function connects<T>(fn: () => Promise<T>): Promise<{ n: number; result: T }> {
  const orig = pool.connect.bind(pool) as (...a: any[]) => any;
  let n = 0;
  (pool as any).connect = (...a: any[]) => { n++; return orig(...a); };
  try { const result = await fn(); return { n, result }; } finally { (pool as any).connect = orig; }
}

async function confirmedChallenge() {
  const tg = ++tgSeq;
  const c = await createChallenge('login', { ip: '10.7.0.1', userAgent: 'Mozilla/5.0' });
  const r = await confirmChallengeByBot(c.id, tg, c.matchNumber);
  assert.equal(r.result, 'confirmed');
  return { c, tg };
}

before(async () => { await resetDb(); });
after(async () => { await pool.end(); });

test('recoverInitialSession(tx) работает на переданном соединении: нового pool.connect нет, результат прежний', async () => {
  const u = await resolveTelegramUser({ id: ++tgSeq });
  const t0 = await createSession(u.id, { method: 'telegram_bot' });
  const outside = await recoverInitialSession(t0.sessionId);
  assert.equal(outside?.refreshToken, t0.refreshToken, 'без tx — как раньше');
  const { n, result } = await connects(() => withTx((tx) => recoverInitialSession(t0.sessionId, tx)));
  assert.equal(n, 1, 'только соединение самого withTx');
  assert.equal(result?.refreshToken, t0.refreshToken);
  assert.equal(await recoverInitialSession('not-a-uuid', undefined), null);
});

test('recoverInitialSession(tx): отзыв, блокировка и ротация по-прежнему дают null; живая сессия — токены', async () => {
  const mk = async () => { const u = await resolveTelegramUser({ id: ++tgSeq }); return { u, t: await createSession(u.id, { method: 'telegram_bot' }) }; };
  const live = await mk();
  assert.ok(await withTx((tx) => recoverInitialSession(live.t.sessionId, tx)), 'живая сессия');
  const blocked = await mk();
  await q(`UPDATE users SET is_blocked=true WHERE id=$1`, [blocked.u.id]);
  assert.equal(await withTx((tx) => recoverInitialSession(blocked.t.sessionId, tx)), null, 'заблокирован');
  const revoked = await mk();
  await q(`UPDATE auth_sessions SET revoked_at=now(), revoke_reason='logout' WHERE id=$1`, [revoked.t.sessionId]);
  assert.equal(await withTx((tx) => recoverInitialSession(revoked.t.sessionId, tx)), null, 'отозван');
  const rotated = await mk();
  await q(`UPDATE auth_sessions SET generation=1 WHERE id=$1`, [rotated.t.sessionId]);
  assert.equal(await withTx((tx) => recoverInitialSession(rotated.t.sessionId, tx)), null, 'после ротации');
  const old = await mk();
  await q(`UPDATE auth_sessions SET created_at=created_at - interval '6 minutes', last_used_at=last_used_at - interval '6 minutes', auth_time=auth_time - interval '6 minutes', expires_at=expires_at - interval '6 minutes' WHERE id=$1`, [old.t.sessionId]);
  assert.equal(await withTx((tx) => recoverInitialSession(old.t.sessionId, tx)), null, 'окно повтора истекло');
});

/** Пик одновременно занятых соединений пула во время fn (выборка раз в 1 мс). */
async function peakBusy<T>(fn: () => Promise<T>): Promise<{ peak: number; result: T }> {
  let peak = 0;
  const t = setInterval(() => { peak = Math.max(peak, pool.totalCount - pool.idleCount); }, 1);
  try { const result = await fn(); return { peak, result }; } finally { clearInterval(t); }
}

test('pollLogin занимает не больше одного соединения: первая выдача и повтор', async () => {
  const { c } = await confirmedChallenge();
  const first = await peakBusy(() => pollLogin(c.id, c.pollSecret, {}));
  assert.equal(first.result.status, 'ok');
  assert.ok(first.peak <= 1, `первая выдача: пик ${first.peak}`);
  const again = await peakBusy(() => pollLogin(c.id, c.pollSecret, {}));
  assert.equal(again.result.status, 'ok');
  assert.equal((again.result as any).replayed, true);
  assert.ok(again.peak <= 1, `повтор: пик ${again.peak} (второе соединение под recoverInitialSession)`);
});

test('12 параллельных повторных опросов при pool.max=10 не зависают, токены одни и те же', async () => {
  assert.ok(12 > (pool.options.max ?? 10), 'нагрузка больше размера пула');
  const { c } = await confirmedChallenge();
  const first: any = await pollLogin(c.id, c.pollSecret, {});
  assert.equal(first.status, 'ok');
  const res: any[] = await withTimeout(Promise.all(Array.from({ length: 12 }, () => pollLogin(c.id, c.pollSecret, {}))), 10_000, 'повторные опросы consumed');
  assert.ok(res.every((r) => r.status === 'ok' && r.replayed === true));
  assert.equal(new Set(res.map((r) => r.tokens.refreshToken)).size, 1);
  assert.equal(res[0].tokens.refreshToken, first.tokens.refreshToken);
  assert.equal(pool.waitingCount, 0);
});

test('14 параллельных опросов ещё не выданного challenge: одна сессия, один победитель, без зависаний', async () => {
  const { c, tg } = await confirmedChallenge();
  const res: any[] = await withTimeout(Promise.all(Array.from({ length: 14 }, () => pollLogin(c.id, c.pollSecret, {}))), 10_000, 'параллельные опросы confirmed');
  assert.ok(res.every((r) => r.status === 'ok'), JSON.stringify(res.map((r) => r.status)));
  assert.equal(res.filter((r) => !r.replayed).length, 1, 'ровно одна первая выдача');
  assert.equal(new Set(res.map((r) => r.tokens.refreshToken)).size, 1, 'один refresh-токен');
  const u = await resolveTelegramUser({ id: tg });
  assert.equal((await q(`SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1`, [u.id]))[0].n, 1, 'создана одна сессия');
  assert.equal(pool.waitingCount, 0);
});

test('после нагрузки пул цел: все соединения свободны и принимают запросы', async () => {
  assert.equal(pool.waitingCount, 0);
  const rs = await withTimeout(Promise.all(Array.from({ length: 30 }, () => q('SELECT 1 AS x'))), 5_000, 'запросы после нагрузки');
  assert.equal(rs.length, 30);
});
