/**
 * ИССЛЕДОВАНИЕ (не код авторизации): как не допустить повторного использования id_token в native-потоке без nonce.
 * Прототип примитива на ВРЕМЕННОЙ таблице oidc_probe_token_use в изолированной БД *_test; таблица удаляется в конце. Миграции не создаются.
 *   npx tsx --env-file=.env.oidc-test scripts/oidc-probe/replay-design-check.ts
 * Схема: ключ одноразовости (replayKey) + request_id клиента (хранится только хэш) + session_id.
 *   1. В ОДНОЙ транзакции: INSERT ключа ON CONFLICT DO NOTHING → если вставили, createSession и запись session_id;
 *   2. если ключ уже есть: тот же request_id и окно ≤ 5 мин и сессия не ротирована → recoverInitialSession (те же токены); иначе отказ.
 */
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { cfg, assertTestDb } from './common.js';

if (!cfg.dbUrl) { console.error('OIDC_TEST_DATABASE_URL не задан'); process.exit(2); }
assertTestDb(cfg.dbUrl);
process.env.DATABASE_URL = cfg.dbUrl; process.env.NODE_ENV = 'test';
const { pool, withTx } = await import('../../src/db.js');
const { createSession, recoverInitialSession } = await import('../../src/services/sessions.js');
const { setAuthClockOffset } = await import('../../src/services/clock.js');
const { replayKey } = await import('./common.js');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

await pool.query(`DROP TABLE IF EXISTS oidc_probe_token_use`);
await pool.query(`CREATE TABLE oidc_probe_token_use (key text PRIMARY KEY, request_hash text NOT NULL, session_id uuid, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);

type R = { kind: 'created' | 'recovered'; sessionId: string; refresh: string } | { kind: 'rejected'; why: string };
/** Прототип: принять уже проверенный id_token (key = replayKey(claims)). */
async function accept(key: string, requestId: string, userId: number, tokenExpEpoch: number, failAfterInsert = false): Promise<R> {
  const rh = sha(requestId);
  const ins = await withTx(async (tx) => {
    const r = await tx.query(`INSERT INTO oidc_probe_token_use (key, request_hash, expires_at) VALUES ($1,$2, to_timestamp($3) + interval '2 minutes') ON CONFLICT (key) DO NOTHING RETURNING key`, [key, rh, tokenExpEpoch]);
    if (!r.rows[0]) return null;
    const t = await createSession(userId, { method: 'telegram_bot' }, tx);       // в проде здесь будет метод telegram_oidc (потребуется миграция)
    if (failAfterInsert) throw new Error('simulated crash');
    await tx.query(`UPDATE oidc_probe_token_use SET session_id=$2 WHERE key=$1`, [key, t.sessionId]);
    return t;
  });
  if (ins) return { kind: 'created', sessionId: ins.sessionId, refresh: ins.refreshToken };
  const row = (await pool.query(`SELECT request_hash, session_id FROM oidc_probe_token_use WHERE key=$1`, [key])).rows[0];
  if (!row || row.request_hash !== rh) return { kind: 'rejected', why: 'другой request_id (токен предъявил не владелец запроса)' };
  const rec = row.session_id ? await recoverInitialSession(row.session_id) : null;
  return rec ? { kind: 'recovered', sessionId: rec.sessionId, refresh: rec.refreshToken } : { kind: 'rejected', why: 'окно повтора закрыто или сессия уже ротирована/отозвана' };
}

const mkUser = async () => (await pool.query(`INSERT INTO users (name, role) VALUES ('probe','renter') RETURNING id`)).rows[0].id as number;
const sessions = async (uid: number) => (await pool.query(`SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1`, [uid])).rows[0].n as number;
const exp = () => Math.floor(Date.now() / 1000) + 3600;
let ok = true; const say = (b: boolean, m: string) => { ok &&= b; console.log(`${b ? 'OK  ' : 'FAIL'} ${m}`); };

try {
  // 1. параллельная отправка одного токена
  { const u = await mkUser(), key = sha('t1'), rid = randomBytes(16).toString('hex');
    const res = await Promise.all(Array.from({ length: 30 }, () => accept(key, rid, u, exp())));
    const created = res.filter((r) => r.kind === 'created'), rec = res.filter((r) => r.kind === 'recovered'), rej = res.filter((r) => r.kind === 'rejected');
    say(created.length === 1, `30 параллельных запросов: создана ровно одна сессия (created=${created.length}, recovered=${rec.length}, rejected=${rej.length})`);
    say(await sessions(u) === 1, 'в auth_sessions одна строка');
    const tokens = new Set(res.filter((r) => r.kind !== 'rejected').map((r) => (r as any).refresh)); say(tokens.size === 1, 'все успешные ответы несут один и тот же refresh-токен'); }
  // 2. тот же токен, чужой request_id (похищенный id_token)
  { const u = await mkUser(), key = sha('t2'); await accept(key, 'owner-request-id-aaaa', u, exp());
    const r = await accept(key, 'attacker-request-id-bbbb', u, exp()); say(r.kind === 'rejected' && (await sessions(u)) === 1, 'тот же id_token с другим request_id отклонён, второй сессии нет'); }
  // 3. повтор после сетевого сбоя: в окне — те же токены; после ротации и по окончании окна — отказ
  { const u = await mkUser(), key = sha('t3'), rid = 'rid-' + randomBytes(8).toString('hex');
    const a = await accept(key, rid, u, exp()); const b = await accept(key, rid, u, exp());
    say(a.kind === 'created' && b.kind === 'recovered' && (a as any).refresh === (b as any).refresh && await sessions(u) === 1, 'повтор после потери ответа: те же токены, сессия одна');
    setAuthClockOffset(6 * 60_000); const c = await accept(key, rid, u, exp()); setAuthClockOffset(0);
    say(c.kind === 'rejected', 'повтор через 6 минут (окно 5) отклонён'); }
  { const u = await mkUser(), key = sha('t3b'), rid = 'rid-' + randomBytes(8).toString('hex');
    await accept(key, rid, u, exp());
    await pool.query(`UPDATE auth_sessions SET revoked_at=now(), revoke_reason='logout' WHERE user_id=$1`, [u]);
    say((await accept(key, rid, u, exp())).kind === 'rejected', 'повтор после выхода/отзыва сессии отклонён'); }
  // 4. сбой посреди транзакции: ни ключа, ни сессии (токен не «сгорает» впустую), повтор создаёт ровно одну
  { const u = await mkUser(), key = sha('t4'), rid = 'rid-' + randomBytes(8).toString('hex');
    await accept(key, rid, u, exp(), true).catch(() => {});
    say((await sessions(u)) === 0 && (await pool.query(`SELECT 1 FROM oidc_probe_token_use WHERE key=$1`, [key])).rowCount === 0, 'сбой в транзакции: откат и ключа, и сессии');
    say((await accept(key, rid, u, exp())).kind === 'created' && await sessions(u) === 1, 'повтор после отката создаёт ровно одну сессию'); }
  // 5. TTL: строка живёт до exp токена + запас; очистка не удаляет ключи ещё действующих токенов
  { const u = await mkUser(), key = sha('t5'); await accept(key, 'rid-ttl-0000000000', u, exp());
    const del = async () => (await pool.query(`DELETE FROM oidc_probe_token_use WHERE expires_at < now() RETURNING 1`)).rowCount;
    say((await del()) === 0, 'очистка не удаляет ключ токена, который ещё не истёк (иначе replay возможен)');
    await pool.query(`UPDATE oidc_probe_token_use SET expires_at = now() - interval '1 second' WHERE key=$1`, [key]); say((await del()) === 1, 'после exp+запаса ключ удаляется (таблица не растёт)'); }
  // 6. ECDSA: переписанная подпись (r, n−s) даёт другую строку JWT, но тот же replayKey
  { const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true }); void exportJWK; void publicKey;
    const jwt = await new SignJWT({ id: 5, sub: 'x' }).setProtectedHeader({ alg: 'ES256' }).setIssuer('i').setAudience('a').setIssuedAt(1000).setExpirationTime(5000).sign(privateKey);
    const [h, pl, sg] = jwt.split('.'); const sig = Buffer.from(sg, 'base64url'); const N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
    const s = BigInt('0x' + sig.subarray(32).toString('hex')); const flipped = Buffer.concat([sig.subarray(0, 32), Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex')]);
    const jwt2 = `${h}.${pl}.${flipped.toString('base64url')}`;
    const { jwtVerify } = await import('jose');
    const v2 = await jwtVerify(jwt2, publicKey, { issuer: 'i', audience: 'a', currentDate: new Date(2000_000) }).then(() => true, () => false);
    const claims = JSON.parse(Buffer.from(pl, 'base64url').toString());
    say(jwt !== jwt2 && sha(jwt) !== sha(jwt2), 'ES256: вариант подписи (r,n−s) — другая строка JWT и другой SHA-256 строки');
    console.log(`     (вариант с (r,n−s) принимается проверкой подписи jose: ${v2})`);
    say(replayKey(claims) === replayKey(JSON.parse(Buffer.from(jwt2.split('.')[1], 'base64url').toString())), 'replayKey строится из claims (не из подписи): обе строки дают один ключ → хэш строки JWT как ключ недостаточен'); }
} finally { await pool.query(`DROP TABLE IF EXISTS oidc_probe_token_use`); await pool.end(); }
console.log(ok ? '\nВсе проверки прототипа пройдены' : '\nЕСТЬ ОШИБКИ'); process.exit(ok ? 0 : 1);
