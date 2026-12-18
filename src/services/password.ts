import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { withTx, q, pool } from '../db.js';
import { writeAudit } from './audit.js';
import { createSession, SessionDeniedError, type SessionTokens } from './sessions.js';
import { ipKey, throttleCount, throttleHit } from './throttle.js';
import { authNow } from './clock.js';
import { sendMail } from './mailer.js';
import { revokeAllSessions } from './sessions.js';
import {
  checkLimits, CODE_TTL_MS, codeHash, DeliveryError, eqHex, load, mailFor, maskEmail, newCode, normalizeEmail, RESEND_MS, MAX_CHECKS, sendLimits, sha as sha256full, ThrottledError,
  type Started,
} from './emailLogin.js';
import { randomBytes as rb } from 'node:crypto';

/**
 * Вход по паролю (email + пароль). Пароль хранится только как scrypt-хэш: N=2^15, r=8, p=3 (рекомендация OWASP), соль 16 байт, ключ 64 байта.
 * Память одного вычисления ≈ 128·N·r = 32 МиБ (+ B = 128·r·p); одновременно считается не больше MAX_CONCURRENT — иначе контейнер 320 МБ не выдержит.
 * Формат строки: scrypt$N$r$p$соль$хэш (base64). Параметры внутри строки позволяют повышать стоимость без потери старых хэшей.
 */
const N = 32768, R = 8, P = 3, KEYLEN = 64;
export const PASSWORD_MIN = 6, PASSWORD_MAX = 128;
const MAX_CONCURRENT = 2, MAX_QUEUE = 16, MAX_MEM = 64 * 1024 * 1024;    // 2 × ~33 МиБ; очередь длиннее — отказ 429, а не рост памяти
let running = 0; const waiters: Array<() => void> = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) {
    if (waiters.length >= MAX_QUEUE) throw new ThrottledError(5);
    await new Promise<void>((r) => waiters.push(r));
  } else running++;
  try { return await fn(); } finally { const next = waiters.shift(); if (next) next(); else running--; }   // слот передаётся ожидающему без изменения счётчика
}

const derive = (pw: string, salt: Buffer, n: number, r: number, p: number, len: number) =>
  slot(() => new Promise<Buffer>((res, rej) => scryptCb(pw.normalize('NFKC'), salt, len, { N: n, r, p, maxmem: 128 * n * r + 128 * r * p + 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k)))));

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const k = await derive(pw, salt, N, R, P, KEYLEN);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${k.toString('base64')}`;
}
export async function verifyPasswordHash(stored: string, pw: string): Promise<boolean> {
  const m = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(stored);
  if (!m) return false;
  const [n, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!(n >= 1024 && r >= 1 && p >= 1 && p <= 16 && 128 * n * r <= MAX_MEM)) return false;
  const want = Buffer.from(m[5], 'base64');
  const got = await derive(pw, Buffer.from(m[4], 'base64'), n, r, p, want.length);
  return want.length === got.length && timingSafeEqual(want, got);
}
// Хэш для сравнения, когда аккаунта или пароля нет: время ответа не выдаёт, существует ли адрес.
let dummy: Promise<string> | null = null;
const dummyHash = () => (dummy ??= hashPassword('dummy-password-for-timing'));

export class PasswordPolicyError extends Error { constructor(m: string) { super(m); this.name = 'PasswordPolicyError'; } }
const COMMON = new Set([
  '123456', '1234567', '12345678', '123456789', '1234567890', '12345678910', '0123456789', '654321', '666666', '111111', '11111111', '000000', '121212', '123123', '123321', '112233', '7777777', '987654321',
  'password', 'password1', 'password12', 'password123', 'passw0rd', 'qwerty', 'qwerty1', 'qwerty12', 'qwerty123', 'qwertyuiop', 'qwerty1234', 'qwerty12345', 'qazwsx', 'asdfgh', 'asdfghjkl', 'zxcvbn', 'zxcvbnm',
  '1q2w3e', '1q2w3e4r', '1q2w3e4r5t', 'q1w2e3r4', 'abc123', 'abcdef', 'abcd1234', 'iloveyou', 'admin123', 'letmein', 'welcome', 'monkey', 'dragon', 'master', 'football', 'baseball', 'taxirent', 'taxirent1', 'taxirent123',
  'йцукен', 'йцукенгшщз', 'qwertyuiopasdfg', 'пароль', 'пароль1', 'пароль123', 'привет', 'привет123', 'admin1', 'test123', 'testtest', 'aaaaaa', 'aaaaaaaa']);
/** Требования: длина 6–128, без правил сложности; отклоняются только совпадение с почтой и «топ»-список, не совпадает с адресом почты. */
export function validatePassword(raw: unknown, email?: string | null): string {
  if (typeof raw !== 'string') throw new PasswordPolicyError('Введите пароль');
  const pw = raw.normalize('NFKC');
  if (pw.length < PASSWORD_MIN) throw new PasswordPolicyError(`Пароль слишком короткий: минимум ${PASSWORD_MIN} символов`);
  if (pw.length > PASSWORD_MAX) throw new PasswordPolicyError(`Пароль слишком длинный: максимум ${PASSWORD_MAX} символов`);
  if (COMMON.has(pw.toLowerCase())) throw new PasswordPolicyError('Пароль слишком распространённый. Придумайте другой');
  if (email && (pw.toLowerCase() === email.toLowerCase() || pw.toLowerCase() === email.split('@')[0].toLowerCase())) throw new PasswordPolicyError('Пароль не должен совпадать с адресом почты');
  return pw;
}

type Db = { query: (t: string, p?: unknown[]) => Promise<{ rows: any[] }> };
export const hasPassword = async (userId: number) => (await q('SELECT 1 FROM auth_passwords WHERE user_id=$1', [userId])).length > 0;
export const verifiedEmailOf = async (userId: number) =>
  (await q<{ provider_uid: string }>(`SELECT provider_uid FROM auth_identities WHERE user_id=$1 AND provider='email' AND verified_at IS NOT NULL`, [userId]))[0]?.provider_uid ?? null;

/** Устанавливает или меняет пароль. Подтверждение личности (свежий вход / текущий пароль / код на почту) проверяет вызывающий. */
export async function setPassword(userId: number, rawPassword: string, tx?: Db): Promise<'created' | 'changed'> {
  const hash = await hashPassword(rawPassword);
  const run = async (t: Db) => {
    const had = (await t.query('SELECT 1 FROM auth_passwords WHERE user_id=$1 FOR UPDATE', [userId])).rows.length > 0;
    await t.query(`INSERT INTO auth_passwords (user_id, hash) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET hash=EXCLUDED.hash, updated_at=now()`, [userId, hash]);
    await writeAudit(t as any, userId, had ? 'password.change' : 'password.set', 'user', userId, {});
    return had ? 'changed' as const : 'created' as const;
  };
  return tx ? run(tx) : withTx((t) => run(t as any));
}

/** Текущий пароль пользователя верный? (для смены пароля в кабинете) */
export async function checkCurrentPassword(userId: number, pw: unknown): Promise<boolean> {
  const row = (await q<{ hash: string }>('SELECT hash FROM auth_passwords WHERE user_id=$1', [userId]))[0];
  if (typeof pw !== 'string' || pw.length === 0 || pw.length > 1024) { await verifyPasswordHash(await dummyHash(), 'x'); return false; }
  if (!row) { await verifyPasswordHash(await dummyHash(), pw); return false; }
  return verifyPasswordHash(row.hash, pw);
}

// ───── пределы: считаем только неудачи; успешный вход счётчики не расходует ─────
const FAIL = { ip: [20, 10 * 60_000], email: [8, 60 * 60_000], global: [3000, 3_600_000] } as const;
const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);
const keys = (ip: string | undefined, email: string) => [
  [ipKey('pw-fail-ip', ip ?? 'unknown'), FAIL.ip], ['pw-fail-to:' + sha(email), FAIL.email], ['pw-fail-all', FAIL.global],
] as const;
async function assertNotLocked(ip: string | undefined, email: string) {
  for (const [k, [max, win]] of keys(ip, email)) if ((await throttleCount(k, win)) >= max) throw new ThrottledError(Math.ceil(win / 60_000) * 60);
}
async function noteFailure(ip: string | undefined, email: string) { for (const [k, [, win]] of keys(ip, email)) await throttleHit(k, win); }

export type PasswordLoginResult = { status: 'ok'; tokens: SessionTokens; userId: number } | { status: 'invalid' | 'privileged' | 'blocked' };
export type LoginCtx = { ip?: string; userAgent?: string; deviceLabel?: string | null };

export async function loginWithPassword(rawEmail: unknown, rawPassword: unknown, ctx: LoginCtx): Promise<PasswordLoginResult> {
  let email: string;
  try { email = normalizeEmail(rawEmail); } catch { await noteFailure(ctx.ip, 'invalid'); return { status: 'invalid' }; }
  await assertNotLocked(ctx.ip, email);
  const pw = typeof rawPassword === 'string' && rawPassword.length > 0 && rawPassword.length <= 1024 ? rawPassword : null;
  const row = (await q<{ user_id: number; hash: string | null }>(
    `SELECT i.user_id, p.hash FROM auth_identities i LEFT JOIN auth_passwords p ON p.user_id=i.user_id
     WHERE i.provider='email' AND i.provider_uid=$1 AND i.verified_at IS NOT NULL`, [email]))[0];
  const ok = pw !== null && (row?.hash ? await verifyPasswordHash(row.hash, pw) : (await verifyPasswordHash(await dummyHash(), pw), false));
  if (!row || !ok) { await noteFailure(ctx.ip, email); return { status: 'invalid' }; }
  // Администраторы и модераторы входят только прежними (более строгими) способами — как и в входе по коду.
  if ((await q(`SELECT 1 FROM user_roles WHERE user_id=$1 AND role IN ('admin','moderator')`, [row.user_id])).length) { await writeAudit(pool as any, row.user_id, 'auth.password_denied', 'user', row.user_id, { reason: 'privileged' }).catch(() => {}); return { status: 'privileged' }; }
  try {
    const tokens = await createSession(row.user_id, { method: 'password', deviceLabel: ctx.deviceLabel ?? undefined, ip: ctx.ip, userAgent: ctx.userAgent });
    return { status: 'ok', tokens, userId: row.user_id };
  } catch (e) { if (e instanceof SessionDeniedError) return { status: 'blocked' }; throw e; }
}

// ───── восстановление пароля одноразовым кодом ─────
/**
 * Начало восстановления. Ответ одинаков для известного и неизвестного адреса (письмо уходит только известному), наличие аккаунта не раскрывается.
 * Код действует 5 минут, одноразовый; после 5 неверных проверок попытка закрывается. Использует ту же таблицу попыток и те же пределы отправки, что и вход по коду.
 */
export async function startReset(email: string, ip?: string): Promise<Started> {
  await sendLimits(ip, email);
  // Администраторам и модераторам пароль не нужен и не работает: код им не отправляется, ответ как для неизвестного адреса.
  const known = (await q(`SELECT 1 FROM auth_identities i WHERE i.provider='email' AND i.provider_uid=$1 AND i.verified_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id=i.user_id AND r.role IN ('admin','moderator'))`, [email])).length > 0;
  const browserSecret = rb(32).toString('base64url'); const code = newCode();
  const now = authNow(); const expiresAt = new Date(now.getTime() + CODE_TTL_MS);
  const id = (await q<{ id: string }>(
    `INSERT INTO auth_email_attempts (purpose, email, browser_hash, code_hash, last_sent_at, created_at, expires_at) VALUES ('reset',$1,$2,'-',$3,$3,$4) RETURNING id`,
    [email, sha256full(browserSecret), now, expiresAt]))[0].id;
  try {
    // Для неизвестного адреса хэш случайный: код не подобрать, письмо не отправляется.
    await q('UPDATE auth_email_attempts SET code_hash=$2 WHERE id=$1', [id, known ? codeHash(id, email, code) : rb(32).toString('hex')]);
    if (known) await sendMail(mailFor('reset', email, code));
  } catch { await q(`UPDATE auth_email_attempts SET status='cancelled' WHERE id=$1`, [id]); throw new DeliveryError(); }
  return { id, browserSecret, maskedEmail: maskEmail(email), expiresAt, resendAfterSec: RESEND_MS / 1000 };
}

export type ResetResult =
  | { status: 'ok'; tokens: SessionTokens; userId: number }
  | { status: 'wrong'; left: number }
  | { status: 'weak'; message: string }
  | { status: 'expired' | 'failed' | 'gone' | 'privileged' | 'blocked' };

/** Новый пароль + код из письма одним запросом: код одноразовый (попытка закрывается), прежние сессии аккаунта отзываются, выдаётся новая. */
export async function confirmReset(id: string, secret: string, rawCode: unknown, rawPassword: unknown, ctx: LoginCtx): Promise<ResetResult> {
  const pre = await withTx((tx) => load(tx as any, id, secret));
  if (!pre || pre.purpose !== 'reset') return { status: 'gone' };
  await checkLimits(ctx.ip, pre.email);
  let pw: string;
  try { pw = validatePassword(rawPassword, pre.email); } catch (e) { if (e instanceof PasswordPolicyError) return { status: 'weak', message: e.message }; throw e; }   // код при этом не тратится
  const code = typeof rawCode === 'string' ? rawCode.replace(/\s+/g, '') : '';
  const r = await withTx(async (tx): Promise<{ status: 'done'; userId: number } | { status: Exclude<ResetResult['status'], 'ok' | 'weak' | 'wrong'> } | { status: 'wrong'; left: number }> => {
    const c = await load(tx as any, id, secret);
    if (!c || c.purpose !== 'reset') return { status: 'gone' };
    const now = authNow();
    if (c.status !== 'pending') return { status: c.status === 'expired' ? 'expired' : c.status === 'failed' ? 'failed' : 'gone' };
    if (c.expires_at <= now) { await tx.query(`UPDATE auth_email_attempts SET status='expired' WHERE id=$1`, [id]); return { status: 'expired' }; }
    const ok = /^\d{6}$/.test(code) && eqHex(c.code_hash, codeHash(id, c.email, code));
    if (!ok) {
      const checks = c.checks + 1;
      await tx.query(`UPDATE auth_email_attempts SET checks=$2::int, status=CASE WHEN $2::int >= $3::int THEN 'failed' ELSE status END WHERE id=$1`, [id, checks, MAX_CHECKS]);
      return checks >= MAX_CHECKS ? { status: 'failed' } : { status: 'wrong', left: MAX_CHECKS - checks };
    }
    const u = (await tx.query(`SELECT user_id FROM auth_identities WHERE provider='email' AND provider_uid=$1 AND verified_at IS NOT NULL`, [c.email])).rows[0];
    if (!u) { await tx.query(`UPDATE auth_email_attempts SET status='failed' WHERE id=$1`, [id]); return { status: 'failed' }; }
    if ((await tx.query(`SELECT 1 FROM user_roles WHERE user_id=$1 AND role IN ('admin','moderator')`, [u.user_id])).rows.length) {
      await tx.query(`UPDATE auth_email_attempts SET status='failed' WHERE id=$1`, [id]);
      await writeAudit(tx as any, u.user_id, 'auth.password_reset_denied', 'user', u.user_id, { reason: 'privileged' });
      return { status: 'privileged' };
    }
    await setPassword(u.user_id, pw, tx as any);
    await writeAudit(tx as any, u.user_id, 'password.reset', 'user', u.user_id, {});
    await tx.query(`UPDATE auth_email_attempts SET status='consumed', consumed_at=$2, verified_at=$2 WHERE id=$1`, [id, now]);
    return { status: 'done', userId: u.user_id };
  });
  if (r.status === 'wrong') return r;
  if (r.status !== 'done') return { status: r.status as Exclude<ResetResult['status'], 'ok' | 'weak' | 'wrong'> };
  await revokeAllSessions(r.userId, 'logout_all');                    // забытый пароль: все прежние сессии аккаунта закрываются
  try {
    const tokens = await createSession(r.userId, { method: 'password', deviceLabel: ctx.deviceLabel ?? undefined, ip: ctx.ip, userAgent: ctx.userAgent });
    return { status: 'ok', tokens, userId: r.userId };
  } catch (e) { if (e instanceof SessionDeniedError) return { status: 'blocked' }; throw e; }
}
